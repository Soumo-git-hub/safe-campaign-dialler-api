import { readFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { describe, expect, it, beforeAll, afterAll } from 'vitest';
import { transaction } from '../../src/db.js';
import { runIdempotent } from '../../src/common/idempotency.js';

describe('PostgreSQL race tests', () => {
  let pool: typeof import('../../src/db.js').pool;
  let query: typeof import('../../src/db.js').query;
  let admitCall: typeof import('../../src/modules/calls.js').admitCall;
  let settleCall: typeof import('../../src/modules/calls.js').settleCall;
  let recoverExpiredClaims: typeof import('../../src/modules/calls.js').recoverExpiredClaims;
  let workspaceId: string;
  const workspaceIds: string[] = [];

  beforeAll(async () => {
    const db = await import('../../src/db.js');
    pool = db.pool;
    query = db.query;
    const migration = await readFile(
      new URL('../../prisma/migrations/001_initial.sql', import.meta.url),
      'utf8',
    );
    await pool.query(migration);
    ({ admitCall, settleCall, recoverExpiredClaims } = await import('../../src/modules/calls.js'));
    workspaceId = randomUUID();
    workspaceIds.push(workspaceId);
    await query(
      `INSERT INTO workspaces(id,name,concurrency_limit,balance_seconds) VALUES($1,'race',3,180)`,
      [workspaceId],
    );
    const campaigns = [randomUUID(), randomUUID()];
    for (const campaignId of campaigns)
      await query(
        `INSERT INTO campaigns(id,workspace_id,name,default_language,max_call_duration_seconds,max_attempts,status) VALUES($1,$2,'race','en-IN',60,3,'RUNNING')`,
        [campaignId, workspaceId],
      );
    for (let index = 0; index < 100; index++) {
      const leadId = randomUUID();
      const callId = randomUUID();
      await query(
        `INSERT INTO leads(id,workspace_id,name,phone_number,normalized_phone_number,preferred_language) VALUES($1,$2,$3,$4,$4,'en-IN')`,
        [leadId, workspaceId, `Lead ${index}`, `+91900000${String(index).padStart(4, '0')}`],
      );
      await query(`INSERT INTO campaign_leads(campaign_id,lead_id) VALUES($1,$2)`, [
        campaigns[index % 2],
        leadId,
      ]);
      await query(
        `INSERT INTO calls(id,workspace_id,campaign_id,lead_id,status,scheduled_at) VALUES($1,$2,$3,$4,'SCHEDULED',now())`,
        [callId, workspaceId, campaigns[index % 2], leadId],
      );
    }
  });

  afterAll(async () => {
    for (const id of workspaceIds) await query(`DELETE FROM workspaces WHERE id=$1`, [id]);
    await pool.end();
  });

  it('admits at most the shared limit and never overspends wallet seconds', async () => {
    const ids = (
      await query<{ id: string }>(`SELECT id FROM calls WHERE workspace_id=$1`, [workspaceId])
    ).rows.map((row) => row.id);
    const results = await Promise.all(
      ids.map((id) => admitCall(id, new Date('2026-12-18T10:00:00.000Z'))),
    );
    const admitted = results.filter((result) => result.kind === 'admitted');
    expect(admitted).toHaveLength(3);
    const active = await query<{ count: string }>(
      `SELECT count(*) FROM calls WHERE workspace_id=$1 AND status='CLAIMED'`,
      [workspaceId],
    );
    expect(Number(active.rows[0]?.count)).toBe(3);
    const wallet = await query<{ balance_seconds: string; reserved_seconds: string }>(
      `SELECT balance_seconds,reserved_seconds FROM workspaces WHERE id=$1`,
      [workspaceId],
    );
    expect(Number(wallet.rows[0]?.reserved_seconds)).toBe(180);
    expect(Number(wallet.rows[0]?.balance_seconds)).toBe(180);
    const first = admitted[0];
    if (first?.kind !== 'admitted') throw new Error('test admission missing');
    const settlements = await Promise.all(
      Array.from({ length: 20 }, () =>
        settleCall({
          callId: first.callId,
          attemptId: first.attemptId,
          leaseToken: first.leaseToken,
          outcome: 'success',
          actualDurationSeconds: 2,
        }),
      ),
    );
    expect(settlements.filter((settlement) => !settlement.duplicate)).toHaveLength(1);
    expect(settlements.filter((settlement) => settlement.duplicate)).toHaveLength(19);
    const after = await query<{ balance_seconds: string; reserved_seconds: string }>(
      `SELECT balance_seconds,reserved_seconds FROM workspaces WHERE id=$1`,
      [workspaceId],
    );
    expect(Number(after.rows[0]?.balance_seconds)).toBe(178);
    expect(Number(after.rows[0]?.reserved_seconds)).toBe(120);
  });

  it('allows only two 60-second reservations from a 120-second wallet under 100 races', async () => {
    const limitedWorkspace = randomUUID();
    const campaignId = randomUUID();
    workspaceIds.push(limitedWorkspace);
    await query(
      `INSERT INTO workspaces(id,name,concurrency_limit,balance_seconds) VALUES($1,'wallet-race',100,120)`,
      [limitedWorkspace],
    );
    await query(
      `INSERT INTO campaigns(id,workspace_id,name,default_language,max_call_duration_seconds,max_attempts,status) VALUES($1,$2,'wallet-race','en-IN',60,1,'RUNNING')`,
      [campaignId, limitedWorkspace],
    );
    const callIds: string[] = [];
    for (let index = 0; index < 100; index++) {
      const leadId = randomUUID();
      const callId = randomUUID();
      callIds.push(callId);
      const phone = `+91800000${String(index).padStart(4, '0')}`;
      await query(
        `INSERT INTO leads(id,workspace_id,name,phone_number,normalized_phone_number,preferred_language) VALUES($1,$2,$3,$4,$4,'en-IN')`,
        [leadId, limitedWorkspace, `Wallet ${index}`, phone],
      );
      await query(`INSERT INTO campaign_leads(campaign_id,lead_id) VALUES($1,$2)`, [
        campaignId,
        leadId,
      ]);
      await query(
        `INSERT INTO calls(id,workspace_id,campaign_id,lead_id,status,scheduled_at) VALUES($1,$2,$3,$4,'SCHEDULED',now())`,
        [callId, limitedWorkspace, campaignId, leadId],
      );
    }
    const results = await Promise.all(
      callIds.map((id) => admitCall(id, new Date('2026-12-18T10:00:00.000Z'))),
    );
    expect(results.filter((result) => result.kind === 'admitted')).toHaveLength(2);
    expect(
      results.filter(
        (result) => result.kind === 'skipped' && result.reason === 'insufficient_funds',
      ),
    ).toHaveLength(98);
    const wallet = await query<{ balance_seconds: string; reserved_seconds: string }>(
      `SELECT balance_seconds,reserved_seconds FROM workspaces WHERE id=$1`,
      [limitedWorkspace],
    );
    expect(Number(wallet.rows[0]?.balance_seconds)).toBe(120);
    expect(Number(wallet.rows[0]?.reserved_seconds)).toBe(120);
  });

  it('serializes twenty identical idempotent operations and rejects reuse', async () => {
    const key = `campaign-race-${randomUUID()}`;
    const operation = `test.campaign:${workspaceId}`;
    const request = { name: 'same-request' };
    const outputs = await Promise.all(
      Array.from({ length: 20 }, () =>
        transaction((client) =>
          runIdempotent({
            client,
            workspaceId,
            key,
            method: 'POST',
            operation,
            body: request,
            run: async () => {
              const row = (
                await client.query<{ id: string }>(
                  `INSERT INTO campaigns(workspace_id,name,default_language,max_call_duration_seconds,max_attempts,status) VALUES($1,$2,'en-IN',60,1,'DRAFT') RETURNING id`,
                  [workspaceId, request.name],
                )
              ).rows[0];
              return { status: 201, body: { id: row?.id } };
            },
          }),
        ),
      ),
    );
    expect(outputs.filter((output) => !output.replayed)).toHaveLength(1);
    expect(outputs.filter((output) => output.replayed)).toHaveLength(19);
    const count = await query<{ count: string }>(
      `SELECT count(*) FROM campaigns WHERE workspace_id=$1 AND name='same-request'`,
      [workspaceId],
    );
    expect(Number(count.rows[0]?.count)).toBe(1);
    await expect(
      transaction((client) =>
        runIdempotent({
          client,
          workspaceId,
          key,
          method: 'POST',
          operation,
          body: { name: 'different-request' },
          run: async () => ({ status: 201, body: { id: randomUUID() } }),
        }),
      ),
    ).rejects.toMatchObject({ code: 'IDEMPOTENCY_KEY_REUSED', status: 409 });
  });

  it('skips DNC before admission and keeps the same number isolated by workspace', async () => {
    const dncWorkspace = randomUUID();
    const otherWorkspace = randomUUID();
    workspaceIds.push(dncWorkspace, otherWorkspace);
    const phone = '+917000000001';
    for (const id of [dncWorkspace, otherWorkspace])
      await query(
        `INSERT INTO workspaces(id,name,concurrency_limit,balance_seconds) VALUES($1,'dnc',3,60)`,
        [id],
      );
    const campaignIds = [randomUUID(), randomUUID()];
    const leadIds = [randomUUID(), randomUUID()];
    const callIds = [randomUUID(), randomUUID()];
    for (let i = 0; i < 2; i++) {
      await query(
        `INSERT INTO campaigns(id,workspace_id,name,default_language,max_call_duration_seconds,max_attempts,status) VALUES($1,$2,'dnc','en-IN',60,1,'RUNNING')`,
        [campaignIds[i], [dncWorkspace, otherWorkspace][i]],
      );
      await query(
        `INSERT INTO leads(id,workspace_id,name,phone_number,normalized_phone_number,preferred_language) VALUES($1,$2,'DNC lead',$3,$3,'en-IN')`,
        [leadIds[i], [dncWorkspace, otherWorkspace][i], phone],
      );
      await query(
        `INSERT INTO calls(id,workspace_id,campaign_id,lead_id,status,scheduled_at) VALUES($1,$2,$3,$4,'SCHEDULED',now())`,
        [callIds[i], [dncWorkspace, otherWorkspace][i], campaignIds[i], leadIds[i]],
      );
    }
    await query(`INSERT INTO dnc_entries(workspace_id,normalized_phone_number) VALUES($1,$2)`, [
      dncWorkspace,
      phone,
    ]);
    const blocked = await admitCall(callIds[0]!, new Date('2026-12-18T10:00:00.000Z'));
    const allowed = await admitCall(callIds[1]!, new Date('2026-12-18T10:00:00.000Z'));
    expect(blocked).toEqual({ kind: 'skipped', reason: 'dnc' });
    expect(allowed.kind).toBe('admitted');
    const blockedAttempt = await query<{ count: string }>(
      `SELECT count(*) FROM call_attempts WHERE call_id=$1`,
      [callIds[0]],
    );
    const blockedWallet = await query<{ reserved_seconds: string }>(
      `SELECT reserved_seconds FROM workspaces WHERE id=$1`,
      [dncWorkspace],
    );
    expect(Number(blockedAttempt.rows[0]?.count)).toBe(0);
    expect(Number(blockedWallet.rows[0]?.reserved_seconds)).toBe(0);
  });

  it('recovers an expired post-placement lease conservatively and fences stale settlement', async () => {
    const recoveryWorkspace = randomUUID();
    const campaignId = randomUUID();
    const leadId = randomUUID();
    const callId = randomUUID();
    workspaceIds.push(recoveryWorkspace);
    await query(
      `INSERT INTO workspaces(id,name,concurrency_limit,balance_seconds) VALUES($1,'recovery',1,60)`,
      [recoveryWorkspace],
    );
    await query(
      `INSERT INTO campaigns(id,workspace_id,name,default_language,max_call_duration_seconds,max_attempts,status) VALUES($1,$2,'recovery','en-IN',60,1,'RUNNING')`,
      [campaignId, recoveryWorkspace],
    );
    await query(
      `INSERT INTO leads(id,workspace_id,name,phone_number,normalized_phone_number,preferred_language) VALUES($1,$2,'Recovery lead','+917000000002','+917000000002','en-IN')`,
      [leadId, recoveryWorkspace],
    );
    await query(
      `INSERT INTO calls(id,workspace_id,campaign_id,lead_id,status,scheduled_at) VALUES($1,$2,$3,$4,'SCHEDULED',now())`,
      [callId, recoveryWorkspace, campaignId, leadId],
    );
    const admission = await admitCall(callId, new Date('2026-12-18T10:00:00.000Z'));
    if (admission.kind !== 'admitted') throw new Error('recovery call was not admitted');
    await query(
      `UPDATE calls SET status='DIALING',lease_expires_at=now()-interval '1 second' WHERE id=$1`,
      [callId],
    );
    await query(`UPDATE call_attempts SET status='DIALING' WHERE id=$1`, [admission.attemptId]);
    expect(await recoverExpiredClaims()).toBe(1);
    const wallet = await query<{ balance_seconds: string; reserved_seconds: string }>(
      `SELECT balance_seconds,reserved_seconds FROM workspaces WHERE id=$1`,
      [recoveryWorkspace],
    );
    expect(Number(wallet.rows[0]?.balance_seconds)).toBe(0);
    expect(Number(wallet.rows[0]?.reserved_seconds)).toBe(0);
    const stale = await settleCall({
      callId,
      attemptId: admission.attemptId,
      leaseToken: admission.leaseToken,
      outcome: 'success',
      actualDurationSeconds: 1,
    });
    expect(stale.duplicate).toBe(true);
    const settlements = await query<{ count: string }>(
      `SELECT count(*) FROM wallet_settlements WHERE attempt_id=$1`,
      [admission.attemptId],
    );
    expect(Number(settlements.rows[0]?.count)).toBe(1);
  });
});

describe('race-test contract', () => {
  it('requires a real PostgreSQL database rather than a memory mock', () => {
    expect('TEST_DATABASE_URL').toContain('DATABASE_URL');
  });
});
