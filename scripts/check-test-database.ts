import pg from 'pg';

const url = process.env.TEST_DATABASE_URL;
if (!url) {
  throw new Error(
    'TEST_DATABASE_URL is required. Refusing to run integration tests against the application database.',
  );
}

const parsed = new URL(url);
const databaseName = decodeURIComponent(parsed.pathname.slice(1));
if (!/(test|integration)/i.test(databaseName)) {
  throw new Error(
    `Refusing database "${databaseName}". TEST_DATABASE_URL must name an isolated test/integration database.`,
  );
}

const client = new pg.Client({ connectionString: url, connectionTimeoutMillis: 3_000 });
try {
  await client.connect();
  const result = await client.query<{
    current_database: string;
    current_user: string;
    server_addr: string | null;
    server_port: number;
  }>(
    'SELECT current_database(), current_user, inet_server_addr()::text AS server_addr, inet_server_port() AS server_port',
  );
  console.log(JSON.stringify({ database: result.rows[0] }));
} catch (error) {
  throw new Error(
    `TEST_DATABASE_URL is unavailable: ${error instanceof Error ? error.message : 'unknown database error'}`,
  );
} finally {
  await client.end().catch(() => undefined);
}
