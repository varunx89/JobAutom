import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawn, type ChildProcess } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';

import {
  createIsolatedE2EEnvironment,
  importOptionalModule,
  REPO_ROOT,
  type IsolatedE2EEnvironment,
} from '../../fixtures/e2eHarness.ts';
import {
  buildTelegramMessage,
  JD_CORPUS,
  TEST_IDS,
} from '../../fixtures/jobAndProfileFixtures.ts';
import { startMockTelegramServer, type MockTelegramServer } from '../../fixtures/mockTelegramServer.ts';
import {
  getAgyFixtureBinPath,
  VALID_MINIMAL_PNG_BUFFER,
  writeAgyScenarioConfig,
} from '../../fixtures/agySubprocessFixture.ts';

import { loadConfig } from '../../../src/config/env.ts';
import type { AppConfig } from '../../../src/config/types.ts';
import type { CanonicalJobPosting } from '../../../src/config/schemas.ts';
import { CanonicalState } from '../../../src/domain/states.ts';
import { closeDatabaseConnection, getDatabaseConnection } from '../../../src/db/connection.ts';
import { runMigrations } from '../../../src/db/migrations.ts';
import { ConflictError, QueueRepository, StaleLeaseError } from '../../../src/db/queueRepo.ts';
import { getAuditEventsForJob } from '../../../src/db/auditRepo.ts';
import { cacheMessage, getCachedMessage, pruneAgedMessages } from '../../../src/db/messageCacheRepo.ts';
import { TelegramBotClient, type TelegramClientTransport } from '../../../src/telegram/client.ts';
import type { InlineKeyboardMarkup, TelegramMessage } from '../../../src/telegram/types.ts';
import { IngestionService } from '../../../src/telegram/ingestionService.ts';
import { SolverService } from '../../../src/telegram/solverService.ts';
import { WorkerDaemon } from '../../../src/worker/workerDaemon.ts';
import { WorkspaceManager } from '../../../src/worker/workspaceManager.ts';
import { SubprocessAgyAdapter } from '../../../src/adapters/cli/agyAdapter.ts';
import { terminateProcessTree } from '../../../src/adapters/cli/processTree.ts';
import { ZipPackager } from '../../../src/archiver/zipPackager.ts';
import { rebuildCatalog } from '../../../src/archiver/catalogRebuild.ts';

/**
 * Tier 4: Real-World Multi-Process Workloads, Concurrency Races, Saturation & Long-Horizon Escalations.
 *
 * Covers:
 * - Scenario 1 (AS-14, AS-16): 4-process worker race with Concurrency=1, WAL, zero SQLITE_BUSY crashes, strict FIFO
 * - Scenario 2 (TC-07, AS-21, AS-29, DELAYED_STALE_WRITE): Stale lease reclamation, lease_epoch fencing, process-tree cleanup
 * - Scenario 3 (TC-22, AS-19, AS-40): pause & /cancel vs dequeueNext races; conflicting Solver admins (/done vs /rejected)
 * - Scenario 4 (TC-05, R1-22, AS-18): Queue saturation (MAX_PENDING_QUEUE_SIZE=50), same-ms FIFO burst & non-stranded retry backoff
 * - Scenario 5 (TC-21, AS-43, AS-45, AS-59, R1-40, CONF-04): >600s human wait survival, 2h/6h/12h/24h escalations, late approval rejection, SUBMISSION_UNCERTAIN non-abort, AWAITING_INPUT reboot recovery
 * - Scenario 6 (AS-55, AS-01 burst): Duplicate Telegram update_id burst + pruneAgedMessages; concurrent catalog rebuild during archiving
 */

function installLoopbackOnlyFetchGuard(t: TestContext): void {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const rawUrl = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const parsed = new URL(rawUrl);
    if (parsed.hostname !== '127.0.0.1' && parsed.hostname !== 'localhost') {
      throw new Error(
        `Safety guard blocked non-loopback network call to ${parsed.origin} (must use mock server / apiBaseUrl)`
      );
    }
    return originalFetch(input, init);
  };
  t.after(() => {
    globalThis.fetch = originalFetch;
  });
}

function createMockTelegramHttpTransport(baseUrl: string, botToken: string): TelegramClientTransport {
  const apiBase = `${baseUrl}/bot${botToken}`;
  return {
    async sendMessage(
      chatId: number,
      text: string,
      replyToMessageId?: number,
      replyMarkup?: InlineKeyboardMarkup
    ): Promise<TelegramMessage> {
      const body: Record<string, unknown> = { chat_id: chatId, text, parse_mode: 'HTML' };
      if (replyToMessageId !== undefined) body.reply_to_message_id = replyToMessageId;
      if (replyMarkup !== undefined) body.reply_markup = replyMarkup;
      const res = await fetch(`${apiBase}/sendMessage`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      const json = (await res.json()) as { ok: boolean; result?: TelegramMessage; description?: string };
      if (!json.ok || !json.result) {
        throw new Error(`Telegram sendMessage failed: ${json.description ?? res.status}`);
      }
      return json.result;
    },
    async editMessageText(
      chatId: number,
      messageId: number,
      text: string,
      replyMarkup?: InlineKeyboardMarkup
    ): Promise<boolean> {
      const body: Record<string, unknown> = {
        chat_id: chatId,
        message_id: messageId,
        text,
        parse_mode: 'HTML',
      };
      if (replyMarkup !== undefined) body.reply_markup = replyMarkup;
      const res = await fetch(`${apiBase}/editMessageText`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      const json = (await res.json()) as { ok: boolean };
      return Boolean(json.ok);
    },
    async sendPhoto(
      chatId: number,
      photoBuffer: Buffer,
      caption: string,
      replyToMessageId?: number,
      replyMarkup?: InlineKeyboardMarkup
    ): Promise<TelegramMessage> {
      const form = new FormData();
      form.append('chat_id', String(chatId));
      form.append('caption', caption);
      form.append('parse_mode', 'HTML');
      if (replyToMessageId !== undefined) form.append('reply_to_message_id', String(replyToMessageId));
      if (replyMarkup !== undefined) form.append('reply_markup', JSON.stringify(replyMarkup));
      form.append('photo', new Blob([new Uint8Array(photoBuffer)], { type: 'image/png' }), 'verification.png');
      const res = await fetch(`${apiBase}/sendPhoto`, { method: 'POST', body: form });
      const json = (await res.json()) as { ok: boolean; result?: TelegramMessage; description?: string };
      if (!json.ok || !json.result) {
        throw new Error(`Telegram sendPhoto failed: ${json.description ?? res.status}`);
      }
      return json.result;
    },
    async downloadFile(fileId: string): Promise<Buffer> {
      const getRes = await fetch(`${apiBase}/getFile?file_id=${encodeURIComponent(fileId)}`);
      const getJson = (await getRes.json()) as { ok: boolean; result?: { file_path?: string }; description?: string };
      if (!getJson.ok || !getJson.result?.file_path) {
        throw new Error(`Telegram getFile failed: ${getJson.description ?? getRes.status}`);
      }
      const dlRes = await fetch(`${baseUrl}/file/bot${botToken}/${getJson.result.file_path}`);
      if (!dlRes.ok) {
        throw new Error(`Telegram file download failed: ${dlRes.status}`);
      }
      return Buffer.from(await dlRes.arrayBuffer());
    },
  };
}

function buildTestAppConfig(
  env: IsolatedE2EEnvironment,
  tg: MockTelegramServer,
  overrides: Partial<AppConfig> = {}
): AppConfig {
  const base = loadConfig({
    paths: {
      jobautomRoot: env.rootDir,
      dataDir: env.dataDir,
      workspaceRoot: env.workspaceRoot,
      archiveDir: env.archiveDir,
      resumesDir: env.resumesDir,
      configDir: env.configDir,
      databasePath: env.databasePath,
    },
    telegram: {
      apiBaseUrl: tg.baseUrl,
      ingestionBotToken: tg.ingestionToken,
      solverBotToken: tg.solverToken,
      primaryChatId: TEST_IDS.PRIMARY_CHAT_ID,
      solverChatId: TEST_IDS.SOLVER_CHAT_ID,
      adminUserIds: [TEST_IDS.ADMIN_USER_1, TEST_IDS.ADMIN_USER_2],
      masterAdminUserIds: [TEST_IDS.MASTER_ADMIN_USER],
    } as AppConfig['telegram'],
    agy: {
      executablePath: getAgyFixtureBinPath(),
      launchAdapter: 'subprocess',
      defaultModel: 'inherit',
      sessionTimeoutSec: 30,
      submitTimeoutSec: 30,
      strictSubmissionBoundary: true,
      extraFlags: [],
    } as AppConfig['agy'],
    skills: {
      agenticleafEndpoint: '',
      browserCdpEndpoint: '',
      compilerBinPath: 'tectonic',
      maxRepairCycles: 2,
      gformsInjectionDefenseLevel: 'strict',
    },
    telemetry: {
      provider: 'disabled',
      minFreeRamMb: 64,
      maxWorkerRssMb: 1024,
      maxSocTempCelsius: 75,
      sensorsSupported: false,
    },
    queue: {
      workerInstanceId: 'worker-tier4-1',
      leaseDurationSec: 60,
      heartbeatIntervalSec: 15,
      maxRetries: 2,
      maxPendingQueueSize: 50,
      staleLeaseThresholdSec: 60,
    },
  });

  return {
    ...base,
    ...overrides,
    paths: { ...base.paths, ...overrides.paths },
    telegram: { ...base.telegram, ...overrides.telegram },
    agy: { ...base.agy, ...overrides.agy },
    skills: { ...base.skills, ...overrides.skills },
    telemetry: { ...base.telemetry, ...overrides.telemetry },
    queue: { ...base.queue, ...overrides.queue },
  };
}

async function waitForCondition(
  predicate: () => boolean | Promise<boolean>,
  timeoutMs: number = 4000,
  intervalMs: number = 25
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return true;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  return Boolean(await predicate());
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function killChildSafely(child: ChildProcess, detached: boolean = false): void {
  if (child.exitCode !== null || child.signalCode !== null || !child.pid) {
    return;
  }
  if (detached && process.platform !== 'win32') {
    try {
      process.kill(-child.pid, 'SIGKILL');
    } catch {
      // ignore
    }
  }
  try {
    child.kill('SIGKILL');
  } catch {
    // ignore
  }
}

function runSpawnedScript(
  t: TestContext,
  scriptPath: string,
  args: string[],
  extraEnv: Record<string, string> = {},
  detached: boolean = false
): { child: ChildProcess; done: Promise<{ code: number | null; signal: NodeJS.Signals | null; stdout: string; stderr: string }> } {
  const child = spawn(process.execPath, ['--experimental-strip-types', scriptPath, ...args], {
    cwd: REPO_ROOT,
    env: { ...process.env, ...extraEnv },
    stdio: ['ignore', 'pipe', 'pipe'],
    detached: detached && process.platform !== 'win32',
  });

  t.after(() => {
    killChildSafely(child, detached);
  });

  const stdoutChunks: Buffer[] = [];
  const stderrChunks: Buffer[] = [];
  child.stdout?.on('data', (d: Buffer) => stdoutChunks.push(d));
  child.stderr?.on('data', (d: Buffer) => stderrChunks.push(d));

  const done = new Promise<{ code: number | null; signal: NodeJS.Signals | null; stdout: string; stderr: string }>(
    (resolve, reject) => {
      child.on('error', reject);
      child.on('close', (code, signal) => {
        resolve({
          code,
          signal,
          stdout: Buffer.concat(stdoutChunks).toString('utf8'),
          stderr: Buffer.concat(stderrChunks).toString('utf8'),
        });
      });
    }
  );

  return { child, done };
}

function makeSampleCanonicalPayload(
  jobUuid: string,
  company = 'Deccan Robotics',
  role = 'Software Engineer Intern'
): CanonicalJobPosting {
  return {
    job_uuid: jobUuid,
    company_name: company,
    role_title: role,
    channel_type: 'GOOGLE_FORM',
    application_target: {
      web_url: `https://docs.google.com/forms/d/e/${jobUuid.slice(0, 12)}/viewform`,
    },
    location: { city: 'Bengaluru', workplace_type: 'HYBRID' },
    provenance: {
      telegram_chat_id: TEST_IDS.PRIMARY_CHAT_ID,
      telegram_message_id: 500,
      captured_at: new Date().toISOString(),
    },
  };
}

function parseZipEntryNames(zipBuffer: Buffer): string[] {
  let eocdOffset = -1;
  const minOffset = Math.max(0, zipBuffer.length - 65557);
  for (let i = zipBuffer.length - 22; i >= minOffset; i--) {
    if (zipBuffer.readUInt32LE(i) === 0x06054b50) {
      const commentLen = zipBuffer.readUInt16LE(i + 20);
      if (i + 22 + commentLen === zipBuffer.length) {
        eocdOffset = i;
        break;
      }
      if (eocdOffset === -1) {
        eocdOffset = i;
      }
    }
  }
  assert.ok(eocdOffset !== -1, 'Archive must contain a valid ZIP EOCD record (0x06054b50)');

  const totalEntries = zipBuffer.readUInt16LE(eocdOffset + 10);
  const centralOffset = zipBuffer.readUInt32LE(eocdOffset + 16);
  const names: string[] = [];

  let cursor = centralOffset;
  for (let idx = 0; idx < totalEntries; idx++) {
    assert.ok(cursor + 46 <= zipBuffer.length, `Truncated ZIP central directory header at entry ${idx}`);
    assert.equal(
      zipBuffer.readUInt32LE(cursor),
      0x02014b50,
      `Invalid central directory signature (expected 0x02014b50) at entry ${idx}`
    );
    const nameLen = zipBuffer.readUInt16LE(cursor + 28);
    const extraLen = zipBuffer.readUInt16LE(cursor + 30);
    const commentLen = zipBuffer.readUInt16LE(cursor + 32);
    assert.ok(cursor + 46 + nameLen <= zipBuffer.length, `Truncated ZIP central directory filename at entry ${idx}`);
    names.push(zipBuffer.subarray(cursor + 46, cursor + 46 + nameLen).toString('utf8'));
    cursor += 46 + nameLen + extraLen + commentLen;
  }

  return names;
}

// ============================================================================
// Scenario 1 — Multi-Process Worker Race (AS-14, AS-16)
// ============================================================================

test('[Tier 4][Scenario 1] AS-14, AS-16: 4 concurrent Node worker processes on shared WAL DB enforce Concurrency=1, zero SQLITE_BUSY crashes, and strict FIFO ordering across 10 jobs', async (t) => {
  const env = createIsolatedE2EEnvironment({ prefix: 't4-s1-race-' });
  t.after(async () => {
    closeDatabaseConnection(env.databasePath);
    await env.cleanup();
  });

  const db = env.openDatabase();
  runMigrations(db);

  // Verify partial unique index idx_queue_single_active exists and enforces DB-level Concurrency=1
  const idxRow = db
    .prepare("SELECT name FROM sqlite_master WHERE type='index' AND name='idx_queue_single_active'")
    .get() as { name: string } | undefined;
  assert.ok(idxRow, 'AS-14: idx_queue_single_active partial unique index must exist');

  const repo = new QueueRepository(db);
  const baseMs = 1_732_800_000_000;
  const expectedOrder: string[] = [];

  for (let i = 0; i < 10; i++) {
    const jobUuid = crypto.randomUUID();
    expectedOrder.push(jobUuid);
    const res = repo.enqueue({
      jobUuid,
      telegramChatId: TEST_IDS.PRIMARY_CHAT_ID,
      telegramMessageId: 100 + i,
      telegramUserId: TEST_IDS.ADMIN_USER_1,
      dedupHash: `s1-dedup-${i}`,
      companyName: `RaceCorp_${i}`,
      roleTitle: `Engineer_${i}`,
      channelType: 'GOOGLE_FORM',
      canonicalPayloadJson: JSON.stringify(makeSampleCanonicalPayload(jobUuid, `RaceCorp_${i}`, `Engineer_${i}`)),
      createdAtMs: baseMs + i,
    });
    assert.equal(res.ok, true);
  }

  // Also test raw SQL violation guard on idx_queue_single_active before starting race
  const rawCheckA = crypto.randomUUID();
  const rawCheckB = crypto.randomUUID();
  // Create a secondary scratch db in env.rootDir just to validate raw index rejection cleanly
  const indexCheckDbPath = path.join(env.dataDir, 'idx_check.db');
  const idxDb = getDatabaseConnection(indexCheckDbPath);
  t.after(() => closeDatabaseConnection(indexCheckDbPath));
  runMigrations(idxDb);
  const idxRepo = new QueueRepository(idxDb);
  idxRepo.enqueue({
    jobUuid: rawCheckA,
    telegramChatId: TEST_IDS.PRIMARY_CHAT_ID,
    telegramMessageId: 1,
    telegramUserId: TEST_IDS.ADMIN_USER_1,
    dedupHash: 'idx-a',
    companyName: 'IdxA',
    roleTitle: 'Dev',
    channelType: 'GOOGLE_FORM',
    canonicalPayloadJson: '{}',
  });
  idxRepo.enqueue({
    jobUuid: rawCheckB,
    telegramChatId: TEST_IDS.PRIMARY_CHAT_ID,
    telegramMessageId: 2,
    telegramUserId: TEST_IDS.ADMIN_USER_1,
    dedupHash: 'idx-b',
    companyName: 'IdxB',
    roleTitle: 'Dev',
    channelType: 'GOOGLE_FORM',
    canonicalPayloadJson: '{}',
  });
  idxRepo.dequeueNext('w-idx', 60);
  assert.throws(
    () => idxDb.prepare("UPDATE queue_jobs SET status = 'RUNNING' WHERE job_uuid = ?").run(rawCheckB),
    /UNIQUE constraint failed/,
    'AS-14: idx_queue_single_active must reject a second concurrent active job at SQLite engine level'
  );

  // Close main handle before launching 4 child worker processes against env.databasePath
  closeDatabaseConnection(env.databasePath);

  const workerScriptPath = path.join(env.rootDir, 's1_race_worker.mts');
  const barrierFile = path.join(env.rootDir, 'start.barrier');
  const readyDir = path.join(env.rootDir, 'ready');
  fs.mkdirSync(readyDir, { recursive: true });

  const workerScript = `
import fs from 'node:fs';
import path from 'node:path';
import { getDatabaseConnection, closeDatabaseConnection } from ${JSON.stringify(path.join(REPO_ROOT, 'src/db/connection.ts'))};
import { QueueRepository } from ${JSON.stringify(path.join(REPO_ROOT, 'src/db/queueRepo.ts'))};
import { CanonicalState, QUEUE_LOCKING_STATES } from ${JSON.stringify(path.join(REPO_ROOT, 'src/domain/states.ts'))};

const dbPath = process.argv[2];
const workerId = process.argv[3];
const barrierFile = process.argv[4];
const readyFile = process.argv[5];

const db = getDatabaseConnection(dbPath);
const repo = new QueueRepository(db);
const lockingList = Array.from(QUEUE_LOCKING_STATES);
const placeholders = lockingList.map(() => '?').join(', ');

fs.writeFileSync(readyFile, '1', 'utf8');
while (!fs.existsSync(barrierFile)) {
  await new Promise((r) => setTimeout(r, 5));
}

const claimed = [];
let maxObservedActive = 0;
let idleLoops = 0;

while (idleLoops < 40) {
  const activeRow = db.prepare(\`SELECT COUNT(*) as cnt FROM queue_jobs WHERE status IN (\${placeholders})\`).get(...lockingList);
  if (Number(activeRow.cnt) > maxObservedActive) {
    maxObservedActive = Number(activeRow.cnt);
  }

  const job = repo.dequeueNext(workerId, 60, process.pid);
  if (!job) {
    const remaining = db.prepare("SELECT COUNT(*) as cnt FROM queue_jobs WHERE status = 'QUEUED'").get();
    if (Number(remaining.cnt) === 0) {
      idleLoops++;
    }
    await new Promise((r) => setTimeout(r, 10));
    continue;
  }
  idleLoops = 0;

  // Double-check Concurrency=1 right after claiming
  const afterClaimRow = db.prepare(\`SELECT COUNT(*) as cnt FROM queue_jobs WHERE status IN (\${placeholders})\`).get(...lockingList);
  if (Number(afterClaimRow.cnt) > maxObservedActive) {
    maxObservedActive = Number(afterClaimRow.cnt);
  }

  repo.transition({
    jobUuid: job.job_uuid,
    fromStatus: CanonicalState.PREPARING,
    toStatus: CanonicalState.RUNNING,
    actor: 'WORKER',
    expectedWorkerId: workerId,
    expectedLeaseEpoch: job.lease_epoch,
  });

  await new Promise((r) => setTimeout(r, 15));

  repo.setCheckpoint({
    jobUuid: job.job_uuid,
    checkpointId: 'cp-' + job.queue_id,
    expectedWorkerId: workerId,
    expectedLeaseEpoch: job.lease_epoch,
  });
  repo.authorizeAndStartSubmission({
    jobUuid: job.job_uuid,
    checkpointId: 'cp-' + job.queue_id,
    approvedBy: ${TEST_IDS.ADMIN_USER_1},
    expectedLeaseEpoch: job.lease_epoch,
  });
  repo.confirmSubmissionResult({
    jobUuid: job.job_uuid,
    expectedWorkerId: workerId,
    expectedLeaseEpoch: job.lease_epoch,
  });
  repo.transition({
    jobUuid: job.job_uuid,
    fromStatus: CanonicalState.COMPLETING,
    toStatus: CanonicalState.DONE,
    actor: 'WORKER',
    expectedWorkerId: workerId,
    expectedLeaseEpoch: job.lease_epoch,
  });

  claimed.push({
    jobUuid: job.job_uuid,
    queueId: job.queue_id,
    createdAtMs: job.created_at_ms,
    leaseEpoch: job.lease_epoch,
    workerId,
  });
}

closeDatabaseConnection(dbPath);
process.stdout.write(JSON.stringify({ workerId, claimed, maxObservedActive }) + '\\n');
`;
  fs.writeFileSync(workerScriptPath, workerScript, 'utf8');

  const procs = [0, 1, 2, 3].map((idx) =>
    runSpawnedScript(t, workerScriptPath, [
      env.databasePath,
      `race-worker-${idx}`,
      barrierFile,
      path.join(readyDir, `w${idx}.ready`),
    ])
  );

  const allReady = await waitForCondition(
    () => [0, 1, 2, 3].every((idx) => fs.existsSync(path.join(readyDir, `w${idx}.ready`))),
    5000
  );
  assert.equal(allReady, true, 'All 4 worker processes must reach barrier');
  fs.writeFileSync(barrierFile, 'GO', 'utf8');

  const results = await Promise.all(procs.map((p) => p.done));

  const allClaimed: Array<{ jobUuid: string; queueId: number; createdAtMs: number; leaseEpoch: number; workerId: string }> = [];
  for (const r of results) {
    assert.equal(r.code, 0, `Worker exited non-zero (${r.code}): stderr=${r.stderr}`);
    assert.ok(!r.stderr.includes('SQLITE_BUSY'), `AS-16: Zero SQLITE_BUSY crashes allowed: ${r.stderr}`);
    const parsed = JSON.parse(r.stdout.trim()) as {
      workerId: string;
      claimed: typeof allClaimed;
      maxObservedActive: number;
    };
    assert.ok(parsed.maxObservedActive <= 1, `AS-14: Worker ${parsed.workerId} observed ${parsed.maxObservedActive} concurrent active jobs`);
    allClaimed.push(...parsed.claimed);
  }

  assert.equal(allClaimed.length, 10, 'All 10 jobs must be claimed and completed across the 4 workers');
  const uniqueUuids = new Set(allClaimed.map((c) => c.jobUuid));
  assert.equal(uniqueUuids.size, 10, 'Every job must be claimed exactly once');

  // Verify strict FIFO execution order in audit_events (dequeued PREPARING events ordered by event_id ASC)
  const verifyDb = env.openDatabase();
  const dequeueRows = verifyDb
    .prepare(
      `SELECT job_uuid FROM audit_events WHERE to_state = 'PREPARING' ORDER BY event_id ASC`
    )
    .all() as Array<{ job_uuid: string }>;
  assert.deepEqual(
    dequeueRows.map((r) => r.job_uuid),
    expectedOrder,
    'Strict FIFO ordering (created_at_ms ASC, queue_id ASC) must be preserved across 4-worker race'
  );
  const doneCount = (verifyDb.prepare("SELECT COUNT(*) as c FROM queue_jobs WHERE status = 'DONE'").get() as { c: number }).c;
  assert.equal(doneCount, 10);
});

// ============================================================================
// Scenario 2 — Stale Lease Zombie Reclamation, lease_epoch Fencing & Process-Tree Cleanup
// (TC-07, AS-21, AS-29, DELAYED_STALE_WRITE)
// ============================================================================

test('[Tier 4][Scenario 2A] TC-07, AS-21, AS-29, DELAYED_STALE_WRITE: Stale lease reclamation kills HANG_IGNORING_SIGTERM child+grandchild tree, bumps lease_epoch, and fences stale worker writes with StaleLeaseError', async (t) => {
  const env = createIsolatedE2EEnvironment({ prefix: 't4-s2-reclaim-' });
  t.after(async () => {
    closeDatabaseConnection(env.databasePath);
    await env.cleanup();
  });

  const db = env.openDatabase();
  runMigrations(db);
  const repo = new QueueRepository(db);

  // 1. Worker 1 claims job and spawns HANG_IGNORING_SIGTERM (which spawns a grandchild)
  const jobUuid = crypto.randomUUID();
  const wsDir = path.join(env.workspaceRoot, jobUuid);
  writeAgyScenarioConfig(wsDir, { scenario: 'HANG_IGNORING_SIGTERM' });

  repo.enqueue({
    jobUuid,
    telegramChatId: TEST_IDS.PRIMARY_CHAT_ID,
    telegramMessageId: 201,
    telegramUserId: TEST_IDS.ADMIN_USER_1,
    dedupHash: 's2-zombie-hash',
    companyName: 'ZombieTech',
    roleTitle: 'Systems Eng',
    channelType: 'GOOGLE_FORM',
    canonicalPayloadJson: JSON.stringify(makeSampleCanonicalPayload(jobUuid, 'ZombieTech', 'Systems Eng')),
    maxRetries: 2,
  });

  const adapter = new SubprocessAgyAdapter();
  const hangInstance = await adapter.spawnSession({
    executablePath: getAgyFixtureBinPath(),
    workspaceDir: wsDir,
    modelTier: 'inherit',
    sessionTimeoutSec: 30,
  });
  const parentPid = hangInstance.pid!;
  t.after(async () => {
    await terminateProcessTree(parentPid, 'SIGKILL');
  });

  const grandchildPidFile = path.join(wsDir, 'logs', 'grandchild.pid');
  const grandchildReady = await waitForCondition(
    () => fs.existsSync(grandchildPidFile) && Number(fs.readFileSync(grandchildPidFile, 'utf8').trim()) > 0,
    3000
  );
  assert.equal(grandchildReady, true, 'HANG_IGNORING_SIGTERM must spawn grandchild and record PID');
  const grandchildPid = Number(fs.readFileSync(grandchildPidFile, 'utf8').trim());
  t.after(() => {
    try {
      process.kill(grandchildPid, 'SIGKILL');
    } catch {
      // already dead
    }
  });
  assert.equal(isPidAlive(parentPid), true);
  assert.equal(isPidAlive(grandchildPid), true);

  const worker1Lease = repo.dequeueNext('worker-zombie-1', 60, parentPid)!;
  assert.equal(worker1Lease.lease_epoch, 1);
  repo.transition({
    jobUuid,
    fromStatus: CanonicalState.PREPARING,
    toStatus: CanonicalState.RUNNING,
    actor: 'WORKER',
    expectedWorkerId: 'worker-zombie-1',
    expectedLeaseEpoch: 1,
    patch: { workspaceDir: wsDir },
  });

  // Backdate Worker 1's lease expiry so it is expired
  db.prepare("UPDATE queue_jobs SET lease_expires_at = datetime('now', '-30 seconds') WHERE job_uuid = ?").run(jobUuid);

  // 2. Worker 2 boots & reclaims stale lease + kills returned orphan PID tree
  const boot = repo.reclaimStaleAndRecoverOnBoot('worker-reclaimer-2', 0, isPidAlive);
  assert.equal(boot.reclaimedJobs.length, 1);
  assert.ok(boot.orphanPids.includes(parentPid), 'Boot recovery must report orphan worker_pid');

  for (const pid of boot.orphanPids) {
    await terminateProcessTree(pid, 'SIGTERM');
  }

  const treeDead = await waitForCondition(() => !isPidAlive(parentPid) && !isPidAlive(grandchildPid), 3000);
  assert.equal(treeDead, true, 'AS-29: Both parent (ignoring SIGTERM) and grandchild must be terminated');

  const afterReclaim = repo.getByUuid(jobUuid)!;
  assert.equal(afterReclaim.status, CanonicalState.QUEUED, 'TC-07: Reclaimed job must immediately re-queue (not stranded)');
  assert.equal(afterReclaim.retry_count, 1);

  // Clear backoff so Worker 2 can claim immediately -> epoch increments to 2
  db.prepare('UPDATE queue_jobs SET next_attempt_at = NULL WHERE job_uuid = ?').run(jobUuid);
  const worker2Lease = repo.dequeueNext('worker-reclaimer-2', 60, process.pid)!;
  assert.ok(worker2Lease);
  assert.equal(worker2Lease.lease_epoch, 2, 'AS-21: lease_epoch must increment on new claim');
  assert.equal(worker2Lease.leased_by_worker, 'worker-reclaimer-2');

  // 3. AS-21 + DELAYED_STALE_WRITE fencing: Worker 1 late heartbeat/transition with epoch=1 must be fenced
  const staleHb = repo.heartbeat(jobUuid, 'worker-zombie-1', 60, 1);
  assert.equal(staleHb, false, 'AS-21: Stale worker heartbeat must be rejected');

  assert.throws(
    () =>
      repo.transition({
        jobUuid,
        fromStatus: CanonicalState.PREPARING,
        toStatus: CanonicalState.RUNNING,
        actor: 'WORKER',
        expectedWorkerId: 'worker-zombie-1',
        expectedLeaseEpoch: 1,
      }),
    StaleLeaseError,
    'AS-21: Late Worker 1 transition with stale workerId/epoch=1 must throw StaleLeaseError'
  );

  // Spawn DELAYED_STALE_WRITE fixture and verify terminating its tree prevents delayed stale_write.txt creation
  const delayedWs = path.join(env.workspaceRoot, `${jobUuid}-delayed`);
  writeAgyScenarioConfig(delayedWs, { scenario: 'DELAYED_STALE_WRITE', delayMs: 400 });
  const delayedInstance = await adapter.spawnSession({
    executablePath: getAgyFixtureBinPath(),
    workspaceDir: delayedWs,
    modelTier: 'inherit',
    sessionTimeoutSec: 30,
  });
  const delayedPid = delayedInstance.pid!;
  t.after(() => terminateProcessTree(delayedPid, 'SIGKILL'));
  await terminateProcessTree(delayedPid, 'SIGTERM');
  await new Promise((r) => setTimeout(r, 450));
  assert.equal(
    fs.existsSync(path.join(delayedWs, 'artifacts', 'stale_write.txt')),
    false,
    'DELAYED_STALE_WRITE subprocess terminated on reclaim must not survive to write stale artifacts'
  );

  // Worker 2 with epoch=2 proceeds cleanly
  const running2 = repo.transition({
    jobUuid,
    fromStatus: CanonicalState.PREPARING,
    toStatus: CanonicalState.RUNNING,
    actor: 'WORKER',
    expectedWorkerId: 'worker-reclaimer-2',
    expectedLeaseEpoch: 2,
  });
  assert.equal(running2.status, CanonicalState.RUNNING);
});

test('[Tier 4][Scenario 2B] TC-07, AS-21, AS-29: WorkerDaemon reclaims expired zombie lease, kills orphan process tree, and alerts Solver', async (t) => {
  installLoopbackOnlyFetchGuard(t);
  const env = createIsolatedE2EEnvironment({ prefix: 't4-s2-daemon-' });
  const tg = await startMockTelegramServer();
  t.after(async () => {
    await tg.close();
    closeDatabaseConnection(env.databasePath);
    await env.cleanup();
  });

  const db = env.openDatabase();
  runMigrations(db);
  const cfg = buildTestAppConfig(env, tg);
  const repo = new QueueRepository(db);

  const jobUuid = crypto.randomUUID();
  const wsDir = path.join(env.workspaceRoot, jobUuid);
  writeAgyScenarioConfig(wsDir, { scenario: 'HANG_IGNORING_SIGTERM' });

  repo.enqueue({
    jobUuid,
    telegramChatId: TEST_IDS.PRIMARY_CHAT_ID,
    telegramMessageId: 210,
    telegramUserId: TEST_IDS.ADMIN_USER_1,
    dedupHash: 's2-daemon-zombie-hash',
    companyName: 'DaemonZombieCo',
    roleTitle: 'SRE',
    channelType: 'GOOGLE_FORM',
    canonicalPayloadJson: JSON.stringify(makeSampleCanonicalPayload(jobUuid, 'DaemonZombieCo', 'SRE')),
  });

  const adapter = new SubprocessAgyAdapter();
  const orphanInst = await adapter.spawnSession({
    executablePath: getAgyFixtureBinPath(),
    workspaceDir: wsDir,
    modelTier: 'inherit',
    sessionTimeoutSec: 30,
  });
  const orphanPid = orphanInst.pid!;
  t.after(() => terminateProcessTree(orphanPid, 'SIGKILL'));

  const grandchildPidFile = path.join(wsDir, 'logs', 'grandchild.pid');
  const gcReady = await waitForCondition(
    () => fs.existsSync(grandchildPidFile) && Number(fs.readFileSync(grandchildPidFile, 'utf8').trim()) > 0,
    3000
  );
  assert.equal(gcReady, true, 'HANG_IGNORING_SIGTERM must record positive grandchild PID');
  const grandchildPid = Number(fs.readFileSync(grandchildPidFile, 'utf8').trim());
  t.after(() => {
    try {
      process.kill(grandchildPid, 'SIGKILL');
    } catch {
      // dead
    }
  });

  repo.dequeueNext('dead-worker-daemon', 60, orphanPid);
  repo.transition({
    jobUuid,
    fromStatus: CanonicalState.PREPARING,
    toStatus: CanonicalState.RUNNING,
    actor: 'WORKER',
    patch: { workspaceDir: wsDir },
  });
  db.prepare("UPDATE queue_jobs SET lease_expires_at = datetime('now', '-30 seconds') WHERE job_uuid = ?").run(jobUuid);

  const solverClient = new TelegramBotClient(
    tg.solverToken,
    createMockTelegramHttpTransport(tg.baseUrl, tg.solverToken)
  );
  const daemon = new WorkerDaemon(db, cfg, adapter, solverClient);
  t.after(async () => {
    await daemon.stop();
  });

  await daemon.step();

  const treeKilled = await waitForCondition(() => !isPidAlive(orphanPid) && !isPidAlive(grandchildPid), 2000);
  assert.equal(
    treeKilled,
    true,
    'TC-07/AS-29: WorkerDaemon must terminate orphan worker_pid + grandchild process tree upon stale lease reclamation'
  );

  const solverAlerted = tg.sentMessages.some(
    (m) => m.botRole === 'solver' && m.chat_id === TEST_IDS.SOLVER_CHAT_ID && m.text.includes(jobUuid.slice(0, 8))
  );
  assert.equal(solverAlerted, true, 'TC-07: WorkerDaemon must alert Solver chat when zombie lease is reclaimed');
});

// ============================================================================
// Scenario 3 — Concurrency Races: pause & /cancel vs dequeueNext, Conflicting Admins
// (TC-22, AS-19, AS-40)
// ============================================================================

test('[Tier 4][Scenario 3A] AS-19: Concurrent multi-process pause & /cancel racing dequeueNext never start a paused/cancelled job or double-transition', async (t) => {
  const env = createIsolatedE2EEnvironment({ prefix: 't4-s3-pause-cancel-' });
  t.after(async () => {
    closeDatabaseConnection(env.databasePath);
    await env.cleanup();
  });

  const db = env.openDatabase();
  runMigrations(db);
  const repo = new QueueRepository(db);

  // Part 1: /cancel racing dequeueNext across 8 separate rounds using 2 concurrent Node processes
  const raceScriptPath = path.join(env.rootDir, 's3_cancel_race.mts');
  fs.writeFileSync(
    raceScriptPath,
    `
import fs from 'node:fs';
import { getDatabaseConnection, closeDatabaseConnection } from ${JSON.stringify(path.join(REPO_ROOT, 'src/db/connection.ts'))};
import { QueueRepository } from ${JSON.stringify(path.join(REPO_ROOT, 'src/db/queueRepo.ts'))};

const dbPath = process.argv[2];
const mode = process.argv[3]; // 'dequeue' | 'cancel' | 'pause'
const jobUuid = process.argv[4];
const barrierFile = process.argv[5];
const readyFile = process.argv[6];

const db = getDatabaseConnection(dbPath);
const repo = new QueueRepository(db);
fs.writeFileSync(readyFile, '1', 'utf8');
while (!fs.existsSync(barrierFile)) {
  await new Promise((r) => setTimeout(r, 2));
}

let result;
if (mode === 'dequeue') {
  result = { dequeuedUuid: repo.dequeueNext('race-worker', 60, process.pid)?.job_uuid ?? null };
} else if (mode === 'cancel') {
  result = { cancelled: repo.cancelQueued(jobUuid, 'Race cancel', ${TEST_IDS.ADMIN_USER_1}) };
} else if (mode === 'pause') {
  repo.setQueuePaused(true);
  result = { paused: repo.isQueuePaused() };
}

closeDatabaseConnection(dbPath);
process.stdout.write(JSON.stringify(result) + '\\n');
`,
    'utf8'
  );

  for (let round = 0; round < 6; round++) {
    const jobUuid = crypto.randomUUID();
    repo.enqueue({
      jobUuid,
      telegramChatId: TEST_IDS.PRIMARY_CHAT_ID,
      telegramMessageId: 300 + round,
      telegramUserId: TEST_IDS.ADMIN_USER_1,
      dedupHash: `s3-cancel-race-${round}`,
      companyName: `CancelRace_${round}`,
      roleTitle: 'Engineer',
      channelType: 'GOOGLE_FORM',
      canonicalPayloadJson: JSON.stringify(makeSampleCanonicalPayload(jobUuid)),
    });

    const barrier = path.join(env.rootDir, `barrier_c_${round}`);
    const readyA = path.join(env.rootDir, `ready_c_a_${round}`);
    const readyB = path.join(env.rootDir, `ready_c_b_${round}`);

    const pDeq = runSpawnedScript(t, raceScriptPath, [env.databasePath, 'dequeue', jobUuid, barrier, readyA]);
    const pCan = runSpawnedScript(t, raceScriptPath, [env.databasePath, 'cancel', jobUuid, barrier, readyB]);

    const ready = await waitForCondition(() => fs.existsSync(readyA) && fs.existsSync(readyB), 6000);
    assert.equal(ready, true);
    fs.writeFileSync(barrier, '1', 'utf8');

    const [resDeq, resCan] = await Promise.all([pDeq.done, pCan.done]);
    assert.equal(resDeq.code, 0, resDeq.stderr);
    assert.equal(resCan.code, 0, resCan.stderr);

    const deqOut = JSON.parse(resDeq.stdout.trim()) as { dequeuedUuid: string | null };
    const canOut = JSON.parse(resCan.stdout.trim()) as { cancelled: boolean };

    const finalJob = repo.getByUuid(jobUuid)!;
    if (canOut.cancelled) {
      assert.equal(deqOut.dequeuedUuid, null, 'AS-19: Cancelled job must NEVER be dequeued');
      assert.equal(finalJob.status, CanonicalState.ABORTED);
    } else {
      assert.equal(deqOut.dequeuedUuid, jobUuid, 'AS-19: Uncancelled job must have been claimed by dequeueNext');
      assert.equal(finalJob.status, CanonicalState.PREPARING);
      // Release lock for next round
      repo.forceUnlock(jobUuid, TEST_IDS.MASTER_ADMIN_USER, 'Cleanup round');
    }
  }

  // Part 2: pause racing dequeueNext across 2 concurrent Node processes
  for (let round = 0; round < 4; round++) {
    repo.setQueuePaused(false);
    const jobUuid = crypto.randomUUID();
    repo.enqueue({
      jobUuid,
      telegramChatId: TEST_IDS.PRIMARY_CHAT_ID,
      telegramMessageId: 350 + round,
      telegramUserId: TEST_IDS.ADMIN_USER_1,
      dedupHash: `s3-pause-race-${round}`,
      companyName: `PauseRace_${round}`,
      roleTitle: 'Engineer',
      channelType: 'GOOGLE_FORM',
      canonicalPayloadJson: JSON.stringify(makeSampleCanonicalPayload(jobUuid)),
    });

    const barrier = path.join(env.rootDir, `barrier_p_${round}`);
    const readyA = path.join(env.rootDir, `ready_p_a_${round}`);
    const readyB = path.join(env.rootDir, `ready_p_b_${round}`);

    const pDeq = runSpawnedScript(t, raceScriptPath, [env.databasePath, 'dequeue', jobUuid, barrier, readyA]);
    const pPause = runSpawnedScript(t, raceScriptPath, [env.databasePath, 'pause', jobUuid, barrier, readyB]);

    const ready = await waitForCondition(() => fs.existsSync(readyA) && fs.existsSync(readyB), 6000);
    assert.equal(ready, true);
    fs.writeFileSync(barrier, '1', 'utf8');

    const [resDeq, resPause] = await Promise.all([pDeq.done, pPause.done]);
    assert.equal(resDeq.code, 0, resDeq.stderr);
    assert.equal(resPause.code, 0, resPause.stderr);

    const deqOut = JSON.parse(resDeq.stdout.trim()) as { dequeuedUuid: string | null };
    assert.equal(repo.isQueuePaused(), true);

    if (deqOut.dequeuedUuid === null) {
      assert.equal(repo.getByUuid(jobUuid)?.status, CanonicalState.QUEUED);
      // While paused, subsequent dequeueNext must stay null
      assert.equal(repo.dequeueNext('after-pause', 60), null);
      repo.cancelQueued(jobUuid, 'Cleanup paused round', TEST_IDS.ADMIN_USER_1);
    } else {
      assert.equal(repo.getByUuid(jobUuid)?.status, CanonicalState.PREPARING);
      repo.forceUnlock(jobUuid, TEST_IDS.MASTER_ADMIN_USER, 'Cleanup pause round');
    }
  }
});

test('[Tier 4][Scenario 3B] TC-22, AS-40: Multi-process & SolverService conflicting admin commands (/done vs /rejected, simultaneous /done) enforce atomic first-write-wins', async (t) => {
  installLoopbackOnlyFetchGuard(t);
  const env = createIsolatedE2EEnvironment({ prefix: 't4-s3-admins-' });
  const tg = await startMockTelegramServer();
  t.after(async () => {
    await tg.close();
    closeDatabaseConnection(env.databasePath);
    await env.cleanup();
  });

  const db = env.openDatabase();
  runMigrations(db);
  const repo = new QueueRepository(db);

  // Part 1: Multi-process DB CAS race between Admin 1 (/done) and Admin 2 (/rejected)
  const adminScriptPath = path.join(env.rootDir, 's3_admin_race.mts');
  fs.writeFileSync(
    adminScriptPath,
    `
import fs from 'node:fs';
import { getDatabaseConnection, closeDatabaseConnection } from ${JSON.stringify(path.join(REPO_ROOT, 'src/db/connection.ts'))};
import { QueueRepository } from ${JSON.stringify(path.join(REPO_ROOT, 'src/db/queueRepo.ts'))};
import { CanonicalState } from ${JSON.stringify(path.join(REPO_ROOT, 'src/domain/states.ts'))};

const [dbPath, action, jobUuid, checkpointId, nonceHash, adminIdStr, barrierFile, readyFile] = process.argv.slice(2);
const adminId = Number(adminIdStr);
const db = getDatabaseConnection(dbPath);
const repo = new QueueRepository(db);

fs.writeFileSync(readyFile, '1', 'utf8');
while (!fs.existsSync(barrierFile)) {
  await new Promise((r) => setTimeout(r, 2));
}

let out;
try {
  if (action === 'done') {
    const job = repo.authorizeAndStartSubmission({
      jobUuid,
      checkpointId,
      approvalNonceHash: nonceHash,
      approvedBy: adminId,
    });
    out = { ok: true, status: job.status, adminId };
  } else {
    const job = repo.transition({
      jobUuid,
      fromStatus: CanonicalState.PAUSED_WAITING_VERIFICATION,
      toStatus: CanonicalState.REJECTED,
      actor: 'ADMIN',
      operatorId: adminId,
      reason: 'Rejected by admin',
      patch: { command: '/rejected' },
    });
    out = { ok: true, status: job.status, adminId };
  }
} catch (err) {
  out = { ok: false, name: err?.name, message: err?.message, adminId };
}

closeDatabaseConnection(dbPath);
process.stdout.write(JSON.stringify(out) + '\\n');
`,
    'utf8'
  );

  // Race A: /done vs /rejected across 2 processes
  const uuidA = crypto.randomUUID();
  const nonceA = crypto.createHash('sha256').update('nonce-race-a').digest('hex');
  repo.enqueue({
    jobUuid: uuidA,
    telegramChatId: TEST_IDS.PRIMARY_CHAT_ID,
    telegramMessageId: 360,
    telegramUserId: TEST_IDS.ADMIN_USER_1,
    dedupHash: 's3-admin-race-a',
    companyName: 'ConflictCorpA',
    roleTitle: 'Backend',
    channelType: 'GOOGLE_FORM',
    canonicalPayloadJson: JSON.stringify(makeSampleCanonicalPayload(uuidA)),
  });
  repo.dequeueNext('w-race-a', 60);
  repo.transition({ jobUuid: uuidA, fromStatus: CanonicalState.PREPARING, toStatus: CanonicalState.RUNNING, actor: 'WORKER' });
  repo.setCheckpoint({ jobUuid: uuidA, checkpointId: 'cp-race-a', approvalNonceHash: nonceA });

  const bA = path.join(env.rootDir, 'barrier_admin_a');
  const rA1 = path.join(env.rootDir, 'ready_admin_a1');
  const rA2 = path.join(env.rootDir, 'ready_admin_a2');
  const pA1 = runSpawnedScript(t, adminScriptPath, [
    env.databasePath, 'done', uuidA, 'cp-race-a', nonceA, String(TEST_IDS.ADMIN_USER_1), bA, rA1,
  ]);
  const pA2 = runSpawnedScript(t, adminScriptPath, [
    env.databasePath, 'reject', uuidA, 'cp-race-a', nonceA, String(TEST_IDS.ADMIN_USER_2), bA, rA2,
  ]);
  await waitForCondition(() => fs.existsSync(rA1) && fs.existsSync(rA2), 3000);
  fs.writeFileSync(bA, '1', 'utf8');
  const [outA1, outA2] = (await Promise.all([pA1.done, pA2.done])).map((r) => {
    assert.equal(r.code, 0, r.stderr);
    return JSON.parse(r.stdout.trim()) as { ok: boolean; status?: string; name?: string };
  });
  assert.equal([outA1.ok, outA2.ok].filter(Boolean).length, 1, 'TC-22: Strictly 1 admin must win /done vs /rejected');
  const loserA = outA1.ok ? outA2 : outA1;
  assert.equal(loserA.name, 'ConflictError');
  if (outA1.ok) {
    repo.forceUnlock(uuidA, TEST_IDS.MASTER_ADMIN_USER, 'unlock', { ackUncertain: true });
    repo.resolveUncertainOutcome({ jobUuid: uuidA, outcome: 'confirmed_not_submitted', adminId: TEST_IDS.MASTER_ADMIN_USER });
  }

  // Race B: Two admins tapping /done simultaneously with the same one-time nonce
  const uuidB = crypto.randomUUID();
  const nonceB = crypto.createHash('sha256').update('nonce-race-b').digest('hex');
  repo.enqueue({
    jobUuid: uuidB,
    telegramChatId: TEST_IDS.PRIMARY_CHAT_ID,
    telegramMessageId: 361,
    telegramUserId: TEST_IDS.ADMIN_USER_1,
    dedupHash: 's3-admin-race-b',
    companyName: 'ConflictCorpB',
    roleTitle: 'Frontend',
    channelType: 'GOOGLE_FORM',
    canonicalPayloadJson: JSON.stringify(makeSampleCanonicalPayload(uuidB)),
  });
  repo.dequeueNext('w-race-b', 60);
  repo.transition({ jobUuid: uuidB, fromStatus: CanonicalState.PREPARING, toStatus: CanonicalState.RUNNING, actor: 'WORKER' });
  repo.setCheckpoint({ jobUuid: uuidB, checkpointId: 'cp-race-b', approvalNonceHash: nonceB });

  const bB = path.join(env.rootDir, 'barrier_admin_b');
  const rB1 = path.join(env.rootDir, 'ready_admin_b1');
  const rB2 = path.join(env.rootDir, 'ready_admin_b2');
  const pB1 = runSpawnedScript(t, adminScriptPath, [
    env.databasePath, 'done', uuidB, 'cp-race-b', nonceB, String(TEST_IDS.ADMIN_USER_1), bB, rB1,
  ]);
  const pB2 = runSpawnedScript(t, adminScriptPath, [
    env.databasePath, 'done', uuidB, 'cp-race-b', nonceB, String(TEST_IDS.ADMIN_USER_2), bB, rB2,
  ]);
  await waitForCondition(() => fs.existsSync(rB1) && fs.existsSync(rB2), 3000);
  fs.writeFileSync(bB, '1', 'utf8');
  const [outB1, outB2] = (await Promise.all([pB1.done, pB2.done])).map((r) => {
    assert.equal(r.code, 0, r.stderr);
    return JSON.parse(r.stdout.trim()) as { ok: boolean; status?: string; name?: string };
  });
  assert.equal([outB1.ok, outB2.ok].filter(Boolean).length, 1, 'AS-40: Strictly 1 admin must win simultaneous /done');
  assert.equal(repo.getByUuid(uuidB)?.approval_nonce_hash, null, 'One-time approval nonce must be consumed');
  repo.forceUnlock(uuidB, TEST_IDS.MASTER_ADMIN_USER, 'unlock', { ackUncertain: true });
  repo.resolveUncertainOutcome({ jobUuid: uuidB, outcome: 'confirmed_not_submitted', adminId: TEST_IDS.MASTER_ADMIN_USER });

  // Part 2: SolverService concurrent /done vs /rejected contract (informs second admin cleanly + enters SUBMITTING)
  const cfg = buildTestAppConfig(env, tg);
  const solverClient = new TelegramBotClient(
    tg.solverToken,
    createMockTelegramHttpTransport(tg.baseUrl, tg.solverToken)
  );
  const solver = new SolverService(db, cfg, solverClient);

  const uuidC = crypto.randomUUID();
  const wsC = new WorkspaceManager(env.workspaceRoot);
  const payloadC = makeSampleCanonicalPayload(uuidC, 'SolverRaceCorp', 'Fullstack');
  const pathsC = wsC.provisionWorkspace(uuidC, payloadC, 'apply', env.writeCandidateProfile(), { job_uuid: uuidC });
  fs.writeFileSync(pathsC.verificationScreenshotPath, VALID_MINIMAL_PNG_BUFFER);
  fs.writeFileSync(pathsC.preSubmissionSummaryPath, JSON.stringify({ full_legal_name: 'Aarav Kulkarni', email: 'aarav.test@example.invalid' }));

  repo.enqueue({
    jobUuid: uuidC,
    telegramChatId: TEST_IDS.PRIMARY_CHAT_ID,
    telegramMessageId: 362,
    telegramUserId: TEST_IDS.ADMIN_USER_1,
    dedupHash: 's3-solver-race-c',
    companyName: 'SolverRaceCorp',
    roleTitle: 'Fullstack',
    channelType: 'GOOGLE_FORM',
    canonicalPayloadJson: JSON.stringify(payloadC),
  });
  repo.dequeueNext('w-solver-race', 60);
  repo.transition({
    jobUuid: uuidC,
    fromStatus: CanonicalState.PREPARING,
    toStatus: CanonicalState.RUNNING,
    actor: 'WORKER',
    patch: { workspaceDir: pathsC.workspaceDir },
  });
  repo.setCheckpoint({
    jobUuid: uuidC,
    checkpointId: 'cp-solver-race',
    solverChatId: TEST_IDS.SOLVER_CHAT_ID,
  });

  const [sRes1, sRes2] = await Promise.all([
    solver.handleSolverMessage(
      buildTelegramMessage({
        messageId: 910,
        chatId: TEST_IDS.SOLVER_CHAT_ID,
        userId: TEST_IDS.ADMIN_USER_1,
        text: `/done #JOB-${uuidC.slice(0, 8)}`,
      }) as unknown as TelegramMessage
    ),
    solver.handleSolverMessage(
      buildTelegramMessage({
        messageId: 911,
        chatId: TEST_IDS.SOLVER_CHAT_ID,
        userId: TEST_IDS.ADMIN_USER_2,
        text: `/rejected #JOB-${uuidC.slice(0, 8)} duplicate opening`,
      }) as unknown as TelegramMessage
    ),
  ]);

  assert.equal(
    [sRes1.success, sRes2.success].filter(Boolean).length,
    1,
    'TC-22/AS-40: Conflicting SolverService /done vs /rejected must have exactly 1 winner and 1 graceful rejection'
  );
  const jobAfter = repo.getByUuid(uuidC)!;
  assert.ok(
    jobAfter.status === CanonicalState.SUBMITTING || jobAfter.status === CanonicalState.REJECTED,
    `TC-22/CONF-01: Winner must transition to SUBMITTING (never premature COMPLETING) or REJECTED, got '${jobAfter.status}'`
  );
  const conflictNoticeSent = tg.sentMessages.some(
    (m) => m.botRole === 'solver' && /already|transitioned|conflict|state/i.test(m.text)
  );
  assert.equal(conflictNoticeSent, true, 'TC-22: Losing admin must receive informative conflict notice');
});

// ============================================================================
// Scenario 4 — Queue Saturation, Same-ms FIFO Burst & Non-Stranded Retry Backoff
// (TC-05, R1-22, AS-18)
// ============================================================================

test('[Tier 4][Scenario 4] TC-05, R1-22, AS-18: Queue saturation at MAX_PENDING_QUEUE_SIZE=50 rejects 51st until drained; same-ms burst FIFO & non-stranded retry backoff', async (t) => {
  installLoopbackOnlyFetchGuard(t);
  const env = createIsolatedE2EEnvironment({ prefix: 't4-s4-sat-fifo-' });
  const tg = await startMockTelegramServer();
  t.after(async () => {
    await tg.close();
    closeDatabaseConnection(env.databasePath);
    await env.cleanup();
  });

  const db = env.openDatabase();
  runMigrations(db);
  const cfg = buildTestAppConfig(env, tg, {
    queue: {
      workerInstanceId: 'worker-t4-s4',
      leaseDurationSec: 60,
      heartbeatIntervalSec: 15,
      maxRetries: 2,
      maxPendingQueueSize: 50,
      staleLeaseThresholdSec: 60,
    },
  });
  const ingestClient = new TelegramBotClient(
    tg.ingestionToken,
    createMockTelegramHttpTransport(tg.baseUrl, tg.ingestionToken)
  );
  const ingestion = new IngestionService(db, cfg, ingestClient);
  const repo = new QueueRepository(db);

  // 1. AS-18: Burst insert 5 jobs in the EXACT SAME millisecond -> strict queue_id FIFO tie-break
  const sameMs = 1_732_800_555_000;
  const burstUuids: string[] = [];
  for (let i = 0; i < 5; i++) {
    const u = crypto.randomUUID();
    burstUuids.push(u);
    repo.enqueue({
      jobUuid: u,
      telegramChatId: TEST_IDS.PRIMARY_CHAT_ID,
      telegramMessageId: 400 + i,
      telegramUserId: TEST_IDS.ADMIN_USER_1,
      dedupHash: `s4-burst-${i}`,
      companyName: `BurstCorp_${i}`,
      roleTitle: 'Backend Eng',
      channelType: 'GOOGLE_FORM',
      canonicalPayloadJson: JSON.stringify(makeSampleCanonicalPayload(u, `BurstCorp_${i}`, 'Backend Eng')),
      createdAtMs: sameMs,
      maxRetries: 2,
    });
  }

  const positions = burstUuids.map((u) => repo.getQueuePosition(u));
  assert.deepEqual(positions, [1, 2, 3, 4, 5], 'AS-18/MF-B-07: Same-ms burst must report strict distinct FIFO positions 1..5');

  // Dequeue job #1, move to RUNNING, fail via recordFailureAndScheduleRetry -> immediate FAILED_RETRYABLE -> QUEUED with backoff
  const firstClaim = repo.dequeueNext('worker-s4', 60)!;
  assert.equal(firstClaim.job_uuid, burstUuids[0]);
  repo.transition({ jobUuid: firstClaim.job_uuid, fromStatus: CanonicalState.PREPARING, toStatus: CanonicalState.RUNNING, actor: 'WORKER' });

  const afterFail1 = repo.recordFailureAndScheduleRetry({
    jobUuid: firstClaim.job_uuid,
    reason: 'Transient error 1',
    backoffBaseSec: 30,
  });
  assert.equal(afterFail1.status, CanonicalState.QUEUED, 'AS-18: Failed job must NOT stay stranded in FAILED_RETRYABLE');
  assert.equal(afterFail1.retry_count, 1);
  assert.ok(afterFail1.next_attempt_at, 'next_attempt_at backoff timestamp must be set');

  const eventsFail1 = getAuditEventsForJob(db, firstClaim.job_uuid);
  assert.ok(eventsFail1.some((e) => e.to_state === CanonicalState.FAILED_RETRYABLE));
  assert.ok(eventsFail1.some((e) => e.from_state === CanonicalState.FAILED_RETRYABLE && e.to_state === CanonicalState.QUEUED));

  // While job #1 cools down, job #2 must proceed immediately without blocking the queue
  const secondClaim = repo.dequeueNext('worker-s4', 60)!;
  assert.equal(secondClaim.job_uuid, burstUuids[1], 'AS-18: Job #2 must proceed while Job #1 is in retry backoff');
  repo.forceUnlock(secondClaim.job_uuid, TEST_IDS.MASTER_ADMIN_USER, 'Finish #2 check');

  // Exhaust remaining retries on job #1 (max_retries=2: retry_count=1 -> retry_count=2 -> retry_count=3 ABORTED)
  db.prepare('UPDATE queue_jobs SET next_attempt_at = NULL WHERE job_uuid = ?').run(burstUuids[0]);
  const reClaim1 = repo.dequeueNext('worker-s4', 60)!;
  assert.equal(reClaim1.job_uuid, burstUuids[0]);
  repo.transition({ jobUuid: reClaim1.job_uuid, fromStatus: CanonicalState.PREPARING, toStatus: CanonicalState.RUNNING, actor: 'WORKER' });
  const afterFail2 = repo.recordFailureAndScheduleRetry({ jobUuid: reClaim1.job_uuid, reason: 'Transient error 2', backoffBaseSec: 30 });
  assert.equal(afterFail2.status, CanonicalState.QUEUED);
  assert.equal(afterFail2.retry_count, 2);

  db.prepare('UPDATE queue_jobs SET next_attempt_at = NULL WHERE job_uuid = ?').run(burstUuids[0]);
  const reClaim2 = repo.dequeueNext('worker-s4', 60)!;
  assert.equal(reClaim2.job_uuid, burstUuids[0]);
  repo.transition({ jobUuid: reClaim2.job_uuid, fromStatus: CanonicalState.PREPARING, toStatus: CanonicalState.RUNNING, actor: 'WORKER' });
  const afterExhaust = repo.recordFailureAndScheduleRetry({ jobUuid: reClaim2.job_uuid, reason: 'Exhausted error 3', backoffBaseSec: 30 });
  assert.equal(afterExhaust.status, CanonicalState.ABORTED, 'Final retry exhaustion must transition cleanly to ABORTED');

  // 2. TC-05 & R1-22: Saturate remaining slots up to MAX_PENDING_QUEUE_SIZE=50 (3 QUEUED remain: burstUuids[2..4])
  for (let i = 3; i < 49; i++) {
    const u = crypto.randomUUID();
    repo.enqueue({
      jobUuid: u,
      telegramChatId: TEST_IDS.PRIMARY_CHAT_ID,
      telegramMessageId: 500 + i,
      telegramUserId: TEST_IDS.ADMIN_USER_1,
      dedupHash: `s4-fill-${i}`,
      companyName: `FillCorp_${i}`,
      roleTitle: 'Engineer',
      channelType: 'GOOGLE_FORM',
      canonicalPayloadJson: JSON.stringify(makeSampleCanonicalPayload(u, `FillCorp_${i}`, 'Engineer')),
    });
  }
  assert.equal(repo.countByStatus()[CanonicalState.QUEUED], 49);

  // 50th job via IngestionService must succeed
  const parent50 = buildTelegramMessage({
    messageId: 650,
    text: [
      'Company: Fiftieth Corp',
      'Role: Platform Engineer',
      'Apply: https://docs.google.com/forms/d/e/1FAIpQLSf50thTest/viewform',
    ].join('\n'),
  });
  const res50 = await ingestion.handleIncomingMessage(
    buildTelegramMessage({
      messageId: 651,
      userId: TEST_IDS.ADMIN_USER_1,
      text: '/applyit',
      replyToMessage: parent50,
    }) as unknown as TelegramMessage
  );
  assert.equal(res50.status, 'ENQUEUED', '50th pending job must be accepted at boundary');
  assert.equal(repo.countByStatus()[CanonicalState.QUEUED], 50);

  // 51st job via IngestionService must be BACKPRESSURE_REJECTED
  const parent51 = buildTelegramMessage({
    messageId: 652,
    text: [
      'Company: FiftyFirst Corp',
      'Role: Platform Engineer',
      'Apply: https://docs.google.com/forms/d/e/1FAIpQLSf51stTest/viewform',
    ].join('\n'),
  });
  const res51 = await ingestion.handleIncomingMessage(
    buildTelegramMessage({
      messageId: 653,
      userId: TEST_IDS.ADMIN_USER_1,
      text: '/applyit',
      replyToMessage: parent51,
    }) as unknown as TelegramMessage
  );
  assert.equal(res51.status, 'BACKPRESSURE_REJECTED', 'TC-05/R1-22: 51st job must trigger backpressure rejection');
  assert.equal(repo.countByStatus()[CanonicalState.QUEUED], 50);

  const saturationAlert = tg.sentMessages.some(
    (m) => m.botRole === 'ingestion' && /50\/50|capacity|saturated/i.test(m.text)
  );
  assert.equal(saturationAlert, true, 'TC-05: Backpressure rejection alert must be sent');

  // Drain 1 job -> 51st attempt now succeeds
  repo.cancelQueued(burstUuids[2], 'Draining 1 slot', TEST_IDS.ADMIN_USER_1);
  assert.equal(repo.countByStatus()[CanonicalState.QUEUED], 49);

  const resAfterDrain = await ingestion.handleIncomingMessage(
    buildTelegramMessage({
      messageId: 654,
      userId: TEST_IDS.ADMIN_USER_1,
      text: '/applyit',
      replyToMessage: parent51,
    }) as unknown as TelegramMessage
  );
  assert.equal(resAfterDrain.status, 'ENQUEUED', 'TC-05: New /applyit must be accepted once queue drains below 50');
  assert.equal(repo.countByStatus()[CanonicalState.QUEUED], 50);
});

// ============================================================================
// Scenario 5 — Long-Horizon Human Waits, 2h/6h/12h/24h Escalations,
// Late Approval Rejection, SUBMISSION_UNCERTAIN Non-Abort & AWAITING_INPUT Reboot
// (TC-21, AS-43, AS-45, AS-59, R1-40, CONF-04)
// ============================================================================

test('[Tier 4][Scenario 5A] R1-40, CONF-04: PAUSED_WAITING_VERIFICATION & AWAITING_INPUT survive elapsed > sessionTimeoutSec without watchdog kill', async (t) => {
  installLoopbackOnlyFetchGuard(t);
  const env = createIsolatedE2EEnvironment({ prefix: 't4-s5-survival-' });
  const tg = await startMockTelegramServer();
  t.after(async () => {
    await tg.close();
    closeDatabaseConnection(env.databasePath);
    await env.cleanup();
  });

  const db = env.openDatabase();
  runMigrations(db);
  // Short 1s active sessionTimeoutSec to simulate >600s human wait elapsed time deterministically
  const cfg = buildTestAppConfig(env, tg, {
    agy: {
      executablePath: getAgyFixtureBinPath(),
      launchAdapter: 'subprocess',
      defaultModel: 'inherit',
      sessionTimeoutSec: 1,
      submitTimeoutSec: 15,
      strictSubmissionBoundary: true,
      extraFlags: [],
    } as AppConfig['agy'],
  });

  const solverClient = new TelegramBotClient(
    tg.solverToken,
    createMockTelegramHttpTransport(tg.baseUrl, tg.solverToken)
  );
  const daemon = new WorkerDaemon(db, cfg, new SubprocessAgyAdapter(), solverClient);
  const repo = new QueueRepository(db);
  t.after(async () => {
    await daemon.stop();
  });

  const uuidPaused = crypto.randomUUID();
  const wsPaused = path.join(env.workspaceRoot, uuidPaused);
  writeAgyScenarioConfig(wsPaused, { scenario: 'HAPPY_CHECKPOINT_AND_SUBMIT' });

  repo.enqueue({
    jobUuid: uuidPaused,
    telegramChatId: TEST_IDS.PRIMARY_CHAT_ID,
    telegramMessageId: 699,
    telegramUserId: TEST_IDS.ADMIN_USER_1,
    dedupHash: 's5-survival-paused-hash',
    companyName: 'LongPausedCorp',
    roleTitle: 'Systems Eng',
    channelType: 'GOOGLE_FORM',
    canonicalPayloadJson: JSON.stringify(makeSampleCanonicalPayload(uuidPaused, 'LongPausedCorp', 'Systems Eng')),
  });

  await daemon.step();
  const reachedPaused = await waitForCondition(
    () => repo.getByUuid(uuidPaused)?.status === CanonicalState.PAUSED_WAITING_VERIFICATION,
    3000
  );
  assert.equal(reachedPaused, true, 'HAPPY_CHECKPOINT_AND_SUBMIT must reach PAUSED_WAITING_VERIFICATION');

  // Wait > sessionTimeoutSec (1s) while in PAUSED_WAITING_VERIFICATION and step daemon repeatedly
  await new Promise((r) => setTimeout(r, 1250));
  await daemon.step();
  await daemon.step();

  assert.equal(
    repo.getByUuid(uuidPaused)?.status,
    CanonicalState.PAUSED_WAITING_VERIFICATION,
    'R1-40/CONF-04: PAUSED_WAITING_VERIFICATION must survive > sessionTimeoutSec without watchdog kill or FAILED_RETRYABLE error'
  );
  await daemon.stop();
  repo.forceUnlock(uuidPaused, TEST_IDS.MASTER_ADMIN_USER, 'Finish paused survival check');

  // Now verify AWAITING_INPUT also survives > sessionTimeoutSec
  const uuid = crypto.randomUUID();
  const wsDir = path.join(env.workspaceRoot, uuid);
  writeAgyScenarioConfig(wsDir, { scenario: 'AWAITING_INPUT_THEN_RESOLVE' });

  repo.enqueue({
    jobUuid: uuid,
    telegramChatId: TEST_IDS.PRIMARY_CHAT_ID,
    telegramMessageId: 700,
    telegramUserId: TEST_IDS.ADMIN_USER_1,
    dedupHash: 's5-survival-hash',
    companyName: 'LongWaitCorp',
    roleTitle: 'Backend Eng',
    channelType: 'GOOGLE_FORM',
    canonicalPayloadJson: JSON.stringify(makeSampleCanonicalPayload(uuid, 'LongWaitCorp', 'Backend Eng')),
  });

  await daemon.step();
  const inAwaiting = await waitForCondition(() => repo.getByUuid(uuid)?.status === CanonicalState.AWAITING_INPUT, 3000);
  assert.equal(inAwaiting, true, 'R1-38/CONF-04: WorkerDaemon must transition to AWAITING_INPUT on [[JOB_AWAITING_INPUT]]');

  // Wait > sessionTimeoutSec (1s) while in AWAITING_INPUT and step daemon repeatedly
  await new Promise((r) => setTimeout(r, 1250));
  await daemon.step();
  await daemon.step();

  assert.equal(
    repo.getByUuid(uuid)?.status,
    CanonicalState.AWAITING_INPUT,
    'R1-40/CONF-04: AWAITING_INPUT must NOT be killed by active sessionTimeoutSec'
  );

  // Resolve to enter PAUSED_WAITING_VERIFICATION, then again wait > sessionTimeoutSec
  const solver = new SolverService(db, cfg, solverClient, daemon);
  const resResolve = await solver.handleSolverMessage(
    buildTelegramMessage({
      messageId: 701,
      chatId: TEST_IDS.SOLVER_CHAT_ID,
      userId: TEST_IDS.ADMIN_USER_1,
      text: `/resolve #JOB-${uuid.slice(0, 8)} Authorized in India, 0 days notice`,
    }) as unknown as TelegramMessage
  );
  assert.equal(resResolve.success, true);

  const inPaused = await waitForCondition(
    () => repo.getByUuid(uuid)?.status === CanonicalState.PAUSED_WAITING_VERIFICATION,
    3000
  );
  assert.equal(inPaused, true);

  await new Promise((r) => setTimeout(r, 1250));
  await daemon.step();
  await daemon.step();

  assert.equal(
    repo.getByUuid(uuid)?.status,
    CanonicalState.PAUSED_WAITING_VERIFICATION,
    'R1-40/CONF-04: PAUSED_WAITING_VERIFICATION after /resolve must survive > sessionTimeoutSec'
  );
});

test('[Tier 4][Scenario 5B] TC-21, AS-43, CONF-04: Durable 2h/6h/12h reminders, 24h auto-abort + aborted/*_evidence.zip, queue unlock, late approval rejection, and SUBMISSION_UNCERTAIN non-abort', async (t) => {
  installLoopbackOnlyFetchGuard(t);
  const env = createIsolatedE2EEnvironment({ prefix: 't4-s5-escalation-' });
  const tg = await startMockTelegramServer();
  t.after(async () => {
    await tg.close();
    closeDatabaseConnection(env.databasePath);
    await env.cleanup();
  });

  const db = env.openDatabase();
  runMigrations(db);
  const cfg = buildTestAppConfig(env, tg);
  const repo = new QueueRepository(db);
  const ws = new WorkspaceManager(env.workspaceRoot);

  // 1. CONF-04 DB milestones: 2h, 6h, 12h, 24h via getPendingHumanWaitEscalations & markReminderSent
  const uuid1 = crypto.randomUUID();
  const payload1 = makeSampleCanonicalPayload(uuid1, 'EscalationCorp', 'Platform Eng');
  repo.enqueue({
    jobUuid: uuid1,
    telegramChatId: TEST_IDS.PRIMARY_CHAT_ID,
    telegramMessageId: 720,
    telegramUserId: TEST_IDS.ADMIN_USER_1,
    dedupHash: 's5-esc-hash-1',
    companyName: 'EscalationCorp',
    roleTitle: 'Platform Eng',
    channelType: 'GOOGLE_FORM',
    canonicalPayloadJson: JSON.stringify(payload1),
  });
  repo.dequeueNext('w-esc-1', 60);
  const paths1 = ws.provisionWorkspace(uuid1, payload1, 'apply', env.writeCandidateProfile(), { job_uuid: uuid1 });
  fs.writeFileSync(paths1.jdMarkdownPath, '# EscalationCorp JD');
  fs.writeFileSync(paths1.verificationScreenshotPath, VALID_MINIMAL_PNG_BUFFER);
  fs.writeFileSync(paths1.preSubmissionSummaryPath, JSON.stringify({ full_legal_name: 'Aarav Kulkarni' }));
  fs.writeFileSync(paths1.stdoutLogPath, 'Checkpoint reached\n');

  repo.transition({
    jobUuid: uuid1,
    fromStatus: CanonicalState.PREPARING,
    toStatus: CanonicalState.RUNNING,
    actor: 'WORKER',
    patch: { workspaceDir: paths1.workspaceDir },
  });
  const nonceHash = crypto.createHash('sha256').update('esc-nonce-1').digest('hex');
  repo.setCheckpoint({
    jobUuid: uuid1,
    checkpointId: 'cp-esc-1',
    approvalNonceHash: nonceHash,
    solverChatId: TEST_IDS.SOLVER_CHAT_ID,
  });

  const baseUpdatedMs = Date.parse(repo.getByUuid(uuid1)!.status_updated_at.replace(' ', 'T') + 'Z');
  const H = 60 * 60 * 1000;

  // At +2h + 5s -> 2h reminder due
  let esc = repo.getPendingHumanWaitEscalations(baseUpdatedMs + 2 * H + 5000);
  assert.equal(esc.length, 1);
  assert.equal(esc[0].dueTier, '2h');
  repo.markReminderSent(uuid1, '2h');
  assert.equal(repo.getPendingHumanWaitEscalations(baseUpdatedMs + 2 * H + 10000).length, 0, '2h reminder must not fire twice');

  // At +6h + 5s -> 6h reminder due
  esc = repo.getPendingHumanWaitEscalations(baseUpdatedMs + 6 * H + 5000);
  assert.equal(esc[0].dueTier, '6h');
  repo.markReminderSent(uuid1, '6h');

  // At +12h + 5s -> 12h reminder due
  esc = repo.getPendingHumanWaitEscalations(baseUpdatedMs + 12 * H + 5000);
  assert.equal(esc[0].dueTier, '12h');
  repo.markReminderSent(uuid1, '12h');

  // At +24h + 5s -> 24h auto-abort due
  esc = repo.getPendingHumanWaitEscalations(baseUpdatedMs + 24 * H + 5000);
  assert.equal(esc[0].dueTier, '24h');

  // 2. Enqueue Job 2 behind Job 1, backdate Job 1 status_updated_at by 25h, and step WorkerDaemon
  const uuid2 = crypto.randomUUID();
  repo.enqueue({
    jobUuid: uuid2,
    telegramChatId: TEST_IDS.PRIMARY_CHAT_ID,
    telegramMessageId: 721,
    telegramUserId: TEST_IDS.ADMIN_USER_1,
    dedupHash: 's5-esc-hash-2',
    companyName: 'UnlockedNextCorp',
    roleTitle: 'Systems Eng',
    channelType: 'GOOGLE_FORM',
    canonicalPayloadJson: JSON.stringify(makeSampleCanonicalPayload(uuid2, 'UnlockedNextCorp', 'Systems Eng')),
  });

  db.prepare(
    "UPDATE queue_jobs SET status_updated_at = datetime('now', '-25 hours'), updated_at = datetime('now', '-25 hours') WHERE job_uuid = ?"
  ).run(uuid1);

  const solverClient = new TelegramBotClient(
    tg.solverToken,
    createMockTelegramHttpTransport(tg.baseUrl, tg.solverToken)
  );
  const daemon = new WorkerDaemon(db, cfg, new SubprocessAgyAdapter(), solverClient);
  const solver = new SolverService(db, cfg, solverClient, daemon);
  t.after(async () => {
    await daemon.stop();
  });

  await daemon.step();

  // Verify TC-21: Job 1 auto-aborted at 24h, aborted/*_evidence.zip created, workspace cleaned, and Job 2 dequeued
  const job1After = repo.getByUuid(uuid1)!;
  assert.equal(
    job1After.status,
    CanonicalState.ABORTED,
    'TC-21: Unresponsive >24h PAUSED_WAITING_VERIFICATION job must auto-abort to ABORTED'
  );
  const abortedDir = path.join(env.archiveDir, 'aborted');
  const abortedFiles = fs.existsSync(abortedDir) ? fs.readdirSync(abortedDir) : [];
  assert.ok(
    abortedFiles.some((f) => f.includes(uuid1.slice(0, 8)) && f.endsWith('_evidence.zip')),
    'TC-21: 24h auto-abort must package aborted/*_evidence.zip before cleanup'
  );
  assert.equal(fs.existsSync(paths1.workspaceDir), false, 'Workspace must be cleaned up after aborted evidence archival');
  assert.notEqual(
    repo.getByUuid(uuid2)?.status,
    CanonicalState.QUEUED,
    'TC-21: Queue lock must be released so Job N+1 advances'
  );

  // 3. AS-43: Late /done approval after 24h timeout or /cancel must be rejected cleanly
  assert.throws(
    () =>
      repo.authorizeAndStartSubmission({
        jobUuid: uuid1,
        checkpointId: 'cp-esc-1',
        approvalNonceHash: nonceHash,
        approvedBy: TEST_IDS.ADMIN_USER_1,
      }),
    ConflictError,
    'AS-43: DB must reject late approval after 24h timeout'
  );

  const lateDoneRes = await solver.handleSolverMessage(
    buildTelegramMessage({
      messageId: 722,
      chatId: TEST_IDS.SOLVER_CHAT_ID,
      userId: TEST_IDS.ADMIN_USER_1,
      text: `/done #JOB-${uuid1.slice(0, 8)}`,
    }) as unknown as TelegramMessage
  );
  assert.equal(lateDoneRes.success, false, 'AS-43: Late /done after timeout/abort must be rejected');

  // Clean up Job 2 lock so we can test SUBMISSION_UNCERTAIN non-abort
  const j2 = repo.getByUuid(uuid2)!;
  if (j2.status !== CanonicalState.DONE && j2.status !== CanonicalState.ABORTED) {
    repo.forceUnlock(uuid2, TEST_IDS.MASTER_ADMIN_USER, 'Clear queue for uncertain check', { ackUncertain: true });
    if (repo.getByUuid(uuid2)?.status === CanonicalState.SUBMISSION_UNCERTAIN) {
      repo.resolveUncertainOutcome({ jobUuid: uuid2, outcome: 'confirmed_not_submitted', adminId: TEST_IDS.MASTER_ADMIN_USER });
    }
  }

  // 4. CONF-04: SUBMISSION_UNCERTAIN must NEVER auto-abort even after >24h (72h)
  const uuidUnc = crypto.randomUUID();
  repo.enqueue({
    jobUuid: uuidUnc,
    telegramChatId: TEST_IDS.PRIMARY_CHAT_ID,
    telegramMessageId: 725,
    telegramUserId: TEST_IDS.ADMIN_USER_1,
    dedupHash: 's5-uncertain-72h',
    companyName: 'UncertainNeverAbortCorp',
    roleTitle: 'SRE',
    channelType: 'GOOGLE_FORM',
    canonicalPayloadJson: JSON.stringify(makeSampleCanonicalPayload(uuidUnc, 'UncertainNeverAbortCorp', 'SRE')),
  });
  repo.dequeueNext('w-unc', 60);
  repo.transition({ jobUuid: uuidUnc, fromStatus: CanonicalState.PREPARING, toStatus: CanonicalState.RUNNING, actor: 'WORKER' });
  repo.setCheckpoint({ jobUuid: uuidUnc, checkpointId: 'cp-unc-72h', solverChatId: TEST_IDS.SOLVER_CHAT_ID });
  repo.authorizeAndStartSubmission({ jobUuid: uuidUnc, checkpointId: 'cp-unc-72h', approvedBy: TEST_IDS.ADMIN_USER_1 });
  repo.markSubmissionUncertain({ jobUuid: uuidUnc, reason: 'Submit timeout' });

  db.prepare(
    "UPDATE queue_jobs SET status_updated_at = datetime('now', '-72 hours'), updated_at = datetime('now', '-72 hours') WHERE job_uuid = ?"
  ).run(uuidUnc);

  assert.equal(
    repo.getPendingHumanWaitEscalations(Date.now()).length,
    0,
    'CONF-04: SUBMISSION_UNCERTAIN must NOT be queued for 24h auto-abort'
  );
  await daemon.step();
  assert.equal(
    repo.getByUuid(uuidUnc)?.status,
    CanonicalState.SUBMISSION_UNCERTAIN,
    'CONF-04: SUBMISSION_UNCERTAIN must NEVER auto-abort even after 72h'
  );
});

test('[Tier 4][Scenario 5C] AS-45, AS-59: Reboot recovery preserves AWAITING_INPUT and re-announces to Solver on WorkerDaemon boot', async (t) => {
  installLoopbackOnlyFetchGuard(t);
  const env = createIsolatedE2EEnvironment({ prefix: 't4-s5-await-reboot-' });
  const tg = await startMockTelegramServer();
  t.after(async () => {
    await tg.close();
    closeDatabaseConnection(env.databasePath);
    await env.cleanup();
  });

  const db = env.openDatabase();
  runMigrations(db);
  const cfg = buildTestAppConfig(env, tg);
  const repo = new QueueRepository(db);
  const ws = new WorkspaceManager(env.workspaceRoot);

  const uuid = crypto.randomUUID();
  const payload = makeSampleCanonicalPayload(uuid, 'AwaitingRebootCo', 'Cloud Eng');
  repo.enqueue({
    jobUuid: uuid,
    telegramChatId: TEST_IDS.PRIMARY_CHAT_ID,
    telegramMessageId: 740,
    telegramUserId: TEST_IDS.ADMIN_USER_1,
    dedupHash: 's5-await-reboot',
    companyName: 'AwaitingRebootCo',
    roleTitle: 'Cloud Eng',
    channelType: 'GOOGLE_FORM',
    canonicalPayloadJson: JSON.stringify(payload),
  });
  repo.dequeueNext('w-pre-reboot', 60);
  const paths = ws.provisionWorkspace(uuid, payload, 'apply', env.writeCandidateProfile(), { job_uuid: uuid });
  repo.transition({
    jobUuid: uuid,
    fromStatus: CanonicalState.PREPARING,
    toStatus: CanonicalState.RUNNING,
    actor: 'WORKER',
    patch: { workspaceDir: paths.workspaceDir },
  });
  repo.transition({
    jobUuid: uuid,
    fromStatus: CanonicalState.RUNNING,
    toStatus: CanonicalState.AWAITING_INPUT,
    actor: 'WORKER',
    reason: 'Need work authorization confirmation',
    patch: { solverChatId: TEST_IDS.SOLVER_CHAT_ID },
  });

  // Boot recovery preserves AWAITING_INPUT
  const boot = repo.reclaimStaleAndRecoverOnBoot('w-post-reboot', 0);
  assert.equal(boot.resumableAwaitingInput.length, 1);
  assert.equal(boot.resumableAwaitingInput[0].job_uuid, uuid);
  assert.equal(repo.getByUuid(uuid)?.status, CanonicalState.AWAITING_INPUT);

  const solverClient = new TelegramBotClient(
    tg.solverToken,
    createMockTelegramHttpTransport(tg.baseUrl, tg.solverToken)
  );
  const daemon = new WorkerDaemon(db, cfg, new SubprocessAgyAdapter(), solverClient);
  t.after(async () => {
    await daemon.stop();
  });

  await daemon.step();
  const announced = await waitForCondition(
    () =>
      tg.sentMessages.some(
        (m) =>
          m.botRole === 'solver' &&
          m.chat_id === TEST_IDS.SOLVER_CHAT_ID &&
          m.text.includes(uuid.slice(0, 8))
      ),
    1500
  );
  assert.equal(
    announced,
    true,
    'AS-45/AS-59: WorkerDaemon must re-announce surviving AWAITING_INPUT job to Solver on boot'
  );
});

// ============================================================================
// Scenario 6 — Duplicate Telegram update_id Burst & Concurrent catalog rebuild During Archiving
// (AS-55, AS-01 burst)
// ============================================================================

test('[Tier 4][Scenario 6A] AS-01 burst: Duplicate Telegram update_id bursts across polling restarts are idempotent and pruneAgedMessages cleans aged cache', async (t) => {
  installLoopbackOnlyFetchGuard(t);
  const env = createIsolatedE2EEnvironment({ prefix: 't4-s6-updates-' });
  const tg = await startMockTelegramServer();
  t.after(async () => {
    await tg.close();
    closeDatabaseConnection(env.databasePath);
    await env.cleanup();
  });

  const db = env.openDatabase();
  runMigrations(db);
  const repo = new QueueRepository(db);

  // Verify M1 pruneAgedMessages first: aged (>7 days) rows pruned, recent rows preserved
  cacheMessage(db, TEST_IDS.PRIMARY_CHAT_ID, 10, TEST_IDS.ADMIN_USER_1, 'admin1', 'Old job post');
  cacheMessage(db, TEST_IDS.PRIMARY_CHAT_ID, 11, TEST_IDS.ADMIN_USER_1, 'admin1', 'Recent job post');
  db.prepare(
    "UPDATE message_history_cache SET captured_at = datetime('now', '-8 days') WHERE chat_id = ? AND message_id = 10"
  ).run(TEST_IDS.PRIMARY_CHAT_ID);
  const pruned = pruneAgedMessages(db, 7);
  assert.equal(pruned, 1, 'pruneAgedMessages(db, 7) must remove >7 day old cache entries');
  assert.equal(getCachedMessage(db, TEST_IDS.PRIMARY_CHAT_ID, 10), null);
  assert.ok(getCachedMessage(db, TEST_IDS.PRIMARY_CHAT_ID, 11));

  // Verify TelegramPollingLoop handles burst of 10 unique + duplicate update_id replays across restarts
  const pollingMod = await importOptionalModule<{ TelegramPollingLoop: new (...args: unknown[]) => { start?: () => void; stop?: () => Promise<void> } }>(
    'src/telegram/polling.ts'
  );
  assert.equal(
    pollingMod.ok,
    true,
    'CONF-13/AS-01: src/telegram/polling.ts must exist to process Telegram update_id bursts idempotently'
  );

  const cfg = buildTestAppConfig(env, tg);
  const ingestClient = new TelegramBotClient(
    tg.ingestionToken,
    createMockTelegramHttpTransport(tg.baseUrl, tg.ingestionToken)
  );
  const solverClient = new TelegramBotClient(
    tg.solverToken,
    createMockTelegramHttpTransport(tg.baseUrl, tg.solverToken)
  );
  const ingestion = new IngestionService(db, cfg, ingestClient);
  const solver = new SolverService(db, cfg, solverClient);

  const polling1 = new pollingMod.mod.TelegramPollingLoop({
    db,
    config: cfg,
    ingestionService: ingestion,
    solverService: solver,
  });
  t.after(async () => {
    await polling1.stop?.();
  });

  // Push 5 distinct job posts + /applyit replies (update_ids 1001..1010)
  for (let i = 0; i < 5; i++) {
    const parent = buildTelegramMessage({
      messageId: 2000 + i * 2,
      text: [
        `Company: BurstTelegramCo_${i}`,
        'Role: Software Engineer',
        `Apply: https://docs.google.com/forms/d/e/1FAIpQLSfBurst${i}/viewform`,
      ].join('\n'),
    });
    const reply = buildTelegramMessage({
      messageId: 2001 + i * 2,
      text: '/applyit',
      replyToMessage: parent,
    });
    tg.pushUpdate('ingestion', { update_id: 1001 + i * 2, message: parent });
    tg.pushUpdate('ingestion', { update_id: 1002 + i * 2, message: reply });
  }

  polling1.start?.();
  const batchProcessed = await waitForCondition(() => repo.listJobs(20).length === 5, 3500);
  assert.equal(batchProcessed, true, 'All 5 distinct jobs in update burst must enqueue');
  await polling1.stop?.();

  const persistedOffset = repo.getSystemMetadata('telegram_offset_ingestion');
  assert.ok(
    persistedOffset && Number(persistedOffset) >= 1011,
    `Persisted telegram_offset_ingestion must advance >= 1011, got ${persistedOffset}`
  );

  // Replay overlapping duplicate update_ids (1002..1010) across a second polling instance restart
  for (let i = 0; i < 5; i++) {
    const parent = buildTelegramMessage({
      messageId: 2000 + i * 2,
      text: [
        `Company: BurstTelegramCo_${i}`,
        'Role: Software Engineer',
        `Apply: https://docs.google.com/forms/d/e/1FAIpQLSfBurst${i}/viewform`,
      ].join('\n'),
    });
    const reply = buildTelegramMessage({
      messageId: 2001 + i * 2,
      text: '/applyit',
      replyToMessage: parent,
    });
    tg.pushUpdate('ingestion', { update_id: 1001 + i * 2, message: parent });
    tg.pushUpdate('ingestion', { update_id: 1002 + i * 2, message: reply });
  }

  const polling2 = new pollingMod.mod.TelegramPollingLoop({
    db,
    config: cfg,
    ingestionService: ingestion,
    solverService: solver,
  });
  t.after(async () => {
    await polling2.stop?.();
  });
  polling2.start?.();
  await new Promise((r) => setTimeout(r, 200));
  await polling2.stop?.();

  assert.equal(repo.listJobs(20).length, 5, 'AS-01: Duplicate update_id burst must produce zero duplicate jobs');
});

test('[Tier 4][Scenario 6B] AS-55: Concurrent catalog rebuild during active ZipPackager archiving uses atomic temp+rename and produces valid non-corrupted JSON + archives', async (t) => {
  const env = createIsolatedE2EEnvironment({ prefix: 't4-s6-catalog-' });
  t.after(async () => {
    closeDatabaseConnection(env.databasePath);
    await env.cleanup();
  });

  const db = env.openDatabase();
  runMigrations(db);
  const repo = new QueueRepository(db);
  const ws = new WorkspaceManager(env.workspaceRoot);
  const packager = new ZipPackager(db, env.archiveDir);

  // Prepare 6 jobs ready for COMPLETING archival (done sequentially for Queue Concurrency=1,
  // or via packager invocations running alongside rapid concurrent rebuildCatalog + reader bursts)
  const completedJobs: Array<{ jobUuid: string; archivePath: string }> = [];
  const preparedEntries: Array<{ jobUuid: string; paths: ReturnType<WorkspaceManager['provisionWorkspace']>; payload: CanonicalJobPosting }> = [];

  for (let i = 0; i < 6; i++) {
    const jobUuid = crypto.randomUUID();
    const payload = makeSampleCanonicalPayload(jobUuid, `CatalogCo_${i}`, `Role_${i}`);
    repo.enqueue({
      jobUuid,
      telegramChatId: TEST_IDS.PRIMARY_CHAT_ID,
      telegramMessageId: 800 + i,
      telegramUserId: TEST_IDS.ADMIN_USER_1,
      dedupHash: `s6-cat-${i}`,
      companyName: `CatalogCo_${i}`,
      roleTitle: `Role_${i}`,
      channelType: 'GOOGLE_FORM',
      canonicalPayloadJson: JSON.stringify(payload),
    });
    repo.dequeueNext('w-s6', 60);
    const paths = ws.provisionWorkspace(jobUuid, payload, 'apply', env.writeCandidateProfile(), { job_uuid: jobUuid });
    fs.writeFileSync(paths.jdMarkdownPath, `# CatalogCo_${i} JD\n`);
    fs.writeFileSync(paths.verificationScreenshotPath, VALID_MINIMAL_PNG_BUFFER);
    fs.writeFileSync(paths.submissionReceiptPath, VALID_MINIMAL_PNG_BUFFER);
    fs.writeFileSync(paths.stdoutLogPath, `Session log for ${jobUuid}\n`);

    repo.transition({
      jobUuid,
      fromStatus: CanonicalState.PREPARING,
      toStatus: CanonicalState.RUNNING,
      actor: 'WORKER',
      patch: { workspaceDir: paths.workspaceDir },
    });
    repo.setCheckpoint({ jobUuid, checkpointId: `cp-cat-${i}`, solverChatId: TEST_IDS.SOLVER_CHAT_ID });
    repo.authorizeAndStartSubmission({ jobUuid, checkpointId: `cp-cat-${i}`, approvedBy: TEST_IDS.ADMIN_USER_1 });
    repo.confirmSubmissionResult({ jobUuid });

    // Archive first 5 jobs cleanly to populate catalog; hold #6 for concurrent archive+rebuild test
    if (i < 5) {
      const res = await packager.packageAndVerifyArchive(repo.getByUuid(jobUuid)!, paths, payload);
      completedJobs.push({ jobUuid, archivePath: res.archivePath });
    } else {
      preparedEntries.push({ jobUuid, paths, payload });
    }
  }

  // Track atomic rename usage on applied_index.json across both sync and async fs APIs during concurrent rebuildCatalog + ZipPackager + reader loop
  const catalogPath = path.resolve(path.join(env.archiveDir, 'applied_index.json'));
  const pathLikeToResolved = (target: fs.PathLike): string => {
    if (typeof target === 'string') return path.resolve(target);
    if (Buffer.isBuffer(target)) return path.resolve(target.toString('utf8'));
    return path.resolve(target.protocol === 'file:' ? fileURLToPath(target) : target.href);
  };

  let atomicRenameObserved = false;
  const origRenameSync = fs.renameSync;
  const origPromisesRename = fs.promises.rename;
  const recordAtomicCatalogRename = (oldPath: fs.PathLike, newPath: fs.PathLike): void => {
    const resolvedNew = pathLikeToResolved(newPath);
    const resolvedOld = pathLikeToResolved(oldPath);
    if (resolvedNew === catalogPath && resolvedOld !== catalogPath) {
      atomicRenameObserved = true;
    }
  };

  fs.renameSync = ((oldPath: fs.PathLike, newPath: fs.PathLike) => {
    recordAtomicCatalogRename(oldPath, newPath);
    return origRenameSync.call(fs, oldPath, newPath);
  }) as typeof fs.renameSync;

  fs.promises.rename = (async (oldPath: fs.PathLike, newPath: fs.PathLike) => {
    recordAtomicCatalogRename(oldPath, newPath);
    return origPromisesRename.call(fs.promises, oldPath, newPath);
  }) as typeof fs.promises.rename;

  let stopReader = false;
  let readerParseErrors = 0;

  const readerLoop = (async () => {
    while (!stopReader) {
      if (fs.existsSync(catalogPath)) {
        try {
          const raw = fs.readFileSync(catalogPath, 'utf8');
          const parsed = JSON.parse(raw);
          if (!Array.isArray(parsed)) readerParseErrors++;
        } catch {
          readerParseErrors++;
        }
      }
      await new Promise((r) => setTimeout(r, 2));
    }
  })();

  const rebuildBurst = (async () => {
    for (let r = 0; r < 12; r++) {
      await Promise.resolve(rebuildCatalog(db, env.archiveDir));
      await new Promise((rWait) => setTimeout(rWait, 4));
    }
  })();

  const archiveTask = (async () => {
    for (const item of preparedEntries) {
      const res = await packager.packageAndVerifyArchive(repo.getByUuid(item.jobUuid)!, item.paths, item.payload);
      completedJobs.push({ jobUuid: item.jobUuid, archivePath: res.archivePath });
    }
  })();

  try {
    await Promise.all([rebuildBurst, archiveTask]);
  } finally {
    stopReader = true;
    await readerLoop;
    fs.renameSync = origRenameSync;
    fs.promises.rename = origPromisesRename;
  }

  assert.equal(readerParseErrors, 0, 'AS-55: Concurrent readers must never observe partial/corrupted applied_index.json');
  assert.equal(
    atomicRenameObserved,
    true,
    'AS-55/MF-D-01: rebuildCatalog must write applied_index.json atomically via temp file + rename'
  );

  // Final catalog rebuild verifies all 6 archives
  const finalCatalog = rebuildCatalog(db, env.archiveDir);
  assert.equal(finalCatalog.entries.length, 6);
  assert.equal(
    finalCatalog.entries.every((e) => e.verified === true),
    true,
    'All 6 archived jobs must pass SHA-256 verification in final catalog'
  );
  for (const c of completedJobs) {
    assert.ok(fs.existsSync(c.archivePath));
    const names = parseZipEntryNames(fs.readFileSync(c.archivePath));
    assert.ok(names.length > 0);
  }
});
