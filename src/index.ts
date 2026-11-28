import { loadConfig, ensureDirectoriesExist } from './config/env.ts';
import { getDatabaseConnection } from './db/connection.ts';
import { runMigrations } from './db/migrations.ts';
import { WorkerDaemon } from './worker/workerDaemon.ts';
import { IngestionService } from './telegram/ingestionService.ts';
import { SolverService } from './telegram/solverService.ts';

/**
 * Main JobAutom Orchestrator Entry Point
 */
export async function main(): Promise<void> {
  console.log(`[JobAutom] Initializing system in deployment-neutral mode...`);
  const config = loadConfig();
  ensureDirectoriesExist(config.paths);

  const db = getDatabaseConnection(config.paths.databasePath);
  runMigrations(db);
  console.log(`[JobAutom] SQLite database initialized at: ${config.paths.databasePath}`);

  const worker = new WorkerDaemon(db, config);
  const ingestion = new IngestionService(db, config);
  const solver = new SolverService(db, config, undefined, worker);
  solver.setWorkerDaemon(worker);

  // Start worker loop
  worker.start(2000);
  console.log(`[JobAutom] Worker daemon running (Instance: ${config.queue.workerInstanceId}, Concurrency = 1).`);

  // Handle graceful termination
  const shutdown = async (signal: string) => {
    console.log(`[JobAutom] Received ${signal}. Shutting down worker...`);
    await worker.stop();
    process.exit(0);
  };

  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

if (process.argv[1] && process.argv[1].endsWith('src/index.ts')) {
  main().catch((err) => {
    console.error('[JobAutom] Fatal error in main:', err);
    process.exit(1);
  });
}
