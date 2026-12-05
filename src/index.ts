/**
 * JobAutom Main Entry Point
 * Deployment-neutral bootstrap: validates config + profile, recovers stale leases,
 * starts Telegram polling loops, then worker daemon. Handles graceful shutdown.
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig, ensureDirectoriesExist } from './config/env.ts';
import { getDatabaseConnection } from './db/connection.ts';
import { runMigrations } from './db/migrations.ts';
import { QueueRepository } from './db/queueRepo.ts';
import { loadCandidateProfile } from './domain/candidate.ts';
import { WorkerDaemon } from './worker/workerDaemon.ts';
import { IngestionService } from './telegram/ingestionService.ts';
import { SolverService } from './telegram/solverService.ts';
import { TelegramPollingLoop } from './telegram/polling.ts';
import { startStatusServer, type StatusHttpServerHandle } from './web/statusServer.ts';

/**
 * Main JobAutom Orchestrator Entry Point
 */
export async function main(): Promise<void> {
  console.log(`[JobAutom] Initializing system in deployment-neutral mode...`);

  // ── 1. Load & validate configuration (fail closed on bad config) ──────────
  const config = loadConfig();
  ensureDirectoriesExist(config.paths);

  // ── 2. Load & validate candidate profile (fail closed on missing/invalid profile) ──
  let candidateProfile;
  try {
    candidateProfile = loadCandidateProfile(config.paths.configDir);
    console.log(
      `[JobAutom] Candidate profile loaded: ${candidateProfile.factual_identity.full_legal_name} (${candidateProfile.contact.primary_email})`
    );
  } catch (err: any) {
    console.error(`[JobAutom] FATAL: Cannot load candidate profile — ${err?.message ?? err}`);
    console.error(`[JobAutom] Ensure CANDIDATE_PROFILE_PATH or ${config.paths.configDir}/candidate_profile.json is configured and valid.`);
    process.exit(1);
  }

  // ── 3. Database: connect + migrate ───────────────────────────────────────
  const db = getDatabaseConnection(config.paths.databasePath);
  runMigrations(db);
  console.log(`[JobAutom] SQLite database initialized at: ${config.paths.databasePath}`);

  // ── 4. Crash recovery: reclaim stale leases from previous run ────────────
  const queueRepo = new QueueRepository(db);
  const reclaimed = queueRepo.reclaimStaleLeases();
  if (reclaimed.length > 0) {
    console.warn(`[JobAutom] BOOT RECOVERY: Reclaimed ${reclaimed.length} stale lease(s) from previous run:`);
    for (const job of reclaimed) {
      console.warn(`  • #JOB-${job.job_uuid.slice(0, 8)} (${job.company_name} — ${job.role_title}) was ${job.status}`);
    }
  }

  // ── 5. Instantiate services ───────────────────────────────────────────────
  const ingestionService = new IngestionService(db, config);
  const workerDaemon = new WorkerDaemon(db, config);
  const solverService = new SolverService(db, config, undefined, workerDaemon);
  solverService.setWorkerDaemon(workerDaemon);

  // ── 6. Start Telegram polling loops ──────────────────────────────────────
  const pollingLoop = new TelegramPollingLoop({
    db,
    config,
    ingestionService,
    solverService,
  });

  // Preflight: verify bot visibility (non-fatal warnings only)
  try {
    const visibility = await pollingLoop.verifyBotVisibility();
    if (!visibility.ok) {
      console.warn(`[JobAutom] WARNING: Bot preflight warning(s) — ${visibility.warnings.join('; ')}`);
    } else {
      const ingName = visibility.ingestion?.username ? `@${visibility.ingestion.username}` : 'ingestion';
      const solName = visibility.solver?.username ? `@${visibility.solver.username}` : 'solver';
      console.log(
        `[JobAutom] Telegram bot preflight passed (${ingName}, ${solName}; primaryChat=${config.telegram.primaryChatId}, solverChat=${config.telegram.solverChatId}).`
      );
    }
  } catch (err: any) {
    console.warn(`[JobAutom] WARNING: Bot preflight check failed (non-fatal): ${err?.message ?? err}`);
  }

  pollingLoop.start();
  console.log(`[JobAutom] Telegram polling loops started (ingestion + solver bots).`);

  // ── 7. Start worker daemon & optional local/Tailscale status UI ──────────
  workerDaemon.start(2000);
  console.log(`[JobAutom] Worker daemon running (Instance: ${config.queue.workerInstanceId}, Concurrency = 1).`);

  let statusServer: StatusHttpServerHandle | undefined;
  if (config.statusUi.enabled) {
    try {
      statusServer = await startStatusServer(db, config);
      if (statusServer.urls.length > 0) {
        console.log(`[JobAutom] Status UI listening on ${statusServer.urls.join(', ')}`);
      }
    } catch (err: any) {
      console.warn(`[JobAutom] WARNING: Status UI startup failed (non-fatal): ${err?.message ?? err}`);
    }
  }

  // ── 8. Graceful shutdown ──────────────────────────────────────────────────
  const shutdown = async (signal: string) => {
    console.log(`[JobAutom] Received ${signal}. Beginning graceful shutdown...`);
    try {
      await pollingLoop.stop();
      console.log(`[JobAutom] Polling loops stopped.`);
    } catch (err: any) {
      console.error(`[JobAutom] Error stopping polling loops: ${err?.message ?? err}`);
    }
    try {
      await workerDaemon.stop();
      console.log(`[JobAutom] Worker daemon stopped.`);
    } catch (err: any) {
      console.error(`[JobAutom] Error stopping worker daemon: ${err?.message ?? err}`);
    }
    if (statusServer) {
      try {
        await statusServer.stop();
        console.log(`[JobAutom] Status UI stopped.`);
      } catch (err: any) {
        console.error(`[JobAutom] Error stopping Status UI: ${err?.message ?? err}`);
      }
    }
    process.exit(0);
  };

  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));

  console.log(`[JobAutom] System running. Send SIGINT or SIGTERM to initiate graceful shutdown.`);
}

const thisFile = path.resolve(fileURLToPath(import.meta.url));
const invokedArgv = process.argv[1] ? path.resolve(process.argv[1]) : '';
const pm2ExecPath = process.env.pm_exec_path ? path.resolve(process.env.pm_exec_path) : '';

if (invokedArgv === thisFile || pm2ExecPath === thisFile) {
  main().catch((err) => {
    console.error('[JobAutom] Fatal error in main:', err);
    process.exit(1);
  });
}
