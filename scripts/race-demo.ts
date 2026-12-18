import { query, pool } from '../src/db.js';
import { admitCall } from '../src/modules/calls.js';

const callIds = (
  await query<{ id: string }>(
    `SELECT id FROM calls WHERE status IN ('SCHEDULED','PENDING') LIMIT 100`,
  )
).rows.map((row) => row.id);
const results = await Promise.all(callIds.map((id) => admitCall(id)));
console.log(
  JSON.stringify(
    {
      attempted: results.length,
      admitted: results.filter((r) => r.kind === 'admitted').length,
      outcomes: results.reduce<Record<string, number>>((acc, r) => {
        acc[r.kind] = (acc[r.kind] ?? 0) + 1;
        return acc;
      }, {}),
    },
    null,
    2,
  ),
);
await pool.end();
