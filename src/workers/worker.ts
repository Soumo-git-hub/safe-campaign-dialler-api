import { randomUUID } from 'node:crypto';
import { query, transaction } from '../db.js';
import { config } from '../config.js';
import { admitCall, recoverExpiredClaims, settleCall } from '../modules/calls.js';
import { ProviderError, type DiallerProvider } from '../modules/dialler.js';
import { createDiallerProvider } from '../modules/twilio-voice.js';

export class CallWorker {
  private running = false;
  private timer?: NodeJS.Timeout;
  readonly provider: DiallerProvider;
  constructor(provider = createDiallerProvider()) {
    this.provider = provider;
  }
  start(): void {
    if (this.running) return;
    this.running = true;
    void this.loop();
  }
  async stop(): Promise<void> {
    this.running = false;
    if (this.timer) clearTimeout(this.timer);
  }
  private async loop(): Promise<void> {
    while (this.running) {
      try {
        await recoverExpiredClaims();
        await this.processOne();
      } catch (error) {
        console.error(
          JSON.stringify({
            event: 'worker_error',
            error: error instanceof Error ? error.message : 'unknown',
          }),
        );
      }
      await new Promise<void>((resolve) => {
        this.timer = setTimeout(resolve, config.WORKER_POLL_MS);
      });
    }
  }
  private async nextJob(): Promise<{ id: string; callId: string } | undefined> {
    return transaction(async (client) => {
      const row = (
        await client.query<any>(`SELECT id,call_id FROM jobs WHERE done_at IS NULL AND available_at<=now()
        AND (claimed_at IS NULL OR claimed_at < now()-interval '30 seconds') ORDER BY available_at LIMIT 1 FOR UPDATE SKIP LOCKED`)
      ).rows[0];
      if (!row) return undefined;
      await client.query(`UPDATE jobs SET claimed_at=now(),claimed_by=$2 WHERE id=$1`, [
        row.id,
        randomUUID(),
      ]);
      return { id: row.id, callId: row.call_id };
    });
  }
  private async processOne(): Promise<void> {
    const job = await this.nextJob();
    if (!job) return;
    const admission = await admitCall(job.callId);
    if (admission.kind !== 'admitted') {
      if (admission.kind === 'rescheduled')
        await query(`UPDATE jobs SET claimed_at=NULL,claimed_by=NULL,available_at=$2 WHERE id=$1`, [
          job.id,
          admission.nextAt,
        ]);
      else await query(`UPDATE jobs SET done_at=now() WHERE id=$1`, [job.id]);
      return;
    }
    // The durable call lease is now the recovery boundary. Closing the dispatch
    // job before the provider side effect lets a retry job be created by settlement
    // and lets lease recovery handle a worker crash after this point.
    await query(`UPDATE jobs SET done_at=now() WHERE id=$1`, [job.id]);
    await query(
      `UPDATE call_attempts SET status='DIALING',placed_at=now() WHERE id=$1 AND lease_token=$2`,
      [admission.attemptId, admission.leaseToken],
    );
    await query(`UPDATE calls SET status='DIALING' WHERE id=$1 AND lease_token=$2`, [
      admission.callId,
      admission.leaseToken,
    ]);
    try {
      const placed = await this.provider.placeCall({
        attemptId: admission.attemptId,
        phoneNumber: admission.phoneNumber,
        maxDurationSeconds: admission.durationSeconds,
      });
      await query(`UPDATE call_attempts SET status='IN_PROGRESS',provider_call_id=$2 WHERE id=$1`, [
        admission.attemptId,
        placed.providerCallId,
      ]);
      await query(
        `UPDATE calls SET status='IN_PROGRESS',provider_call_id=$2 WHERE id=$1 AND lease_token=$3`,
        [admission.callId, placed.providerCallId, admission.leaseToken],
      );
      await settleCall({
        callId: admission.callId,
        attemptId: admission.attemptId,
        leaseToken: admission.leaseToken,
        outcome: 'success',
        actualDurationSeconds: placed.durationSeconds,
        providerCallId: placed.providerCallId,
      });
    } catch (error) {
      const providerError =
        error instanceof ProviderError ? error : new ProviderError('timeout', true);
      if (providerError.details) {
        console.error(
          JSON.stringify({
            event: 'provider_error',
            provider: 'twilio',
            httpStatus: providerError.details.httpStatus,
            code: providerError.details.providerCode,
            message: providerError.details.providerMessage,
            moreInfo: providerError.details.moreInfo,
          }),
        );
      }
      const outcome =
        providerError.code === 'busy' && !providerError.ambiguous
          ? 'retryable'
          : providerError.code === 'permanent_failure'
            ? 'permanent'
            : 'ambiguous';
      await settleCall({
        callId: admission.callId,
        attemptId: admission.attemptId,
        leaseToken: admission.leaseToken,
        outcome,
        actualDurationSeconds: providerError.ambiguous ? admission.durationSeconds : 0,
        failureCode: providerError.code,
      });
    }
  }
}
