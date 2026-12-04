/**
 * Standalone Worker Process Entrypoint (`src/worker/main.ts`).
 *
 * Loads configuration, validates the candidate profile (fail closed), ensures
 * runtime directories exist, opens SQLite and runs migrations, performs boot
 * recovery, and runs the WorkerDaemon loop until SIGTERM/SIGINT.
 */

import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ensureDirectoriesExist, loadConfig } from '../config/env.ts';
import { closeDatabaseConnection, getDatabaseConnection } from '../db/connection.ts';
import { runMigrations } from '../db/migrations.ts';
import { loadCandidateProfile } from '../domain/candidate.ts';
import { WorkerDaemon } from './workerDaemon.ts';

export async function startWorkerEntrypoint(pollIntervalMs: number = 2000): Promise<WorkerDaemon> {
  const config = loadConfig();
  ensureDirectoriesExist(config.paths);

  const candidateProfile = loadCandidateProfile(config.paths.configDir);
  const db = getDatabaseConnection(config.paths.databasePath);
  runMigrations(db);

  const daemon = new WorkerDaemon(db, config, undefined, undefined, {
    candidateProfile,
  });

  await daemon.recoverOnBoot();
  daemon.start(pollIntervalMs);

  let shuttingDown = false;
  const shutdown = async (signal: string): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`[worker/main] Received ${signal}; shutting down gracefully...`);
    try {
      await daemon.stop();
    } finally {
      closeDatabaseConnection(config.paths.databasePath);
    }
    process.exit(0);
  };

  process.once('SIGTERM', () => {
    void shutdown('SIGTERM');
  });
  process.once('SIGINT', () => {
    void shutdown('SIGINT');
  });

  return daemon;
}

const thisFile = path.resolve(fileURLToPath(import.meta.url));
const invokedArgv = process.argv[1] ? path.resolve(process.argv[1]) : '';
const pm2ExecPath = process.env.pm_exec_path ? path.resolve(process.env.pm_exec_path) : '';
const isMainModule = invokedArgv === thisFile || pm2ExecPath === thisFile;

if (isMainModule) {
  startWorkerEntrypoint().catch((err) => {
    console.error('[worker/main] Fatal startup error:', err);
    process.exit(1);
  });
}
