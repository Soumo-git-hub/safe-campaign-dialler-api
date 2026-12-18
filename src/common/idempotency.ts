import { createHash } from 'node:crypto';
import type { PoolClient } from 'pg';
import { AppError } from './errors.js';

export function requestHash(method: string, operation: string, body: unknown): string {
  return createHash('sha256').update(JSON.stringify({ method, operation, body })).digest('hex');
}

export async function runIdempotent<T>(input: {
  client: PoolClient;
  workspaceId: string;
  key?: string;
  method: string;
  operation: string;
  body: unknown;
  run: () => Promise<{ status: number; body: T }>;
}): Promise<{ status: number; body: T; replayed: boolean }> {
  if (!input.key) {
    const result = await input.run();
    return { ...result, replayed: false };
  }
  if (input.key.length > 200)
    throw new AppError(
      'INVALID_IDEMPOTENCY_KEY',
      'Idempotency-Key must be 200 characters or fewer',
      422,
    );
  const hash = requestHash(input.method, input.operation, input.body);
  await input.client.query(
    `INSERT INTO idempotency_keys(workspace_id, key, request_hash, operation)
     VALUES ($1,$2,$3,$4) ON CONFLICT (workspace_id,key) DO NOTHING`,
    [input.workspaceId, input.key, hash, input.operation],
  );
  const existing = (
    await input.client.query<{
      request_hash: string;
      operation: string;
      response_status: number | null;
      response_body: T | null;
    }>(
      `SELECT request_hash, operation, response_status, response_body FROM idempotency_keys
      WHERE workspace_id=$1 AND key=$2 FOR UPDATE`,
      [input.workspaceId, input.key],
    )
  ).rows[0];
  if (!existing)
    throw new AppError('IDEMPOTENCY_ERROR', 'Could not establish idempotency record', 500);
  if (existing.request_hash !== hash || existing.operation !== input.operation) {
    throw new AppError(
      'IDEMPOTENCY_KEY_REUSED',
      'Idempotency-Key was used with a different request',
      409,
    );
  }
  if (existing.response_body !== null && existing.response_status !== null) {
    return { status: existing.response_status, body: existing.response_body, replayed: true };
  }
  const result = await input.run();
  await input.client.query(
    `UPDATE idempotency_keys SET response_status=$3, response_body=$4
     WHERE workspace_id=$1 AND key=$2`,
    [input.workspaceId, input.key, result.status, JSON.stringify(result.body)],
  );
  return { ...result, replayed: false };
}
