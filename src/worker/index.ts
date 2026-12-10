import 'dotenv/config';
import { initDatabase } from '../server/db.ts';
import { startWorkerLoop } from '../server/queue.ts';

async function main() {
  await initDatabase();
  console.log('[WAQAS CLOUD Worker] Initialized database connection. Starting deployment worker...');
  await startWorkerLoop('standalone');
}

main().catch((err) => {
  console.error('[WAQAS CLOUD Worker] Fatal error:', err);
  process.exit(1);
});
