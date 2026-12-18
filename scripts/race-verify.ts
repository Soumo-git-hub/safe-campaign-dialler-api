import { randomUUID } from 'node:crypto';

const databaseUrl = process.env.TEST_DATABASE_URL;
if (!databaseUrl) throw new Error('TEST_DATABASE_URL is required for race verification');
if (!/(test|integration)/i.test(decodeURIComponent(new URL(databaseUrl).pathname.slice(1)))) {
  throw new Error('Refusing to run race verification outside an isolated test database');
}
process.env.NODE_ENV = 'test';
process.env.DATABASE_URL = databaseUrl;

const { pool, query, transaction } = await import('../src/db.js');
const { runIdempotent } = await import('../src/common/idempotency.js');
const { admitCall, recoverExpiredClaims, settleCall } = await import('../src/modules/calls.js');

const fixedNow = new Date('2026-12-18T10:00:00.000Z');
function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

async function fixture(name: string, limit: number, balance: number, duration = 60) {
  const workspaceId = randomUUID();
  const campaignId = randomUUID();
  await query(
    `INSERT INTO workspaces(id,name,concurrency_limit,balance_seconds) VALUES($1,$2,$3,$4)`,
    [workspaceId, name, limit, balance],
  );
  await query(
    `INSERT INTO campaigns(id,workspace_id,name,default_language,max_call_duration_seconds,max_attempts,status)
     VALUES($1,$2,$3,'en-IN',${duration},3,'RUNNING')`,
    [campaignId, workspaceId, name],
  );
  return { workspaceId, campaignId };
}

async function callsFor(workspaceId: string, campaignId: string, count: number, prefix: string) {
  const ids: string[] = [];
  for (let index = 0; index < count; index++) {
    const leadId = randomUUID();
    const callId = randomUUID();
    const phone = `+9191${prefix}${String(index).padStart(8, '0')}`;
    await query(
      `INSERT INTO leads(id,workspace_id,name,phone_number,normalized_phone_number,preferred_language)
       VALUES($1,$2,$3,$4,$4,'en-IN')`,
      [leadId, workspaceId, `${prefix}-${index}`, phone],
    );
    await query(
      `INSERT INTO calls(id,workspace_id,campaign_id,lead_id,status,scheduled_at)
       VALUES($1,$2,$3,$4,'SCHEDULED','2026-12-18T09:00:00.000Z')`,
      [callId, workspaceId, campaignId, leadId],
    );
    ids.push(callId);
  }
  return ids;
}

const workspaces: string[] = [];
try {
  const concurrency = await fixture('race-concurrency', 3, 180);
  workspaces.push(concurrency.workspaceId);
  const idempotencyKey = `race-${randomUUID()}`;
  const idempotencyOutputs = await Promise.all(
    Array.from({ length: 20 }, () =>
      transaction((client) =>
        runIdempotent({
          client,
          workspaceId: concurrency.workspaceId,
          key: idempotencyKey,
          method: 'POST',
          operation: 'race.campaign:create',
          body: { name: 'same' },
          run: async () => {
            const row = (
              await client.query<{ id: string }>(
                `INSERT INTO campaigns(workspace_id,name,default_language,max_call_duration_seconds,max_attempts,status)
                 VALUES($1,'idempotent','en-IN',60,1,'DRAFT') RETURNING id`,
                [concurrency.workspaceId],
              )
            ).rows[0];
            return { status: 201, body: { id: row?.id } };
          },
        }),
      ),
    ),
  );
  assert(
    idempotencyOutputs.filter((result) => !result.replayed).length === 1 &&
      idempotencyOutputs.filter((result) => result.replayed).length === 19,
    'concurrent idempotency requests did not serialize to one operation',
  );
  let idempotencyConflict = false;
  try {
    await transaction((client) =>
      runIdempotent({
        client,
        workspaceId: concurrency.workspaceId,
        key: idempotencyKey,
        method: 'POST',
        operation: 'race.campaign:create',
        body: { name: 'different' },
        run: async () => ({ status: 201, body: {} }),
      }),
    );
  } catch (error) {
    idempotencyConflict =
      error instanceof Error && 'code' in error && error.code === 'IDEMPOTENCY_KEY_REUSED';
  }
  assert(idempotencyConflict, 'different idempotency payload did not return a conflict');
  const concurrencyCalls = await callsFor(
    concurrency.workspaceId,
    concurrency.campaignId,
    100,
    '31',
  );
  let maxActive = 0;
  let monitoring = true;
  const monitor = (async () => {
    while (monitoring) {
      const row = await query<{ count: string }>(
        `SELECT count(*) FROM calls WHERE workspace_id=$1 AND status IN ('CLAIMED','DIALING','IN_PROGRESS')`,
        [concurrency.workspaceId],
      );
      maxActive = Math.max(maxActive, Number(row.rows[0]?.count ?? 0));
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
  })();
  const admissions = await Promise.all(concurrencyCalls.map((id) => admitCall(id, fixedNow)));
  monitoring = false;
  await monitor;
  const admittedConcurrency = admissions.filter((result) => result.kind === 'admitted');
  assert(
    admittedConcurrency.length === 3,
    `expected 3 admitted calls, got ${admittedConcurrency.length}`,
  );
  assert(maxActive <= 3, `active claims exceeded limit: ${maxActive}`);

  const wallet = await fixture('race-wallet', 100, 120);
  workspaces.push(wallet.workspaceId);
  const walletCalls = await callsFor(wallet.workspaceId, wallet.campaignId, 100, '32');
  const walletAdmissions = await Promise.all(walletCalls.map((id) => admitCall(id, fixedNow)));
  const admittedWallet = walletAdmissions.filter((result) => result.kind === 'admitted');
  assert(admittedWallet.length === 2, `expected 2 wallet admissions, got ${admittedWallet.length}`);
  const reserved = await query<{ balance_seconds: string; reserved_seconds: string }>(
    `SELECT balance_seconds,reserved_seconds FROM workspaces WHERE id=$1`,
    [wallet.workspaceId],
  );
  assert(Number(reserved.rows[0]?.balance_seconds) >= 0, 'wallet balance became negative');
  assert(
    Number(reserved.rows[0]?.reserved_seconds) === 120,
    'wallet did not reserve exactly 120 seconds',
  );

  const first = admittedWallet[0];
  assert(first?.kind === 'admitted', 'missing first wallet admission');
  const settlements = await Promise.all(
    Array.from({ length: 20 }, () =>
      settleCall({
        callId: first.callId,
        attemptId: first.attemptId,
        leaseToken: first.leaseToken,
        outcome: 'success',
        actualDurationSeconds: 18,
      }),
    ),
  );
  assert(
    settlements.filter((result) => !result.duplicate).length === 1,
    'duplicate settlement charged twice',
  );
  for (const admission of admittedWallet) {
    if (admission.kind === 'admitted' && admission.attemptId !== first.attemptId)
      await settleCall({
        callId: admission.callId,
        attemptId: admission.attemptId,
        leaseToken: admission.leaseToken,
        outcome: 'success',
        actualDurationSeconds: 18,
      });
  }
  const settledWallet = await query<{ balance_seconds: string; reserved_seconds: string }>(
    `SELECT balance_seconds,reserved_seconds FROM workspaces WHERE id=$1`,
    [wallet.workspaceId],
  );
  assert(
    Number(settledWallet.rows[0]?.balance_seconds) === 84,
    'actual duration charge was incorrect',
  );
  assert(
    Number(settledWallet.rows[0]?.reserved_seconds) === 0,
    'reservation leaked after settlement',
  );

  const dnc = await fixture('race-dnc', 1, 60);
  const other = await fixture('race-dnc-other', 1, 60);
  workspaces.push(dnc.workspaceId, other.workspaceId);
  const dncCall = (await callsFor(dnc.workspaceId, dnc.campaignId, 1, '33'))[0]!;
  const otherCall = (await callsFor(other.workspaceId, other.campaignId, 1, '33'))[0]!;
  const phone = '+91913300000000';
  await query(`UPDATE leads SET phone_number=$2,normalized_phone_number=$2 WHERE workspace_id=$1`, [
    dnc.workspaceId,
    phone,
  ]);
  await query(`UPDATE leads SET phone_number=$2,normalized_phone_number=$2 WHERE workspace_id=$1`, [
    other.workspaceId,
    phone,
  ]);
  await query(`INSERT INTO dnc_entries(workspace_id,normalized_phone_number) VALUES($1,$2)`, [
    dnc.workspaceId,
    phone,
  ]);
  const blocked = await admitCall(dncCall, fixedNow);
  const allowed = await admitCall(otherCall, fixedNow);
  assert(blocked.kind === 'skipped' && blocked.reason === 'dnc', 'DNC admission was not blocked');
  assert(allowed.kind === 'admitted', 'DNC leaked across workspace or blocked allowed workspace');
  if (allowed.kind === 'admitted')
    await settleCall({
      callId: allowed.callId,
      attemptId: allowed.attemptId,
      leaseToken: allowed.leaseToken,
      outcome: 'success',
      actualDurationSeconds: 1,
    });

  const recovery = await fixture('race-recovery', 1, 60);
  workspaces.push(recovery.workspaceId);
  const recoveryCall = (await callsFor(recovery.workspaceId, recovery.campaignId, 1, '34'))[0]!;
  const admission = await admitCall(recoveryCall, fixedNow);
  assert(admission.kind === 'admitted', 'recovery call was not admitted');
  await query(
    `UPDATE calls SET status='DIALING',lease_expires_at=now()-interval '1 second' WHERE id=$1`,
    [recoveryCall],
  );
  await query(`UPDATE call_attempts SET status='DIALING' WHERE id=$1`, [admission.attemptId]);
  assert((await recoverExpiredClaims()) === 1, 'expired lease was not recovered');
  const recoveredWallet = await query<{ balance_seconds: string; reserved_seconds: string }>(
    `SELECT balance_seconds,reserved_seconds FROM workspaces WHERE id=$1`,
    [recovery.workspaceId],
  );
  assert(
    Number(recoveredWallet.rows[0]?.reserved_seconds) === 0,
    'expired lease reservation leaked',
  );

  console.log(
    JSON.stringify(
      {
        concurrency: { attempted: 100, admitted: admittedConcurrency.length, maxActive },
        idempotency: { attempted: 20, created: 1, replays: 19, conflict: idempotencyConflict },
        wallet: {
          attempted: 100,
          admitted: admittedWallet.length,
          balanceAfterSettlement: Number(settledWallet.rows[0]?.balance_seconds),
          reservedAfterSettlement: Number(settledWallet.rows[0]?.reserved_seconds),
          duplicateSettlementResponses: settlements.filter((result) => result.duplicate).length,
        },
        dnc: {
          blocked: blocked.kind === 'skipped' && blocked.reason === 'dnc',
          otherWorkspaceAdmitted: allowed.kind === 'admitted',
        },
        recovery: {
          expiredClaimsRecovered: 1,
          reservedAfterRecovery: Number(recoveredWallet.rows[0]?.reserved_seconds),
        },
      },
      null,
      2,
    ),
  );
} finally {
  for (const workspaceId of workspaces)
    await query(`DELETE FROM workspaces WHERE id=$1`, [workspaceId]);
  await pool.end();
}
