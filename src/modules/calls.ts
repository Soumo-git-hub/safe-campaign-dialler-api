import { randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import { config } from '../config.js';
import { transaction } from '../db.js';
import { AppError } from '../common/errors.js';
import { isWithinCallingHours, nextAllowedCallTime } from '../common/time.js';
import { languageOrFallback, type Language } from './languages.js';

export type AdmissionResult =
  | {
      kind: 'admitted';
      callId: string;
      attemptId: string;
      leaseToken: string;
      phoneNumber: string;
      durationSeconds: number;
      maxAttempts: number;
      attemptNumber: number;
      language: Language;
    }
  | {
      kind: 'rescheduled';
      reason: 'outside_calling_hours' | 'concurrency_limit' | 'scheduled_for_future';
      nextAt: Date;
    }
  | {
      kind: 'skipped';
      reason: 'dnc' | 'insufficient_funds' | 'campaign_not_running' | 'already_done';
    };

export async function enqueueCall(
  client: PoolClient,
  callId: string,
  availableAt: Date,
): Promise<void> {
  await client.query(
    `INSERT INTO jobs(call_id, available_at) VALUES ($1,$2) ON CONFLICT DO NOTHING`,
    [callId, availableAt],
  );
}

export async function admitCall(callId: string, now = new Date()): Promise<AdmissionResult> {
  return transaction(async (client) => {
    const identity = (
      await client.query<{ workspace_id: string }>(`SELECT workspace_id FROM calls WHERE id=$1`, [
        callId,
      ])
    ).rows[0];
    if (!identity) throw new AppError('CALL_NOT_FOUND', 'Call not found', 404);
    await client.query(`SELECT id FROM workspaces WHERE id=$1 FOR UPDATE`, [identity.workspace_id]);
    const call = (
      await client.query<any>(
        `SELECT c.*, l.phone_number, l.preferred_language, ca.status AS campaign_status,
      ca.default_language, ca.max_call_duration_seconds, ca.max_attempts
      FROM calls c JOIN leads l ON l.id=c.lead_id JOIN campaigns ca ON ca.id=c.campaign_id
      JOIN workspaces w ON w.id=c.workspace_id WHERE c.id=$1 FOR UPDATE`,
        [callId],
      )
    ).rows[0];
    if (!call) throw new AppError('CALL_NOT_FOUND', 'Call not found', 404);
    const workspace = (
      await client.query<any>(`SELECT * FROM workspaces WHERE id=$1`, [call.workspace_id])
    ).rows[0];
    if (!['PENDING', 'SCHEDULED', 'FAILED_RETRYABLE'].includes(call.status))
      return { kind: 'skipped', reason: 'already_done' };
    if (call.campaign_status !== 'RUNNING')
      return { kind: 'skipped', reason: 'campaign_not_running' };
    const dnc = await client.query(
      `SELECT 1 FROM dnc_entries WHERE workspace_id=$1 AND normalized_phone_number=$2`,
      [call.workspace_id, call.phone_number],
    );
    if (dnc.rowCount) {
      await client.query(
        `UPDATE calls SET status='SKIPPED_DNC', completed_at=now(), failure_code='DNC' WHERE id=$1`,
        [callId],
      );
      return { kind: 'skipped', reason: 'dnc' };
    }
    const scheduledAt = new Date(call.scheduled_at);
    if (scheduledAt > now)
      return { kind: 'rescheduled', reason: 'scheduled_for_future', nextAt: scheduledAt };
    if (!isWithinCallingHours(now)) {
      const nextAt = nextAllowedCallTime(now);
      await client.query(`UPDATE calls SET scheduled_at=$2 WHERE id=$1`, [callId, nextAt]);
      return { kind: 'rescheduled', reason: 'outside_calling_hours', nextAt };
    }
    const active = Number(
      (
        await client.query<{ count: string }>(
          `SELECT count(*) FROM calls
      WHERE workspace_id=$1 AND status IN ('CLAIMED','DIALING','IN_PROGRESS') AND lease_expires_at > $2`,
          [call.workspace_id, now],
        )
      ).rows[0]?.count ?? 0,
    );
    if (active >= workspace.concurrency_limit) {
      const deterministicJitter = callId.charCodeAt(0) % 500;
      const nextAt = new Date(now.getTime() + 500 + deterministicJitter);
      await client.query(`UPDATE calls SET scheduled_at=$2 WHERE id=$1`, [callId, nextAt]);
      return { kind: 'rescheduled', reason: 'concurrency_limit', nextAt };
    }
    const durationSeconds = Number(call.max_call_duration_seconds);
    const available = Number(workspace.balance_seconds) - Number(workspace.reserved_seconds);
    if (available < durationSeconds) {
      await client.query(
        `UPDATE calls SET status='SKIPPED_INSUFFICIENT_FUNDS', completed_at=now(), failure_code='INSUFFICIENT_FUNDS' WHERE id=$1`,
        [callId],
      );
      return { kind: 'skipped', reason: 'insufficient_funds' };
    }
    const leaseToken = randomUUID();
    const attemptId = randomUUID();
    const attemptNumber = Number(call.attempt_number) + 1;
    const language = languageOrFallback(call.preferred_language, call.default_language as Language);
    await client.query(
      `UPDATE workspaces SET reserved_seconds=reserved_seconds+$2, updated_at=now() WHERE id=$1`,
      [call.workspace_id, durationSeconds],
    );
    await client.query(
      `INSERT INTO call_attempts(id, call_id, attempt_number, lease_token, reserved_seconds, status)
      VALUES ($1,$2,$3,$4,$5,'CLAIMED')`,
      [attemptId, callId, attemptNumber, leaseToken, durationSeconds],
    );
    await client.query(
      `UPDATE calls SET status='CLAIMED', attempt_number=$2, lease_expires_at=now()+make_interval(secs=>$3),
      lease_token=$4, reserved_seconds=$5, language_used=$6, started_at=now(), failure_code=NULL WHERE id=$1`,
      [callId, attemptNumber, config.LEASE_SECONDS, leaseToken, durationSeconds, language.language],
    );
    return {
      kind: 'admitted',
      callId,
      attemptId,
      leaseToken,
      phoneNumber: call.phone_number,
      durationSeconds,
      maxAttempts: call.max_attempts,
      attemptNumber,
      language: language.language,
    };
  });
}

export async function settleCall(input: {
  callId: string;
  attemptId: string;
  leaseToken: string;
  outcome: 'success' | 'retryable' | 'permanent' | 'ambiguous';
  actualDurationSeconds: number;
  failureCode?: string;
  providerCallId?: string;
}): Promise<{ retryAt?: Date; chargedSeconds: number; duplicate: boolean }> {
  return transaction(async (client) => {
    const identity = (
      await client.query<{ workspace_id: string }>(`SELECT workspace_id FROM calls WHERE id=$1`, [
        input.callId,
      ])
    ).rows[0];
    if (!identity) throw new AppError('CALL_NOT_FOUND', 'Call not found', 404);
    await client.query(`SELECT id FROM workspaces WHERE id=$1 FOR UPDATE`, [identity.workspace_id]);
    const attempt = (
      await client.query<any>(
        `SELECT a.*, c.workspace_id, c.campaign_id, c.attempt_number, ca.max_attempts,
      ca.status AS campaign_status FROM call_attempts a JOIN calls c ON c.id=a.call_id JOIN campaigns ca ON ca.id=c.campaign_id
      WHERE a.id=$1 AND a.lease_token=$2 FOR UPDATE`,
        [input.attemptId, input.leaseToken],
      )
    ).rows[0];
    if (!attempt || attempt.call_id !== input.callId)
      throw new AppError('STALE_LEASE', 'Attempt lease is no longer valid', 409);
    const already = await client.query(`SELECT 1 FROM wallet_settlements WHERE attempt_id=$1`, [
      input.attemptId,
    ]);
    if (already.rowCount) return { chargedSeconds: 0, duplicate: true };
    const reserved = Number(attempt.reserved_seconds);
    const measured = Math.max(0, Math.floor(input.actualDurationSeconds));
    const charged = Math.min(measured, reserved);
    const anomaly = measured > reserved ? 'DURATION_EXCEEDED_RESERVATION' : null;
    await client.query(
      `INSERT INTO wallet_settlements(attempt_id,workspace_id,reserved_seconds,charged_seconds,anomaly_code)
      VALUES ($1,$2,$3,$4,$5)`,
      [input.attemptId, attempt.workspace_id, reserved, charged, anomaly],
    );
    await client.query(
      `UPDATE workspaces SET balance_seconds=balance_seconds-$2, reserved_seconds=reserved_seconds-$3, updated_at=now() WHERE id=$1`,
      [attempt.workspace_id, charged, reserved],
    );
    const retryable =
      input.outcome === 'retryable' &&
      Number(attempt.attempt_number) < Number(attempt.max_attempts) &&
      attempt.campaign_status === 'RUNNING';
    const retryAt = retryable
      ? new Date(Date.now() + retryDelay(Number(attempt.attempt_number)))
      : undefined;
    const callStatus =
      input.outcome === 'success' ? 'COMPLETED' : retryable ? 'FAILED_RETRYABLE' : 'FAILED_FINAL';
    await client.query(
      `UPDATE call_attempts SET status=$2, failure_code=$3, provider_call_id=$4, finished_at=now(), actual_duration_seconds=$5 WHERE id=$1`,
      [
        input.attemptId,
        input.outcome === 'success' ? 'COMPLETED' : 'FAILED',
        input.failureCode ?? anomaly,
        input.providerCallId ?? null,
        measured,
      ],
    );
    await client.query(
      `UPDATE calls SET status=$2, charged_seconds=charged_seconds+$3, reserved_seconds=0, lease_expires_at=NULL, lease_token=NULL, completed_at=CASE WHEN $2 IN ('COMPLETED','FAILED_FINAL') THEN now() ELSE NULL END, scheduled_at=COALESCE($4,scheduled_at), failure_code=$5, provider_call_id=COALESCE($6,provider_call_id) WHERE id=$1`,
      [
        input.callId,
        callStatus,
        charged,
        retryAt ?? null,
        input.failureCode ?? anomaly ?? null,
        input.providerCallId ?? null,
      ],
    );
    if (retryable && retryAt) await enqueueCall(client, input.callId, retryAt);
    return { retryAt, chargedSeconds: charged, duplicate: false };
  });
}

function retryDelay(attemptNumber: number): number {
  const cap = Math.min(
    config.RETRY_MAX_SECONDS,
    config.RETRY_BASE_SECONDS * 2 ** Math.max(0, attemptNumber - 1),
  );
  return cap * 1000;
}

export async function recoverExpiredClaims(): Promise<number> {
  return transaction(async (client) => {
    const expired = (
      await client.query<any>(`SELECT a.id attempt_id, a.call_id, a.lease_token, a.status attempt_status FROM call_attempts a JOIN calls c ON c.id=a.call_id
      WHERE c.status IN ('CLAIMED','DIALING','IN_PROGRESS') AND c.lease_expires_at < now()
      `)
    ).rows;
    for (const attempt of expired) {
      const identity = (
        await client.query<{ workspace_id: string }>(`SELECT workspace_id FROM calls WHERE id=$1`, [
          attempt.call_id,
        ])
      ).rows[0];
      if (!identity) continue;
      await client.query(`SELECT id FROM workspaces WHERE id=$1 FOR UPDATE`, [
        identity.workspace_id,
      ]);
      const stillExpired = (
        await client.query<any>(
          `SELECT c.workspace_id,c.reserved_seconds,campaign.max_attempts,ca.attempt_number,ca.status attempt_status,campaign.status campaign_status
        FROM calls c JOIN call_attempts ca ON ca.id=$1 JOIN campaigns campaign ON campaign.id=c.campaign_id
        WHERE c.id=$2 AND c.status IN ('CLAIMED','DIALING','IN_PROGRESS') AND c.lease_expires_at < now() FOR UPDATE`,
          [attempt.attempt_id, attempt.call_id],
        )
      ).rows[0];
      if (!stillExpired) continue;
      const settlement = await client.query(
        `SELECT 1 FROM wallet_settlements WHERE attempt_id=$1`,
        [attempt.attempt_id],
      );
      if (!settlement.rowCount) {
        const providerUnknown =
          stillExpired.attempt_status === 'DIALING' ||
          stillExpired.attempt_status === 'IN_PROGRESS';
        const recoveredCharge = providerUnknown ? Number(stillExpired.reserved_seconds) : 0;
        const anomalyCode = providerUnknown
          ? 'LEASE_EXPIRED_PROVIDER_UNKNOWN'
          : 'LEASE_EXPIRED_BEFORE_PLACEMENT';
        await client.query(
          `INSERT INTO wallet_settlements(attempt_id,workspace_id,reserved_seconds,charged_seconds,anomaly_code) VALUES($1,$2,$3,$4,$5)`,
          [
            attempt.attempt_id,
            stillExpired.workspace_id,
            stillExpired.reserved_seconds,
            recoveredCharge,
            anomalyCode,
          ],
        );
        await client.query(
          `UPDATE workspaces SET balance_seconds=balance_seconds-$2,reserved_seconds=reserved_seconds-$3,updated_at=now() WHERE id=$1`,
          [stillExpired.workspace_id, recoveredCharge, stillExpired.reserved_seconds],
        );
        const retryable =
          !providerUnknown &&
          stillExpired.campaign_status === 'RUNNING' &&
          Number(stillExpired.attempt_number) < Number(stillExpired.max_attempts);
        const next = retryable
          ? new Date(Date.now() + retryDelay(Number(stillExpired.attempt_number)))
          : null;
        await client.query(
          `UPDATE calls SET status=$2,charged_seconds=charged_seconds+$3,reserved_seconds=0,lease_expires_at=NULL,lease_token=NULL,scheduled_at=COALESCE($4,scheduled_at),failure_code=$5 WHERE id=$1`,
          [
            attempt.call_id,
            retryable ? 'FAILED_RETRYABLE' : 'FAILED_FINAL',
            recoveredCharge,
            next,
            anomalyCode,
          ],
        );
        await client.query(
          `UPDATE call_attempts SET status='ABANDONED',failure_code=$2,finished_at=now(),actual_duration_seconds=$3 WHERE id=$1`,
          [attempt.attempt_id, anomalyCode, recoveredCharge],
        );
        if (next) await enqueueCall(client, attempt.call_id, next);
      }
    }
    return expired.length;
  });
}
