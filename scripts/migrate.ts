import { readdir, readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pool } from '../src/db.js';

const migrationDir = resolve(process.cwd(), 'prisma', 'migrations');
const filenames = (await readdir(migrationDir))
  .filter((filename) => filename.endsWith('.sql'))
  .sort();
await pool.query(`
  CREATE TABLE IF NOT EXISTS schema_migrations (
    filename TEXT PRIMARY KEY,
    applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
  )
`);
for (const filename of filenames) {
  const applied = await pool.query(`SELECT 1 FROM schema_migrations WHERE filename=$1`, [filename]);
  if (applied.rowCount) continue;
  const sql = await readFile(resolve(migrationDir, filename), 'utf8');
  await pool.query('BEGIN');
  try {
    await pool.query(sql);
    await pool.query(`INSERT INTO schema_migrations(filename) VALUES($1)`, [filename]);
    await pool.query('COMMIT');
    console.log(`Applied ${filename}`);
  } catch (error) {
    await pool.query('ROLLBACK');
    throw error;
  }
}
await pool.end();
