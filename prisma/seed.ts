import { pool } from '../src/db.js';

const workspaceA = '00000000-0000-0000-0000-000000000001';
const workspaceB = '00000000-0000-0000-0000-000000000002';
const leads = [
  ['00000000-0000-0000-0000-000000000011', workspaceA, 'Amit Demo', '+919000000001', 'hi-IN'],
  ['00000000-0000-0000-0000-000000000012', workspaceA, 'Maya Demo', '+919000000002', 'bn-IN'],
  ['00000000-0000-0000-0000-000000000013', workspaceA, 'Alex Demo', '+919000000003', 'en-IN'],
  ['00000000-0000-0000-0000-000000000014', workspaceA, 'Busy Demo', '+919000000004', 'en-IN'],
  ['00000000-0000-0000-0000-000000000015', workspaceA, 'Dnc Demo', '+919000000005', 'hi-IN'],
];
await pool.query(
  `INSERT INTO workspaces(id,name,concurrency_limit,balance_seconds) VALUES($1,'Workspace A',2,240),($2,'Workspace B',2,120)
  ON CONFLICT(id) DO UPDATE SET name=excluded.name,concurrency_limit=excluded.concurrency_limit`,
  [workspaceA, workspaceB],
);
for (const [id, ws, name, phone, lang] of leads)
  await pool.query(
    `INSERT INTO leads(id,workspace_id,name,phone_number,normalized_phone_number,preferred_language) VALUES($1,$2,$3,$4,$4,$5) ON CONFLICT(id) DO NOTHING`,
    [id, ws, name, phone, lang],
  );
await pool.query(
  `INSERT INTO dnc_entries(workspace_id,normalized_phone_number) VALUES($1,'+919000000005') ON CONFLICT DO NOTHING`,
  [workspaceA],
);
console.log(JSON.stringify({ workspaceA, workspaceB, seededLeads: leads.length }));
await pool.end();
