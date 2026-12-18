import { createApp } from './app.js';
import { config } from './config.js';
import { closeDb } from './db.js';
import { CallWorker } from './workers/worker.js';

const app = createApp();
const server = app.listen(config.PORT, () =>
  console.log(JSON.stringify({ event: 'server_started', port: config.PORT })),
);
const worker = new CallWorker();
if (config.WORKER_ENABLED) worker.start();

async function shutdown(signal: string): Promise<void> {
  console.log(JSON.stringify({ event: 'shutdown_started', signal }));
  await worker.stop();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await closeDb();
}
process.on('SIGINT', () => void shutdown('SIGINT').then(() => process.exit(0)));
process.on('SIGTERM', () => void shutdown('SIGTERM').then(() => process.exit(0)));
