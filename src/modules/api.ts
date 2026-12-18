import express, { type Request } from 'express';
import multer from 'multer';
import { z } from 'zod';
import { parse } from 'csv-parse/sync';
import { query, transaction } from '../db.js';
import { config } from '../config.js';
import { AppError } from '../common/errors.js';
import { asyncRoute, sendData, workspaceContext } from '../common/http.js';
import { normalizePhone } from '../common/phone.js';
import { isWithinCallingHours, nextAllowedCallTime } from '../common/time.js';
import { runIdempotent } from '../common/idempotency.js';
import { enqueueCall } from './calls.js';
import { supportedLanguages } from './languages.js';
import { runVoiceTurn } from './voice-service.js';
import { recordVoiceMetrics } from './voice-metrics.js';

const language = z.enum(['en-IN', 'hi-IN', 'bn-IN', 'ta-IN', 'te-IN', 'mr-IN']);
const campaignInput = z.object({
  name: z.string().trim().min(1).max(120),
  defaultLanguage: language,
  maxCallDurationSeconds: z.number().int().positive().max(3600).default(60),
  maxAttempts: z.number().int().positive().max(10).default(3),
  leadIds: z.array(z.string().uuid()).optional(),
});
const page = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(50),
  offset: z.coerce.number().int().min(0).default(0),
});

function body<T>(schema: z.ZodType<T>, value: unknown): T {
  const result = schema.safeParse(value);
  if (!result.success)
    throw new AppError(
      'VALIDATION_ERROR',
      result.error.issues.map((issue) => issue.message).join('; '),
      422,
    );
  return result.data;
}

function requestBody(req: Request): unknown {
  return req.body ?? {};
}

export function apiRouter() {
  const router = express.Router();
  router.use(workspaceContext);
  const upload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: config.MAX_IMPORT_BYTES, files: 1 },
  });

  router.post(
    '/leads/import',
    upload.single('file'),
    asyncRoute(async (req, res) => {
      if (!req.file) throw new AppError('CSV_REQUIRED', 'Upload a CSV file in the file field', 422);
      if (
        ![
          'text/csv',
          'application/csv',
          'application/vnd.ms-excel',
          'text/plain',
          'application/octet-stream',
        ].includes(req.file.mimetype)
      ) {
        throw new AppError('UNSUPPORTED_FILE_TYPE', 'Upload a CSV file', 415);
      }
      let records: Array<Record<string, string>>;
      try {
        const rows = parse(req.file.buffer.toString('utf8'), {
          bom: true,
          columns: false,
          skip_empty_lines: true,
          trim: true,
          relax_column_count: true,
        }) as string[][];
        const [headerRow, ...dataRows] = rows;
        const headers = headerRow ?? [];
        const required = ['name', 'phoneNumber', 'preferredLanguage'];
        if (!required.every((column) => headers.includes(column)))
          throw new AppError(
            'CSV_COLUMNS_REQUIRED',
            'CSV must contain name, phoneNumber and preferredLanguage',
            422,
          );
        records = dataRows.map(
          (values) =>
            Object.fromEntries(
              headers.map((header, index) => [header, values[index] ?? '']),
            ) as Record<string, string>,
        );
      } catch (error) {
        throw error instanceof AppError
          ? error
          : new AppError('MALFORMED_CSV', 'CSV could not be parsed safely', 422);
      }
      if (records.length > config.MAX_IMPORT_ROWS)
        throw new AppError('IMPORT_TOO_LARGE', `Maximum ${config.MAX_IMPORT_ROWS} rows`, 413);
      const importResult = await transaction(async (client) =>
        runIdempotent({
          client,
          workspaceId: req.workspaceId,
          key: req.header('idempotency-key'),
          method: req.method,
          operation: 'leads.import',
          body: { filename: req.file?.originalname, content: req.file?.buffer.toString('base64') },
          run: async () => {
            const seen = new Set<string>();
            let imported = 0;
            let duplicates = 0;
            let invalid = 0;
            for (const record of records) {
              let phone: string;
              try {
                phone = normalizePhone(record.phoneNumber ?? '');
                if (
                  !record.name?.trim() ||
                  !(supportedLanguages as readonly string[]).includes(
                    record.preferredLanguage ?? '',
                  )
                )
                  throw new Error('invalid');
              } catch {
                invalid++;
                continue;
              }
              if (seen.has(phone)) {
                duplicates++;
                continue;
              }
              seen.add(phone);
              const inserted = await client.query(
                `INSERT INTO leads(workspace_id,name,phone_number,normalized_phone_number,preferred_language)
            VALUES($1,$2,$3,$4,$5) ON CONFLICT (workspace_id,normalized_phone_number) DO NOTHING`,
                [req.workspaceId, record.name.trim(), phone, phone, record.preferredLanguage],
              );
              if (inserted.rowCount) imported++;
              else duplicates++;
            }
            return {
              status: 200,
              body: { totalRows: records.length, imported, duplicates, invalid },
            };
          },
        }),
      );
      sendData(res, req, importResult.body, importResult.status);
    }),
  );

  router.get(
    '/leads',
    asyncRoute(async (req, res) => {
      const p = body(page, req.query);
      const result = await query(
        `SELECT id,name,phone_number AS "phoneNumber",preferred_language AS "preferredLanguage",created_at AS "createdAt"
      FROM leads WHERE workspace_id=$1 ORDER BY created_at DESC LIMIT $2 OFFSET $3`,
        [req.workspaceId, p.limit, p.offset],
      );
      sendData(res, req, { items: result.rows, limit: p.limit, offset: p.offset });
    }),
  );

  router.post(
    '/dnc',
    asyncRoute(async (req, res) => {
      const input = body(z.object({ phoneNumber: z.string() }), requestBody(req));
      const phone = normalizePhone(input.phoneNumber);
      const result = await transaction(async (client) =>
        runIdempotent({
          client,
          workspaceId: req.workspaceId,
          key: req.header('idempotency-key'),
          method: req.method,
          operation: 'dnc.add',
          body: { phoneNumber: phone },
          run: async () => {
            await client.query('SELECT id FROM workspaces WHERE id=$1 FOR UPDATE', [
              req.workspaceId,
            ]);
            await client.query(
              `INSERT INTO dnc_entries(workspace_id,normalized_phone_number) VALUES($1,$2) ON CONFLICT DO NOTHING`,
              [req.workspaceId, phone],
            );
            return { status: 201, body: { phoneNumber: phone } };
          },
        }),
      );
      sendData(res, req, result.body, result.status);
    }),
  );
  router.get(
    '/dnc',
    asyncRoute(async (req, res) => {
      const result = await query(
        `SELECT normalized_phone_number AS "phoneNumber",created_at AS "createdAt" FROM dnc_entries WHERE workspace_id=$1 ORDER BY created_at DESC`,
        [req.workspaceId],
      );
      sendData(res, req, { items: result.rows });
    }),
  );
  router.delete(
    '/dnc/:phoneNumber',
    asyncRoute(async (req, res) => {
      const rawPhone = req.params.phoneNumber;
      if (typeof rawPhone !== 'string')
        throw new AppError('INVALID_PHONE_NUMBER', 'Phone number path parameter is required', 422);
      const phone = normalizePhone(rawPhone);
      const result = await transaction(async (client) =>
        runIdempotent({
          client,
          workspaceId: req.workspaceId,
          key: req.header('idempotency-key'),
          method: req.method,
          operation: 'dnc.delete',
          body: { phoneNumber: phone },
          run: async () => {
            await client.query(
              'DELETE FROM dnc_entries WHERE workspace_id=$1 AND normalized_phone_number=$2',
              [req.workspaceId, phone],
            );
            return { status: 200, body: { deleted: true, phoneNumber: phone } };
          },
        }),
      );
      sendData(res, req, result.body, result.status);
    }),
  );

  router.post(
    '/campaigns',
    asyncRoute(async (req, res) => {
      const input = body(campaignInput, requestBody(req));
      const result = await transaction(async (client) =>
        runIdempotent({
          client,
          workspaceId: req.workspaceId,
          key: req.header('idempotency-key'),
          method: req.method,
          operation: 'campaign.create',
          body: input,
          run: async () => {
            const campaign = (
              await client.query<any>(
                `INSERT INTO campaigns(workspace_id,name,default_language,max_call_duration_seconds,max_attempts,status)
          VALUES($1,$2,$3,$4,$5,'DRAFT') RETURNING id,name,default_language AS "defaultLanguage",max_call_duration_seconds AS "maxCallDurationSeconds",max_attempts AS "maxAttempts",status,created_at AS "createdAt"`,
                [
                  req.workspaceId,
                  input.name,
                  input.defaultLanguage,
                  input.maxCallDurationSeconds,
                  input.maxAttempts,
                ],
              )
            ).rows[0];
            const leads = input.leadIds?.length
              ? await client.query(
                  `SELECT id FROM leads WHERE workspace_id=$1 AND id=ANY($2::uuid[])`,
                  [req.workspaceId, input.leadIds],
                )
              : await client.query(`SELECT id FROM leads WHERE workspace_id=$1`, [req.workspaceId]);
            for (const lead of leads.rows)
              await client.query(
                `INSERT INTO campaign_leads(campaign_id,lead_id) VALUES($1,$2) ON CONFLICT DO NOTHING`,
                [campaign.id, lead.id],
              );
            return { status: 201, body: campaign };
          },
        }),
      );
      sendData(res, req, result.body, result.status);
    }),
  );
  router.get(
    '/campaigns',
    asyncRoute(async (req, res) => {
      const p = body(page, req.query);
      const result = await query(
        `SELECT id,name,default_language AS "defaultLanguage",max_call_duration_seconds AS "maxCallDurationSeconds",max_attempts AS "maxAttempts",status,created_at AS "createdAt",started_at AS "startedAt",completed_at AS "completedAt"
      FROM campaigns WHERE workspace_id=$1 ORDER BY created_at DESC LIMIT $2 OFFSET $3`,
        [req.workspaceId, p.limit, p.offset],
      );
      sendData(res, req, { items: result.rows, limit: p.limit, offset: p.offset });
    }),
  );
  router.get(
    '/campaigns/:id',
    asyncRoute(async (req, res) => {
      const result = await query<any>(
        `SELECT id,name,default_language AS "defaultLanguage",max_call_duration_seconds AS "maxCallDurationSeconds",max_attempts AS "maxAttempts",status,created_at AS "createdAt",started_at AS "startedAt",completed_at AS "completedAt" FROM campaigns WHERE workspace_id=$1 AND id=$2`,
        [req.workspaceId, req.params.id],
      );
      if (!result.rowCount) throw new AppError('CAMPAIGN_NOT_FOUND', 'Campaign not found', 404);
      const counts = await query(
        `SELECT status,count(*)::int AS count FROM calls WHERE workspace_id=$1 AND campaign_id=$2 GROUP BY status`,
        [req.workspaceId, req.params.id],
      );
      sendData(res, req, { ...result.rows[0], callCounts: counts.rows });
    }),
  );

  router.post(
    '/campaigns/:id/start',
    asyncRoute(async (req, res) => {
      const result = await transaction(async (client) =>
        runIdempotent({
          client,
          workspaceId: req.workspaceId,
          key: req.header('idempotency-key'),
          method: req.method,
          operation: `campaign.start:${req.params.id}`,
          body: {},
          run: async () => {
            const campaign = (
              await client.query<any>(
                `SELECT * FROM campaigns WHERE id=$1 AND workspace_id=$2 FOR UPDATE`,
                [req.params.id, req.workspaceId],
              )
            ).rows[0];
            if (!campaign) throw new AppError('CAMPAIGN_NOT_FOUND', 'Campaign not found', 404);
            if (!['DRAFT', 'PAUSED'].includes(campaign.status))
              throw new AppError(
                'INVALID_CAMPAIGN_STATE',
                `Cannot start campaign in ${campaign.status}`,
                409,
              );
            const now = new Date();
            const scheduled = isWithinCallingHours(now) ? now : nextAllowedCallTime(now);
            const joins = await client.query(
              `SELECT cl.lead_id, l.phone_number FROM campaign_leads cl JOIN leads l ON l.id=cl.lead_id WHERE cl.campaign_id=$1 AND l.workspace_id=$2`,
              [campaign.id, req.workspaceId],
            );
            for (const lead of joins.rows) {
              const call = (
                await client.query<any>(
                  `INSERT INTO calls(workspace_id,campaign_id,lead_id,status,scheduled_at) VALUES($1,$2,$3,'SCHEDULED',$4) ON CONFLICT DO NOTHING RETURNING id`,
                  [req.workspaceId, campaign.id, lead.lead_id, scheduled],
                )
              ).rows[0];
              if (call) {
                const dnc = await client.query(
                  `SELECT 1 FROM dnc_entries WHERE workspace_id=$1 AND normalized_phone_number=$2`,
                  [req.workspaceId, lead.phone_number],
                );
                if (dnc.rowCount)
                  await client.query(
                    `UPDATE calls SET status='SKIPPED_DNC',failure_code='DNC',completed_at=now() WHERE id=$1`,
                    [call.id],
                  );
                else await enqueueCall(client, call.id, scheduled);
              }
            }
            const updated = (
              await client.query<any>(
                `UPDATE campaigns SET status='RUNNING',started_at=COALESCE(started_at,now()),completed_at=NULL WHERE id=$1 RETURNING id,status,started_at AS "startedAt"`,
                [campaign.id],
              )
            ).rows[0];
            return { status: 200, body: updated };
          },
        }),
      );
      sendData(res, req, result.body, result.status);
    }),
  );
  for (const [action, status] of [
    ['pause', 'PAUSED'],
    ['resume', 'RUNNING'],
    ['cancel', 'CANCELLED'],
  ] as const) {
    router.post(
      `/campaigns/:id/${action}`,
      asyncRoute(async (req, res) => {
        const result = await transaction(async (client) =>
          runIdempotent({
            client,
            workspaceId: req.workspaceId,
            key: req.header('idempotency-key'),
            method: req.method,
            operation: `campaign.${action}:${req.params.id}`,
            body: {},
            run: async () => {
              const updated = await client.query<any>(
                `UPDATE campaigns SET status=$3 WHERE id=$1 AND workspace_id=$2 AND status <> 'COMPLETED' RETURNING id,status`,
                [req.params.id, req.workspaceId, status],
              );
              if (!updated.rowCount)
                throw new AppError('INVALID_CAMPAIGN_STATE', `Cannot ${action} campaign`, 409);
              if (action === 'cancel')
                await client.query(
                  `UPDATE calls SET status='CANCELLED',completed_at=now(),failure_code='CAMPAIGN_CANCELLED' WHERE campaign_id=$1 AND workspace_id=$2 AND status IN ('PENDING','SCHEDULED','FAILED_RETRYABLE')`,
                  [req.params.id, req.workspaceId],
                );
              return { status: 200, body: updated.rows[0] };
            },
          }),
        );
        sendData(res, req, result.body, result.status);
      }),
    );
  }
  router.get(
    '/campaigns/:id/calls',
    asyncRoute(async (req, res) => {
      const p = body(page, req.query);
      const result = await query(
        `SELECT id,lead_id AS "leadId",status,attempt_number AS "attemptNumber",scheduled_at AS "scheduledAt",reserved_seconds AS "reservedSeconds",charged_seconds AS "chargedSeconds",language_used AS "languageUsed",failure_code AS "failureCode",started_at AS "startedAt",completed_at AS "completedAt" FROM calls WHERE workspace_id=$1 AND campaign_id=$2 ORDER BY created_at LIMIT $3 OFFSET $4`,
        [req.workspaceId, req.params.id, p.limit, p.offset],
      );
      sendData(res, req, { items: result.rows, limit: p.limit, offset: p.offset });
    }),
  );
  router.get(
    '/calls/:id',
    asyncRoute(async (req, res) => {
      const result = await query<any>(
        `SELECT c.*,a.id AS "attemptId",a.status AS "attemptStatus",a.failure_code AS "attemptFailureCode" FROM calls c LEFT JOIN call_attempts a ON a.call_id=c.id AND a.attempt_number=c.attempt_number WHERE c.workspace_id=$1 AND c.id=$2`,
        [req.workspaceId, req.params.id],
      );
      if (!result.rowCount) throw new AppError('CALL_NOT_FOUND', 'Call not found', 404);
      sendData(res, req, result.rows[0]);
    }),
  );

  router.get(
    '/wallet',
    asyncRoute(async (req, res) => {
      const result = await query<any>(
        `SELECT balance_seconds AS "balanceSeconds",reserved_seconds AS "reservedSeconds",balance_seconds-reserved_seconds AS "availableSeconds" FROM workspaces WHERE id=$1`,
        [req.workspaceId],
      );
      sendData(res, req, result.rows[0]);
    }),
  );
  router.post(
    '/wallet/credit',
    asyncRoute(async (req, res) => {
      if (!config.DEVELOPMENT_WALLET_CREDIT)
        throw new AppError('DISABLED', 'Wallet crediting is disabled', 403);
      const input = body(
        z.object({
          seconds: z.number().int().positive().max(86_400),
          reason: z.string().max(100).optional(),
        }),
        requestBody(req),
      );
      const result = await transaction(async (client) =>
        runIdempotent({
          client,
          workspaceId: req.workspaceId,
          key: req.header('idempotency-key'),
          method: req.method,
          operation: 'wallet.credit',
          body: input,
          run: async () => {
            const row = (
              await client.query<any>(
                `UPDATE workspaces SET balance_seconds=balance_seconds+$2,updated_at=now() WHERE id=$1 RETURNING balance_seconds AS "balanceSeconds",reserved_seconds AS "reservedSeconds"`,
                [req.workspaceId, input.seconds],
              )
            ).rows[0];
            return {
              status: 200,
              body: {
                ...row,
                availableSeconds: Number(row.balanceSeconds) - Number(row.reservedSeconds),
                reason: input.reason,
              },
            };
          },
        }),
      );
      sendData(res, req, result.body, result.status);
    }),
  );
  router.post(
    '/voice/turn',
    asyncRoute(async (req, res) => {
      const input = body(
        z.object({
          name: z.string().trim().min(1).max(100),
          phoneNumber: z.string().optional(),
          preferredLanguage: language.optional(),
          defaultLanguage: language.default('en-IN'),
          userText: z.string().max(1_000).optional(),
          audioBase64: z
            .string()
            .regex(/^[A-Za-z0-9+/]*={0,2}$/, 'audioBase64 must be valid base64')
            .max(256_000)
            .optional(),
          turnId: z.string().trim().min(1).max(100).optional(),
          mode: z.enum(['mock', 'groq', 'local']).optional(),
        }),
        requestBody(req),
      );
      const phoneNumber = input.phoneNumber ? normalizePhone(input.phoneNumber) : undefined;
      const turnId = input.turnId ?? `http-${req.requestId}`;
      const result = await runVoiceTurn({
        name: input.name,
        preferredLanguage: input.preferredLanguage,
        defaultLanguage: input.defaultLanguage ?? 'en-IN',
        userText: input.userText,
        audio: input.audioBase64 ? Buffer.from(input.audioBase64, 'base64') : undefined,
        turnId,
        mode: input.mode,
      });
      let dncAdded = false;
      if (result.intent === 'opt_out' && phoneNumber) {
        await transaction(async (client) => {
          // DNC writes and call admission use the same workspace lock ordering.
          await client.query('SELECT id FROM workspaces WHERE id=$1 FOR UPDATE', [req.workspaceId]);
          const inserted = await client.query(
            `INSERT INTO dnc_entries(workspace_id,normalized_phone_number)
             VALUES($1,$2) ON CONFLICT DO NOTHING`,
            [req.workspaceId, phoneNumber],
          );
          dncAdded = Boolean(inserted.rowCount);
        });
      }
      await recordVoiceMetrics(req.workspaceId, turnId, result.metrics);
      sendData(res, req, {
        provider: result.provider,
        language: result.language,
        fallbackReason: result.fallbackReason,
        intent: result.intent,
        transcript: result.transcript,
        responseText: result.responseText,
        events: result.events,
        metrics: result.metrics,
        errorCode: result.errorCode,
        dncAdded,
      });
    }),
  );
  router.get(
    '/metrics',
    asyncRoute(async (req, res) => {
      const [calls, durations, voice] = await Promise.all([
        query(
          `SELECT status,count(*)::int AS count FROM calls WHERE workspace_id=$1 GROUP BY status`,
          [req.workspaceId],
        ),
        query(
          `SELECT COALESCE(percentile_cont(0.5) WITHIN GROUP(ORDER BY EXTRACT(EPOCH FROM (a.finished_at-a.placed_at))*1000),0)::int AS p50,COALESCE(percentile_cont(0.95) WITHIN GROUP(ORDER BY EXTRACT(EPOCH FROM (a.finished_at-a.placed_at))*1000),0)::int AS p95 FROM call_attempts a JOIN calls c ON c.id=a.call_id WHERE c.workspace_id=$1 AND a.finished_at IS NOT NULL AND a.placed_at IS NOT NULL`,
          [req.workspaceId],
        ),
        query(
          `SELECT v.event_type,COALESCE(percentile_cont(0.5) WITHIN GROUP(ORDER BY v.latency_ms),0)::int AS p50,COALESCE(percentile_cont(0.95) WITHIN GROUP(ORDER BY v.latency_ms),0)::int AS p95 FROM voice_events v WHERE v.workspace_id=$1 AND v.latency_ms IS NOT NULL GROUP BY v.event_type`,
          [req.workspaceId],
        ),
      ]);
      sendData(res, req, {
        callStatuses: calls.rows,
        providerDurationMs: durations.rows[0],
        voice: voice.rows,
        methodology:
          'Monotonic process clocks for in-process voice events; PostgreSQL timestamps for persisted call durations.',
      });
    }),
  );
  return router;
}
