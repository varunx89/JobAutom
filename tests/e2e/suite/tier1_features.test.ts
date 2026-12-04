import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import {
  createIsolatedE2EEnvironment,
  importOptionalModule,
  REPO_ROOT,
  requireModuleExport,
  type IsolatedE2EEnvironment,
} from '../../fixtures/e2eHarness.ts';
import {
  startMockTelegramServer,
  type MockTelegramServer,
} from '../../fixtures/mockTelegramServer.ts';
import {
  startMockAgenticLeafServer,
  type MockAgenticLeafServer,
} from '../../fixtures/mockAgenticLeafServer.ts';
import {
  startMockBrowserCdpServer,
  type MockBrowserCdpServer,
} from '../../fixtures/mockBrowserCdpServer.ts';
import {
  startMockRedirectAndTelemetryServer,
  type MockRedirectAndTelemetryServer,
} from '../../fixtures/mockRedirectAndTelemetryServer.ts';
import {
  getAgyFixtureBinPath,
  writeAgyScenarioConfig,
} from '../../fixtures/agySubprocessFixture.ts';
import {
  isValidPngBuffer,
  validLatexZip,
  validPdf,
} from '../../fixtures/attachmentGenerator.ts';
import {
  buildTelegramMessage,
  createForwardedJobMessage,
  createJobAutomConfig,
  createSyntheticCandidateProfile,
  createTextLinkJobMessage,
  JD_CORPUS,
  TEST_IDS,
} from '../../fixtures/jobAndProfileFixtures.ts';

import { getDatabaseConnection, closeDatabaseConnection } from '../../../src/db/connection.ts';
import { runMigrations } from '../../../src/db/migrations.ts';
import { QueueRepository } from '../../../src/db/queueRepo.ts';
import { getCachedMessage } from '../../../src/db/messageCacheRepo.ts';
import { CanonicalState } from '../../../src/domain/states.ts';
import { computeDedupHash } from '../../../src/domain/payload.ts';
import { verifyFactualIntegrity } from '../../../src/domain/candidate.ts';
import { loadConfig } from '../../../src/config/env.ts';
import { IngestionService } from '../../../src/telegram/ingestionService.ts';
import { SolverService } from '../../../src/telegram/solverService.ts';
import {
  assembleCanonicalJobPosting,
  disambiguateJobPost,
  parseApplyitCommand,
} from '../../../src/telegram/parser.ts';
import { stageAttachment } from '../../../src/telegram/attachmentVault.ts';
import { WorkerDaemon } from '../../../src/worker/workerDaemon.ts';
import { routeApplicationChannel } from '../../../src/adapters/skills/channelRouter.ts';
import { ResourceTelemetryProvider } from '../../../src/adapters/telemetry/resourceTelemetry.ts';
import { ZipPackager } from '../../../src/archiver/zipPackager.ts';
import { rebuildCatalog } from '../../../src/archiver/catalogRebuild.ts';
import { runCli } from '../../../src/cli/index.ts';

async function waitFor(
  predicate: () => boolean | Promise<boolean>,
  timeoutMs = 2500,
  intervalMs = 25,
  label = 'condition'
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  assert.fail(`Timed out after ${timeoutMs}ms waiting for ${label}`);
}

function withSavedEnv(t: TestContext, overrides: Record<string, string | undefined>): void {
  const previous = new Map<string, string | undefined>();
  for (const [k, v] of Object.entries(overrides)) {
    previous.set(k, process.env[k]);
    if (v === undefined) {
      delete process.env[k];
    } else {
      process.env[k] = v;
    }
  }
  t.after(() => {
    for (const [k, v] of previous.entries()) {
      if (v === undefined) {
        delete process.env[k];
      } else {
        process.env[k] = v;
      }
    }
  });
}

function installLoopbackFetchGuard(t: TestContext, allowedPorts: Set<number>): void {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const rawUrl =
      typeof input === 'string'
        ? input
        : input instanceof URL
          ? input.toString()
          : input.url;
    let parsed: URL;
    try {
      parsed = new URL(rawUrl);
    } catch {
      throw new Error(`Fetch guard blocked malformed URL: ${rawUrl}`);
    }
    const isLoopback = parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost';
    const port = Number(parsed.port || (parsed.protocol === 'https:' ? 443 : 80));
    if (!isLoopback || !allowedPorts.has(port)) {
      throw new Error(
        `Contract violation: code attempted unconfigured/external HTTP fetch to ${rawUrl} instead of local test double`
      );
    }
    return originalFetch(input, init);
  }) as typeof fetch;

  t.after(() => {
    globalThis.fetch = originalFetch;
  });
}

interface ParsedZipEntry {
  name: string;
  data: Buffer;
  compressionMethod: number;
  crc32: number;
}

function parseZipEntries(zipBuffer: Buffer): Map<string, ParsedZipEntry> {
  let eocdOffset = -1;
  for (let i = zipBuffer.length - 22; i >= Math.max(0, zipBuffer.length - 65557); i--) {
    if (zipBuffer.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  assert.ok(eocdOffset !== -1, 'Archive must contain a valid ZIP EOCD record');

  const totalEntries = zipBuffer.readUInt16LE(eocdOffset + 10);
  const centralOffset = zipBuffer.readUInt32LE(eocdOffset + 16);
  const entries = new Map<string, ParsedZipEntry>();

  let cursor = centralOffset;
  for (let idx = 0; idx < totalEntries; idx++) {
    assert.equal(zipBuffer.readUInt32LE(cursor), 0x02014b50, 'Invalid central directory signature');
    const method = zipBuffer.readUInt16LE(cursor + 10);
    const crc = zipBuffer.readUInt32LE(cursor + 16);
    const compSize = zipBuffer.readUInt32LE(cursor + 20);
    const nameLen = zipBuffer.readUInt16LE(cursor + 28);
    const extraLen = zipBuffer.readUInt16LE(cursor + 30);
    const commentLen = zipBuffer.readUInt16LE(cursor + 32);
    const localOffset = zipBuffer.readUInt32LE(cursor + 42);

    const name = zipBuffer.subarray(cursor + 46, cursor + 46 + nameLen).toString('utf8');
    cursor += 46 + nameLen + extraLen + commentLen;

    assert.equal(zipBuffer.readUInt32LE(localOffset), 0x04034b50, `Invalid local header for ${name}`);
    const localNameLen = zipBuffer.readUInt16LE(localOffset + 26);
    const localExtraLen = zipBuffer.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + localNameLen + localExtraLen;
    const rawSlice = zipBuffer.subarray(dataStart, dataStart + compSize);
    const data = method === 8 ? zlib.inflateRawSync(rawSlice) : Buffer.from(rawSlice);

    assert.equal(zlib.crc32(data) >>> 0, crc >>> 0, `CRC32 mismatch for ZIP entry ${name}`);
    entries.set(name, { name, data, compressionMethod: method, crc32: crc >>> 0 });
  }

  return entries;
}

async function setupTier1Env(
  t: TestContext,
  opts: {
    withTelegram?: boolean;
    withBrowser?: boolean;
    withAgenticLeaf?: boolean;
    withRedirect?: boolean;
  } = {}
): Promise<{
  env: IsolatedE2EEnvironment;
  telegram?: MockTelegramServer;
  browser?: MockBrowserCdpServer;
  leaf?: MockAgenticLeafServer;
  redirect?: MockRedirectAndTelemetryServer;
  allowedPorts: Set<number>;
}> {
  const env = createIsolatedE2EEnvironment({ prefix: 't1-' });
  const allowedPorts = new Set<number>();
  let telegram: MockTelegramServer | undefined;
  let browser: MockBrowserCdpServer | undefined;
  let leaf: MockAgenticLeafServer | undefined;
  let redirect: MockRedirectAndTelemetryServer | undefined;

  if (opts.withTelegram) {
    telegram = await startMockTelegramServer();
    allowedPorts.add(telegram.port);
    env.registerCleanup(() => telegram!.close());
  }
  if (opts.withBrowser) {
    browser = await startMockBrowserCdpServer();
    allowedPorts.add(browser.port);
    env.registerCleanup(() => browser!.close());
  }
  if (opts.withAgenticLeaf) {
    leaf = await startMockAgenticLeafServer();
    allowedPorts.add(leaf.port);
    env.registerCleanup(() => leaf!.close());
  }
  if (opts.withRedirect) {
    redirect = await startMockRedirectAndTelemetryServer();
    allowedPorts.add(redirect.port);
    env.registerCleanup(() => redirect!.close());
  }

  t.after(async () => {
    closeDatabaseConnection(env.databasePath);
    await env.cleanup();
  });

  installLoopbackFetchGuard(t, allowedPorts);

  return { env, telegram, browser, leaf, redirect, allowedPorts };
}

async function captureConsole<T>(fn: () => Promise<T> | T): Promise<{ result: T; stdout: string; stderr: string }> {
  const out: string[] = [];
  const err: string[] = [];
  const origLog = console.log;
  const origErr = console.error;
  console.log = (...args: unknown[]) => out.push(args.map(String).join(' '));
  console.error = (...args: unknown[]) => err.push(args.map(String).join(' '));
  try {
    const result = await fn();
    return { result, stdout: out.join('\n'), stderr: err.join('\n') };
  } finally {
    console.log = origLog;
    console.error = origErr;
  }
}

// ============================================================================
// 1. FULL PIPELINE (GOOGLE FORM E2E — SIMULATED CONTRACT TEST)
// ============================================================================

test('[Tier 1][Simulated] T1-E2E-01 Full Google Form E2E pipeline: polling, subprocess agy, ticket edit, HITL inline approve, SUBMITTING, archive & cleanup (R1-33, R1-36, R1-54, R1-61..63, CONF-01/02/08)', async (t) => {
  const { env, telegram, browser, leaf } = await setupTier1Env(t, {
    withTelegram: true,
    withBrowser: true,
    withAgenticLeaf: true,
  });

  const cfgOverrides = {
    telegramApiBaseUrl: telegram!.baseUrl,
    agyExecutablePath: getAgyFixtureBinPath(),
    agyLaunchAdapter: 'subprocess' as const,
    agenticleafEndpoint: leaf!.baseUrl,
    browserCdpEndpoint: browser!.baseUrl,
    strictSubmissionBoundary: true,
  };
  env.writeConfig(cfgOverrides);
  const profile = env.writeCandidateProfile();

  withSavedEnv(t, {
    JOBAUTOM_ROOT: env.rootDir,
    JOBAUTOM_DATA_DIR: env.dataDir,
    JOBAUTOM_WORKSPACE_ROOT: env.workspaceRoot,
    JOBAUTOM_ARCHIVE_DIR: env.archiveDir,
    JOBAUTOM_RESUMES_DIR: env.resumesDir,
    JOBAUTOM_CONFIG_DIR: env.configDir,
    JOBAUTOM_DATABASE_PATH: env.databasePath,
    TELEGRAM_API_BASE_URL: telegram!.baseUrl,
    TELEGRAM_INGESTION_BOT_TOKEN: TEST_IDS.INGESTION_TOKEN,
    TELEGRAM_SOLVER_BOT_TOKEN: TEST_IDS.SOLVER_TOKEN,
    TELEGRAM_PRIMARY_CHAT_ID: String(TEST_IDS.PRIMARY_CHAT_ID),
    TELEGRAM_SOLVER_CHAT_ID: String(TEST_IDS.SOLVER_CHAT_ID),
    ADMIN_USER_IDS: JSON.stringify([TEST_IDS.ADMIN_USER_1, TEST_IDS.ADMIN_USER_2]),
    MASTER_ADMIN_USER_IDS: JSON.stringify([TEST_IDS.MASTER_ADMIN_USER]),
    ANTIGRAVITY_CLI_PATH: getAgyFixtureBinPath(),
    AGY_LAUNCH_ADAPTER: 'subprocess',
    AGENTICLEAF_ENDPOINT: leaf!.baseUrl,
    BROWSER_CDP_ENDPOINT: browser!.baseUrl,
  });

  const db = env.trackDatabase(getDatabaseConnection(env.databasePath));
  runMigrations(db);
  const repo = new QueueRepository(db);

  const pollingMod = await importOptionalModule<{ TelegramPollingLoop: new (...args: any[]) => any }>(
    'src/telegram/polling.ts'
  );
  assert.equal(pollingMod.ok, true, 'CONF-13/R2: src/telegram/polling.ts must exist for Telegram Bot API long polling');

  const config = loadConfig({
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
      apiBaseUrl: telegram!.baseUrl,
      ingestionBotToken: TEST_IDS.INGESTION_TOKEN,
      solverBotToken: TEST_IDS.SOLVER_TOKEN,
      primaryChatId: TEST_IDS.PRIMARY_CHAT_ID,
      solverChatId: TEST_IDS.SOLVER_CHAT_ID,
      adminUserIds: [TEST_IDS.ADMIN_USER_1, TEST_IDS.ADMIN_USER_2],
      masterAdminUserIds: [TEST_IDS.MASTER_ADMIN_USER],
    } as any,
    agy: {
      executablePath: getAgyFixtureBinPath(),
      launchAdapter: 'subprocess',
      defaultModel: 'inherit',
      sessionTimeoutSec: 30,
      submitTimeoutSec: 30,
      strictSubmissionBoundary: true,
      extraFlags: [],
    } as any,
    skills: {
      agenticleafEndpoint: leaf!.baseUrl,
      browserCdpEndpoint: browser!.baseUrl,
      compilerBinPath: 'tectonic',
      maxRepairCycles: 2,
      gformsInjectionDefenseLevel: 'strict',
    },
    telemetry: {
      provider: 'os_module',
      minFreeRamMb: 64,
      maxWorkerRssMb: 1024,
      maxSocTempCelsius: 75,
      sensorsSupported: false,
    },
  });

  const worker = new WorkerDaemon(db, config);
  t.after(async () => {
    await worker.stop();
  });

  const ingestion = new IngestionService(db, config);
  const solver = new SolverService(db, config, undefined, worker);
  solver.setWorkerDaemon(worker);

  const polling = new pollingMod.mod.TelegramPollingLoop({
    db,
    config,
    ingestionService: ingestion,
    solverService: solver,
  });
  t.after(async () => {
    await polling.stop?.();
  });

  polling.start?.();

  // Push parent job posting + /applyit reply into Ingestion bot updates
  const parentMsg = buildTelegramMessage({
    messageId: 101,
    chatId: TEST_IDS.PRIMARY_CHAT_ID,
    userId: TEST_IDS.ADMIN_USER_1,
    text: JD_CORPUS.GOOGLE_FORM,
  });
  telegram!.pushUpdate('ingestion', { message: parentMsg });
  telegram!.pushUpdate('ingestion', {
    message: buildTelegramMessage({
      messageId: 102,
      chatId: TEST_IDS.PRIMARY_CHAT_ID,
      userId: TEST_IDS.ADMIN_USER_1,
      text: '/applyit -- Highlight TypeScript queue experience',
      replyToMessage: parentMsg,
    }),
  });

  await waitFor(
    () => {
      const jobs = repo.listJobs(10);
      return jobs.length === 1 && Boolean(jobs[0].ticket_message_id);
    },
    2500,
    25,
    'job enqueued and ticket_message_id persisted via TelegramPollingLoop'
  );
  const enqueued = repo.listJobs(10)[0];
  assert.equal(enqueued.status, CanonicalState.QUEUED);
  assert.ok(enqueued.ticket_message_id, 'ticket_message_id must be persisted upon enqueue');

  // Pre-seed agy fixture scenario inside expected workspace directory
  const wsDir = path.join(env.workspaceRoot, enqueued.job_uuid);
  writeAgyScenarioConfig(wsDir, { scenario: 'HAPPY_CHECKPOINT_AND_SUBMIT' });

  worker.start(50);

  await waitFor(
    () => repo.getByUuid(enqueued.job_uuid)?.status === CanonicalState.PAUSED_WAITING_VERIFICATION,
    3000,
    25,
    'PAUSED_WAITING_VERIFICATION checkpoint'
  );

  // R1-33: Candidate profile inside workspace must be the real synthetic profile, NEVER hardcoded Varun Sharma
  const wsProfilePath = path.join(wsDir, 'input', 'candidate_profile.json');
  assert.ok(fs.existsSync(wsProfilePath), 'workspace input/candidate_profile.json must exist');
  const wsProfile = JSON.parse(fs.readFileSync(wsProfilePath, 'utf8'));
  assert.equal(wsProfile.factual_identity.full_legal_name, profile.factual_identity.full_legal_name);
  assert.notEqual(wsProfile.factual_identity.full_legal_name, 'Varun Sharma');

  // R1-36: Ingestion Bot edited ticket_message_id on [[JOB_PROGRESS:...]]
  const ticketMsg = telegram!.sentMessages.find(
    (m) => m.botRole === 'ingestion' && m.message_id === enqueued.ticket_message_id
  );
  assert.ok(ticketMsg, 'Ingestion ticket message must exist on mock Telegram server');
  assert.ok(
    ticketMsg.edits.length > 0,
    'R1-36: Ingestion Bot must edit ticket_message_id in-place on [[JOB_PROGRESS:...]] using ingestionToken'
  );

  // Valid PNG screenshot & pre-submission summary sent to Solver group with inline keyboard
  const solverPhoto = telegram!.sentPhotos.find(
    (p) => p.botRole === 'solver' && p.chat_id === TEST_IDS.SOLVER_CHAT_ID
  );
  assert.ok(solverPhoto, 'Solver bot must send verification photo to SOLVER_CHAT_ID');
  assert.ok(isValidPngBuffer(solverPhoto.photoBytes), 'Solver verification photo must be a valid PNG');
  assert.ok(solverPhoto.caption.length <= 1024, 'Telegram sendPhoto caption must be <= 1024 chars');
  const markup = solverPhoto.reply_markup as { inline_keyboard?: Array<Array<{ text: string; callback_data?: string }>> };
  assert.ok(Array.isArray(markup?.inline_keyboard), 'Solver card must include inline_keyboard');
  const approveBtn = markup!.inline_keyboard!.flat().find((b) => b.text.includes('Authorize'));
  assert.ok(approveBtn?.callback_data, 'Solver card must include Authorize inline button with callback_data');

  // R1-54: Simulate admin clicking ✅ Authorize inline button -> callback_query
  const cbId = 'cb_approve_e2e_1';
  telegram!.pushUpdate('solver', {
    callback_query: {
      id: cbId,
      from: { id: TEST_IDS.ADMIN_USER_1, is_bot: false, first_name: 'LeadAdmin', username: 'lead_admin' },
      message: {
        message_id: solverPhoto.message_id,
        chat: { id: TEST_IDS.SOLVER_CHAT_ID, type: 'supergroup' },
        date: Math.floor(Date.now() / 1000),
      },
      data: approveBtn.callback_data,
    },
  });

  await waitFor(
    () => repo.getByUuid(enqueued.job_uuid)?.status === CanonicalState.DONE,
    3000,
    25,
    'DONE terminal state after inline Authorize callback'
  );

  assert.ok(
    telegram!.answeredCallbacks.some((c) => c.callback_query_id === cbId && c.botRole === 'solver'),
    'Solver polling loop must call answerCallbackQuery for inline button click'
  );

  const doneJob = repo.getByUuid(enqueued.job_uuid)!;
  assert.ok(doneJob.submission_intent_at, 'CONF-02: submission_intent_at must be recorded');
  assert.ok(doneJob.submission_confirmed_at, 'CONF-02: submission_confirmed_at must be recorded');
  assert.ok(doneJob.archive_path && fs.existsSync(doneJob.archive_path), 'Archive ZIP must exist on disk');
  assert.ok(doneJob.archive_sha256?.startsWith('sha256:'), 'archive_sha256 must be recorded');

  // R1-61: File permissions 0600 and internal root folder prefix
  const stat = fs.statSync(doneJob.archive_path!);
  assert.equal(stat.mode & 0o777, 0o600, 'R1-61: Archive ZIP permissions must be 0600');

  const zipBuf = fs.readFileSync(doneJob.archive_path!);
  const zipEntries = parseZipEntries(zipBuf);
  const expectedPrefix = path.basename(doneJob.archive_path!, '.zip') + '/';
  for (const entryName of zipEntries.keys()) {
    assert.ok(
      entryName.startsWith(expectedPrefix),
      `CONF-08/R1-61: Entry "${entryName}" must reside inside root prefix "${expectedPrefix}"`
    );
  }

  // R1-63: Truthful manifest & logs
  const manifestEntry = zipEntries.get(`${expectedPrefix}manifest.json`);
  assert.ok(manifestEntry, 'manifest.json must exist inside archive root folder');
  const manifest = JSON.parse(manifestEntry.data.toString('utf8'));
  assert.equal(manifest.governance_and_approval.solver_chat_id, TEST_IDS.SOLVER_CHAT_ID);
  assert.ok(
    typeof manifest.processing_duration_seconds === 'number' &&
      Number.isFinite(manifest.processing_duration_seconds) &&
      manifest.processing_duration_seconds >= 0,
    'manifest processing_duration_seconds must be a finite non-negative number'
  );
  assert.ok(Array.isArray(manifest.execution_environment.skills_invoked), 'manifest must record skills_invoked');

  assert.ok(zipEntries.has(`${expectedPrefix}logs/session_output.log`), 'logs/session_output.log must exist');
  assert.ok(zipEntries.has(`${expectedPrefix}logs/event_trace.jsonl`), 'logs/event_trace.jsonl must exist');
  assert.ok(zipEntries.has(`${expectedPrefix}logs/agy_stderr.log`), 'logs/agy_stderr.log must exist');

  // R1-62: Workspace cleaned up & catalog + submission_ledger updated
  assert.equal(fs.existsSync(wsDir), false, 'R1-62: Workspace directory must be pruned after DONE archival');
  const indexPath = path.join(env.archiveDir, 'applied_index.json');
  assert.ok(fs.existsSync(indexPath), 'applied_index.json must be updated on DONE');
  const catalog = JSON.parse(fs.readFileSync(indexPath, 'utf8'));
  assert.ok(catalog.some((e: { job_uuid: string }) => e.job_uuid === doneJob.job_uuid));

  const ledgerRow = db.prepare('SELECT * FROM submission_ledger WHERE job_uuid = ?').get(doneJob.job_uuid) as Record<string, unknown> | undefined;
  assert.ok(ledgerRow, 'submission_ledger must contain confirmed submission record');
  assert.equal(repo.getActiveJob(), null, 'Queue lock must be released after DONE');
});

test('[Tier 1][Simulated] T1-E2E-02 TelegramPollingLoop durable offset persistence & duplicate update_id protection (AS-01, CONF-13)', async (t) => {
  const { env, telegram } = await setupTier1Env(t, { withTelegram: true });
  const db = env.trackDatabase(getDatabaseConnection(env.databasePath));
  runMigrations(db);
  const repo = new QueueRepository(db);

  const pollingMod = await importOptionalModule<{ TelegramPollingLoop: new (...args: any[]) => any }>(
    'src/telegram/polling.ts'
  );
  assert.equal(pollingMod.ok, true, 'src/telegram/polling.ts must exist');

  const config = loadConfig({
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
      apiBaseUrl: telegram!.baseUrl,
      ingestionBotToken: TEST_IDS.INGESTION_TOKEN,
      solverBotToken: TEST_IDS.SOLVER_TOKEN,
      primaryChatId: TEST_IDS.PRIMARY_CHAT_ID,
      solverChatId: TEST_IDS.SOLVER_CHAT_ID,
      adminUserIds: [TEST_IDS.ADMIN_USER_1],
      masterAdminUserIds: [TEST_IDS.MASTER_ADMIN_USER],
    } as any,
  });

  const ingestion = new IngestionService(db, config);
  const solver = new SolverService(db, config);

  const polling1 = new pollingMod.mod.TelegramPollingLoop({ db, config, ingestionService: ingestion, solverService: solver });
  t.after(async () => { await polling1.stop?.(); });

  const parent = buildTelegramMessage({
    messageId: 201,
    chatId: TEST_IDS.PRIMARY_CHAT_ID,
    userId: TEST_IDS.ADMIN_USER_1,
    text: JD_CORPUS.GOOGLE_FORM,
  });
  const reply = buildTelegramMessage({
    messageId: 202,
    chatId: TEST_IDS.PRIMARY_CHAT_ID,
    userId: TEST_IDS.ADMIN_USER_1,
    text: '/applyit',
    replyToMessage: parent,
  });

  const updateId1 = telegram!.pushUpdate('ingestion', { update_id: 500, message: parent });
  const updateId2 = telegram!.pushUpdate('ingestion', { update_id: 501, message: reply });
  assert.equal(updateId1, 500);
  assert.equal(updateId2, 501);

  polling1.start?.();
  await waitFor(() => repo.listJobs(10).length === 1, 2000, 25, 'first polling loop processes update 501');
  await polling1.stop?.();

  const offsetRow = db
    .prepare("SELECT value FROM system_metadata WHERE key = 'telegram_offset_ingestion'")
    .get() as { value: string } | undefined;
  assert.ok(offsetRow && Number(offsetRow.value) >= 502, 'Durable ingestion offset >= 502 must persist in system_metadata');

  // Re-push duplicate update_id 501 (simulating unconfirmed delivery before restart)
  telegram!.pushUpdate('ingestion', { update_id: 501, message: reply });
  const polling2 = new pollingMod.mod.TelegramPollingLoop({ db, config, ingestionService: ingestion, solverService: solver });
  t.after(async () => { await polling2.stop?.(); });
  polling2.start?.();
  await new Promise((r) => setTimeout(r, 150));

  assert.equal(repo.listJobs(10).length, 1, 'Duplicate update_id must not re-enqueue or produce duplicate messages');

  // Route edited_message update via TelegramPollingLoop -> IngestionService -> message_history_cache
  const editedText = `${JD_CORPUS.GOOGLE_FORM}\nEdited Note: Remote OK`;
  telegram!.pushUpdate('ingestion', {
    update_id: 502,
    edited_message: {
      ...parent,
      text: editedText,
      edit_date: Math.floor(Date.now() / 1000),
    },
  });
  await waitFor(
    () => Boolean(getCachedMessage(db, TEST_IDS.PRIMARY_CHAT_ID, 201)?.message_text.includes('Edited Note: Remote OK')),
    2000,
    25,
    'edited_message update routed to IngestionService and updated in message_history_cache'
  );
  await polling2.stop?.();

  const cachedEdited = getCachedMessage(db, TEST_IDS.PRIMARY_CHAT_ID, 201);
  assert.ok(cachedEdited, 'Edited parent message must exist in message_history_cache');
  assert.equal(cachedEdited.original_message_text, JD_CORPUS.GOOGLE_FORM, 'Original pre-edit text must be preserved');
  assert.ok(cachedEdited.edited_at, 'edited_at timestamp must be recorded on edited_message update');
  assert.equal(repo.listJobs(10).length, 1, 'Editing parent post must not duplicate-enqueue a job');
});

test('[Tier 1][Simulated] T1-E2E-03 Worker AWAITING_INPUT -> Solver /resolve -> re-checkpoint -> approval (R1-38, AS-42)', async (t) => {
  const { env, telegram } = await setupTier1Env(t, { withTelegram: true });
  env.writeConfig({
    telegramApiBaseUrl: telegram!.baseUrl,
    agyExecutablePath: getAgyFixtureBinPath(),
    agyLaunchAdapter: 'subprocess',
  });
  env.writeCandidateProfile();

  const db = env.trackDatabase(getDatabaseConnection(env.databasePath));
  runMigrations(db);
  const repo = new QueueRepository(db);

  const config = loadConfig({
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
      apiBaseUrl: telegram!.baseUrl,
      ingestionBotToken: TEST_IDS.INGESTION_TOKEN,
      solverBotToken: TEST_IDS.SOLVER_TOKEN,
      primaryChatId: TEST_IDS.PRIMARY_CHAT_ID,
      solverChatId: TEST_IDS.SOLVER_CHAT_ID,
      adminUserIds: [TEST_IDS.ADMIN_USER_1],
      masterAdminUserIds: [TEST_IDS.MASTER_ADMIN_USER],
    } as any,
    agy: {
      executablePath: getAgyFixtureBinPath(),
      launchAdapter: 'subprocess',
      defaultModel: 'inherit',
      sessionTimeoutSec: 30,
      submitTimeoutSec: 30,
      strictSubmissionBoundary: true,
      extraFlags: [],
    } as any,
    telemetry: {
      provider: 'os_module',
      minFreeRamMb: 64,
      maxWorkerRssMb: 1024,
      maxSocTempCelsius: 75,
      sensorsSupported: false,
    },
  });

  const jobUuid = crypto.randomUUID();
  const payload = {
    job_uuid: jobUuid,
    company_name: 'Deccan Robotics',
    role_title: 'Software Engineer Intern',
    channel_type: 'GOOGLE_FORM',
    application_target: { web_url: 'https://docs.google.com/forms/d/e/1FAIpQLSfTest/viewform' },
    provenance: {
      telegram_chat_id: TEST_IDS.PRIMARY_CHAT_ID,
      telegram_message_id: 301,
      captured_at: new Date().toISOString(),
    },
  };
  repo.enqueue({
    jobUuid,
    telegramChatId: TEST_IDS.PRIMARY_CHAT_ID,
    telegramMessageId: 302,
    telegramUserId: TEST_IDS.ADMIN_USER_1,
    dedupHash: 'dedup_await_input_' + jobUuid,
    companyName: payload.company_name,
    roleTitle: payload.role_title,
    applicationUrl: payload.application_target.web_url,
    channelType: payload.channel_type,
    canonicalPayloadJson: JSON.stringify(payload),
    rawJobPostText: JD_CORPUS.GOOGLE_FORM,
  });

  const wsDir = path.join(env.workspaceRoot, jobUuid);
  writeAgyScenarioConfig(wsDir, { scenario: 'AWAITING_INPUT_THEN_RESOLVE' });

  const worker = new WorkerDaemon(db, config);
  t.after(async () => { await worker.stop(); });
  const solver = new SolverService(db, config, undefined, worker);
  solver.setWorkerDaemon(worker);

  worker.start(50);

  await waitFor(
    () => repo.getByUuid(jobUuid)?.status === CanonicalState.AWAITING_INPUT,
    2500,
    25,
    'AWAITING_INPUT state'
  );

  // Admin replies /resolve with guidance
  const resolveRes = await solver.handleSolverMessage(
    buildTelegramMessage({
      messageId: 901,
      chatId: TEST_IDS.SOLVER_CHAT_ID,
      userId: TEST_IDS.ADMIN_USER_1,
      text: `/resolve #JOB-${jobUuid.slice(0, 8)} Authorized to work in India, 0 days notice`,
    }) as any
  );
  assert.equal(resolveRes.success, true);

  await waitFor(
    () => repo.getByUuid(jobUuid)?.status === CanonicalState.PAUSED_WAITING_VERIFICATION,
    2500,
    25,
    're-checkpoint after /resolve guidance'
  );

  const summaryPath = path.join(wsDir, 'artifacts', 'pre_submission_summary.json');
  const summary = JSON.parse(fs.readFileSync(summaryPath, 'utf8'));
  assert.ok(
    String(summary.resolved_guidance ?? '').includes('Authorized to work in India'),
    'Worker must forward /resolve instructions to active agent stdin'
  );
});

test('[Tier 1][Simulated] T1-E2E-03b Single-turn -p exit -> /resolve resume (--conversation + agyDir) -> /done -> DONE + rollback guard', async (t) => {
  const { env, telegram } = await setupTier1Env(t, { withTelegram: true });
  env.writeConfig({
    telegramApiBaseUrl: telegram!.baseUrl,
    agyExecutablePath: getAgyFixtureBinPath(),
    agyLaunchAdapter: 'subprocess',
  });
  env.writeCandidateProfile();

  const db = env.trackDatabase(getDatabaseConnection(env.databasePath));
  runMigrations(db);
  const repo = new QueueRepository(db);

  const config = loadConfig({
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
      apiBaseUrl: telegram!.baseUrl,
      ingestionBotToken: TEST_IDS.INGESTION_TOKEN,
      solverBotToken: TEST_IDS.SOLVER_TOKEN,
      primaryChatId: TEST_IDS.PRIMARY_CHAT_ID,
      solverChatId: TEST_IDS.SOLVER_CHAT_ID,
      adminUserIds: [TEST_IDS.ADMIN_USER_1],
      masterAdminUserIds: [TEST_IDS.MASTER_ADMIN_USER],
    } as any,
    agy: {
      executablePath: getAgyFixtureBinPath(),
      launchAdapter: 'subprocess',
      defaultModel: 'inherit',
      sessionTimeoutSec: 30,
      submitTimeoutSec: 30,
      strictSubmissionBoundary: true,
      extraFlags: [],
    } as any,
    telemetry: {
      provider: 'os_module',
      minFreeRamMb: 64,
      maxWorkerRssMb: 1024,
      maxSocTempCelsius: 75,
      sensorsSupported: false,
    },
  });

  const jobUuid = crypto.randomUUID();
  const payload = {
    job_uuid: jobUuid,
    company_name: 'Amazon Referral Co',
    role_title: 'Software Engineer',
    channel_type: 'GOOGLE_FORM',
    application_target: { web_url: 'https://docs.google.com/forms/d/e/1FAIpQLSfSingleTurn/viewform' },
    provenance: {
      telegram_chat_id: TEST_IDS.PRIMARY_CHAT_ID,
      telegram_message_id: 311,
      captured_at: new Date().toISOString(),
    },
  };
  repo.enqueue({
    jobUuid,
    telegramChatId: TEST_IDS.PRIMARY_CHAT_ID,
    telegramMessageId: 312,
    telegramUserId: TEST_IDS.ADMIN_USER_1,
    dedupHash: 'dedup_single_turn_' + jobUuid,
    companyName: payload.company_name,
    roleTitle: payload.role_title,
    applicationUrl: payload.application_target.web_url,
    channelType: payload.channel_type,
    canonicalPayloadJson: JSON.stringify(payload),
    rawJobPostText: JD_CORPUS.GOOGLE_FORM,
  });

  const wsDir = path.join(env.workspaceRoot, jobUuid);
  writeAgyScenarioConfig(wsDir, { scenario: 'SINGLE_TURN_EXIT_AWAITING_INPUT_THEN_RESOLVE' });

  const worker = new WorkerDaemon(db, config);
  t.after(async () => { await worker.stop(); });
  const solver = new SolverService(db, config, undefined, worker);
  solver.setWorkerDaemon(worker);

  // Fast 25ms loop to aggressively stress-test step() vs /resolve race safety
  worker.start(25);

  await waitFor(
    () => repo.getByUuid(jobUuid)?.status === CanonicalState.AWAITING_INPUT,
    6000,
    25,
    'single-turn AWAITING_INPUT state'
  );

  // Brief wait to ensure Turn 1 subprocess fully exited (isAlive=false)
  await new Promise((r) => setTimeout(r, 100));

  const resolveRes = await solver.handleSolverMessage(
    buildTelegramMessage({
      messageId: 911,
      chatId: TEST_IDS.SOLVER_CHAT_ID,
      userId: TEST_IDS.ADMIN_USER_1,
      text: `/resolve #JOB-${jobUuid.slice(0, 8)} Drive link https://drive.google.com/file/d/abc/view`,
    }) as any
  );
  assert.equal(resolveRes.success, true);

  try {
    await waitFor(
      () => repo.getByUuid(jobUuid)?.status === CanonicalState.PAUSED_WAITING_VERIFICATION,
      8000,
      25,
      'single-turn re-checkpoint after /resolve'
    );
  } catch (err: any) {
    const row = repo.getByUuid(jobUuid);
    const stderrLog = fs.existsSync(path.join(wsDir, 'logs', 'agy_stderr.log'))
      ? fs.readFileSync(path.join(wsDir, 'logs', 'agy_stderr.log'), 'utf8')
      : '';
    const stdoutLog = fs.existsSync(path.join(wsDir, 'logs', 'agy_stdout.log'))
      ? fs.readFileSync(path.join(wsDir, 'logs', 'agy_stdout.log'), 'utf8')
      : '';
    throw new Error(
      `${err?.message} | dbStatus=${row?.status} retry=${row?.retry_count} err=${row?.error_reason} stderr=${stderrLog} stdout=${stdoutLog.slice(-400)}`
    );
  }

  const summaryPath = path.join(wsDir, 'artifacts', 'pre_submission_summary.json');
  const summary = JSON.parse(fs.readFileSync(summaryPath, 'utf8'));
  assert.match(String(summary.resolved_guidance ?? ''), /drive\.google\.com/);
  assert.equal(summary.resumed_conv_id, 'conv-fixture-singleturn-001');

  await new Promise((r) => setTimeout(r, 100));

  const doneRes = await solver.handleSolverMessage(
    buildTelegramMessage({
      messageId: 912,
      chatId: TEST_IDS.SOLVER_CHAT_ID,
      userId: TEST_IDS.ADMIN_USER_1,
      text: `/done #JOB-${jobUuid.slice(0, 8)}`,
    }) as any
  );
  assert.equal(doneRes.success, true);

  await waitFor(
    () => repo.getByUuid(jobUuid)?.status === CanonicalState.DONE,
    6000,
    25,
    'single-turn final DONE after /done'
  );

  // Also verify failed /resolve dispatch rolls back cleanly without falsely confirming injection
  const job2Uuid = crypto.randomUUID();
  repo.enqueue({
    jobUuid: job2Uuid,
    telegramChatId: TEST_IDS.PRIMARY_CHAT_ID,
    telegramMessageId: 313,
    telegramUserId: TEST_IDS.ADMIN_USER_1,
    dedupHash: 'dedup_rollback_' + job2Uuid,
    companyName: 'RollbackCo',
    roleTitle: 'SDE',
    channelType: 'GOOGLE_FORM',
    canonicalPayloadJson: JSON.stringify({ ...payload, job_uuid: job2Uuid }),
  });
  repo.dequeueNext('w-rollback', 60);
  repo.transition({ jobUuid: job2Uuid, fromStatus: CanonicalState.PREPARING, toStatus: CanonicalState.RUNNING, actor: 'WORKER' });
  repo.transition({ jobUuid: job2Uuid, fromStatus: CanonicalState.RUNNING, toStatus: CanonicalState.AWAITING_INPUT, actor: 'WORKER', reason: 'Missing URL' });

  const throwingSolver = new SolverService(db, config, undefined, {
    async forwardResolveGuidance() {
      throw new Error('simulated spawn failure');
    },
  });
  const failResolve = await throwingSolver.handleSolverMessage(
    buildTelegramMessage({
      messageId: 913,
      chatId: TEST_IDS.SOLVER_CHAT_ID,
      userId: TEST_IDS.ADMIN_USER_1,
      text: `/resolve #JOB-${job2Uuid.slice(0, 8)} some guidance`,
    }) as any
  );
  assert.equal(failResolve.success, false);
  assert.equal(repo.getByUuid(job2Uuid)?.status, CanonicalState.AWAITING_INPUT);
});

test('[Tier 1][Simulated] T1-E2E-03c Checkpoint finalizing guard prevents step() from killing job when subprocess exits during sendPhoto upload', async (t) => {
  const { env, telegram } = await setupTier1Env(t, { withTelegram: true });
  env.writeConfig({
    telegramApiBaseUrl: telegram!.baseUrl,
    agyExecutablePath: getAgyFixtureBinPath(),
    agyLaunchAdapter: 'subprocess',
  });
  env.writeCandidateProfile();

  const db = env.trackDatabase(getDatabaseConnection(env.databasePath));
  runMigrations(db);
  const repo = new QueueRepository(db);

  const config = loadConfig({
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
      apiBaseUrl: telegram!.baseUrl,
      ingestionBotToken: TEST_IDS.INGESTION_TOKEN,
      solverBotToken: TEST_IDS.SOLVER_TOKEN,
      primaryChatId: TEST_IDS.PRIMARY_CHAT_ID,
      solverChatId: TEST_IDS.SOLVER_CHAT_ID,
      adminUserIds: [TEST_IDS.ADMIN_USER_1],
      masterAdminUserIds: [TEST_IDS.MASTER_ADMIN_USER],
    } as any,
    agy: {
      executablePath: getAgyFixtureBinPath(),
      launchAdapter: 'subprocess',
      defaultModel: 'inherit',
      sessionTimeoutSec: 30,
      submitTimeoutSec: 30,
      strictSubmissionBoundary: true,
      extraFlags: [],
    } as any,
    telemetry: {
      provider: 'os_module',
      minFreeRamMb: 64,
      maxWorkerRssMb: 1024,
      rssWatchdogGraceSec: 10,
      maxSocTempCelsius: 75,
      sensorsSupported: false,
    },
  });

  const jobUuid = crypto.randomUUID();
  const payload = {
    job_uuid: jobUuid,
    company_name: 'CheckpointSlowUploadCo',
    role_title: 'Platform Eng',
    channel_type: 'GOOGLE_FORM',
    application_target: { web_url: 'https://docs.google.com/forms/d/e/1FAIpQLSfSlowPhoto/viewform' },
    provenance: { telegram_chat_id: TEST_IDS.PRIMARY_CHAT_ID, telegram_message_id: 390, captured_at: new Date().toISOString() },
  };
  repo.enqueue({
    jobUuid,
    telegramChatId: TEST_IDS.PRIMARY_CHAT_ID,
    telegramMessageId: 391,
    telegramUserId: TEST_IDS.ADMIN_USER_1,
    dedupHash: 'dedup_slow_photo_' + jobUuid,
    companyName: payload.company_name,
    roleTitle: payload.role_title,
    applicationUrl: payload.application_target.web_url,
    channelType: payload.channel_type,
    canonicalPayloadJson: JSON.stringify(payload),
    rawJobPostText: JD_CORPUS.GOOGLE_FORM,
  });

  const wsDir = path.join(env.workspaceRoot, jobUuid);
  // Scenario emits checkpoint via stream-json and exits IMMEDIATELY (0ms) — while sendPhoto is delayed 250ms
  writeAgyScenarioConfig(wsDir, { scenario: 'SINGLE_TURN_EXIT_AWAITING_INPUT_THEN_RESOLVE' });

  const worker = new WorkerDaemon(db, config);
  t.after(async () => { await worker.stop(); });
  const solverClient = (worker as any).solverBotClient;
  const origSendPhoto = solverClient.sendPhoto.bind(solverClient);
  solverClient.sendPhoto = async (...args: any[]) => {
    await new Promise((r) => setTimeout(r, 250));
    return origSendPhoto(...args);
  };
  const solver = new SolverService(db, config, undefined, worker);
  solver.setWorkerDaemon(worker);

  worker.start(25);
  await waitFor(() => repo.getByUuid(jobUuid)?.status === CanonicalState.AWAITING_INPUT, 5000, 25, 'awaiting input');
  await solver.handleSolverMessage(
    buildTelegramMessage({
      messageId: 991,
      chatId: TEST_IDS.SOLVER_CHAT_ID,
      userId: TEST_IDS.ADMIN_USER_1,
      text: `/resolve 01 Use Drive link`,
    }) as any
  );
  await waitFor(
    () => repo.getByUuid(jobUuid)?.status === CanonicalState.PAUSED_WAITING_VERIFICATION,
    6000,
    25,
    'must survive slow sendPhoto upload after agy exits cleanly'
  );
});

// ============================================================================
// 2. CANDIDATE PROFILE & ROLE OVERRIDES (CONF-11, R1-33, MF-A-01)
// ============================================================================

test('[Tier 1][Simulated] T1-PROFILE-01 Load candidate_profile.json from JOBAUTOM_CONFIG_DIR & fail closed when missing/invalid (CONF-11)', async (t) => {
  const { env } = await setupTier1Env(t);
  const candidateMod = await importOptionalModule<Record<string, any>>('src/domain/candidate.ts');
  assert.equal(candidateMod.ok, true);

  const loaderFn =
    candidateMod.mod.loadCandidateProfile ||
    candidateMod.mod.loadAndValidateCandidateProfile ||
    candidateMod.mod.readCandidateProfile;

  assert.equal(
    typeof loaderFn,
    'function',
    'CONF-11/MF-A-01: src/domain/candidate.ts must export a candidate_profile.json loader (e.g. loadCandidateProfile)'
  );

  const profile = env.writeCandidateProfile();
  const loaded = await loaderFn(env.configDir);
  assert.equal(loaded.factual_identity.full_legal_name, profile.factual_identity.full_legal_name);
  assert.equal(loaded.contact.primary_email, profile.contact.primary_email);

  // Missing file must fail closed
  fs.unlinkSync(env.profileFilePath);
  await assert.rejects(
    async () => Promise.resolve(loaderFn(env.configDir)),
    /profile|candidate|ENOENT|missing/i,
    'Missing candidate_profile.json must fail closed'
  );

  // Invalid JSON / missing required fields must fail closed
  fs.writeFileSync(env.profileFilePath, JSON.stringify({ factual_identity: {} }), 'utf8');
  await assert.rejects(
    async () => Promise.resolve(loaderFn(env.configDir)),
    /invalid|required|factual_identity|primary_email/i,
    'Invalid candidate_profile.json must fail closed'
  );
});

test('[Tier 1][Simulated] T1-PROFILE-02 Apply role_overrides & verifyFactualIntegrity on education/experience fields (CONF-11)', async (t) => {
  const { env } = await setupTier1Env(t);
  const profile = env.writeCandidateProfile();
  const candidateMod = await importOptionalModule<Record<string, any>>('src/domain/candidate.ts');
  assert.equal(candidateMod.ok, true);

  const resolveOverrideFn =
    candidateMod.mod.resolveRoleOverride ||
    candidateMod.mod.applyRoleOverride ||
    candidateMod.mod.getRoleProfileOverrides;

  assert.equal(
    typeof resolveOverrideFn,
    'function',
    'CONF-11: src/domain/candidate.ts must export role_overrides resolver (e.g. resolveRoleOverride)'
  );

  const dataOverride = resolveOverrideFn(profile, 'Data Analyst');
  assert.ok(dataOverride, 'Data Analyst role_override must resolve');
  assert.equal(dataOverride.default_resume, 'data_analyst/baseline.pdf');
  assert.equal(dataOverride.preferred_template, 'data_analytics_v1');

  const validSummary = {
    full_legal_name: profile.factual_identity.full_legal_name,
    email: profile.contact.primary_email,
    degree: profile.factual_education[0].degree,
    graduation_year: profile.factual_education[0].graduation_year,
    recent_company: profile.factual_experience[0].company,
    start_date: profile.factual_experience[0].start_date,
    end_date: profile.factual_experience[0].end_date,
  };
  const check = verifyFactualIntegrity(profile, validSummary);
  assert.equal(check.verified, true);
  assert.equal(check.discrepancies.length, 0);
});

// ============================================================================
// 3. PARSER & COMMAND HAPPY PATHS (AS-05, AS-06, R1-06, R1-14, MF-A-07/14)
// ============================================================================

test('[Tier 1][Simulated] T1-PARSER-01 Standalone /applyit prompt & /cmd@BotName suffix handling (R1-06, MF-A-14)', async (t) => {
  const { env, telegram } = await setupTier1Env(t, { withTelegram: true });
  const db = env.trackDatabase(getDatabaseConnection(env.databasePath));
  runMigrations(db);
  const repo = new QueueRepository(db);

  const config = loadConfig({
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
      apiBaseUrl: telegram!.baseUrl,
      ingestionBotToken: TEST_IDS.INGESTION_TOKEN,
      solverBotToken: TEST_IDS.SOLVER_TOKEN,
      primaryChatId: TEST_IDS.PRIMARY_CHAT_ID,
      solverChatId: TEST_IDS.SOLVER_CHAT_ID,
      adminUserIds: [TEST_IDS.ADMIN_USER_1],
      masterAdminUserIds: [TEST_IDS.MASTER_ADMIN_USER],
    } as any,
  });

  const ingestion = new IngestionService(db, config);

  // R1-06: Standalone /applyit without reply
  const standaloneRes = await ingestion.handleIncomingMessage(
    buildTelegramMessage({
      messageId: 401,
      chatId: TEST_IDS.PRIMARY_CHAT_ID,
      userId: TEST_IDS.ADMIN_USER_1,
      text: '/applyit',
    }) as any
  );
  assert.equal(standaloneRes.handled, true);
  assert.equal(standaloneRes.status, 'ERROR');
  assert.equal(repo.listJobs(10).length, 0);

  // MF-A-14: /applyit@BotName suffix
  const parsedBotMention = parseApplyitCommand('/applyit@jobautom_ingest_test_bot --force -- note');
  assert.equal(parsedBotMention.force, true);
  assert.equal(parsedBotMention.customNotes, 'note');

  const parentMsg = buildTelegramMessage({
    messageId: 402,
    chatId: TEST_IDS.PRIMARY_CHAT_ID,
    userId: TEST_IDS.ADMIN_USER_1,
    text: JD_CORPUS.GOOGLE_FORM,
  });
  const botCmdRes = await ingestion.handleIncomingMessage(
    buildTelegramMessage({
      messageId: 403,
      chatId: TEST_IDS.PRIMARY_CHAT_ID,
      userId: TEST_IDS.ADMIN_USER_1,
      text: '/applyit@jobautom_ingest_test_bot',
      replyToMessage: parentMsg,
    }) as any
  );
  assert.equal(botCmdRes.status, 'ENQUEUED', '/applyit@BotName must be recognized and enqueued');
});

test('[Tier 1][Simulated] T1-PARSER-02 Multi-job selection (4/5/6 & bullets), --role/--template/--model/--force flags & disambiguation TTL (AS-05, AS-06, R1-14, TC-02, CONF-06)', async (t) => {
  const { env, telegram } = await setupTier1Env(t, { withTelegram: true });
  const db = env.trackDatabase(getDatabaseConnection(env.databasePath));
  runMigrations(db);

  // Note: --role appears BEFORE --force, --template, --model to verify parser does not break early (AS-05)
  const cmd = parseApplyitCommand(
    '/applyit --role "Data Analyst" --force --template backend --model flash -- Focus on SQL and ETL'
  );
  assert.equal(cmd.roleFilter, 'Data Analyst');
  assert.equal(cmd.force, true, 'AS-05: --force after --role must still be parsed');
  assert.equal(cmd.templateOverride, 'backend', 'AS-05: --template after --role must still be parsed');
  assert.equal(cmd.modelTier, 'flash', 'AS-05: --model after --role must still be parsed');
  assert.equal(cmd.customNotes, 'Focus on SQL and ETL');

  // Printed label selection (4/5/6) AND positional index (AS-05, R1-14)
  const disam4 = disambiguateJobPost(JD_CORPUS.MULTI_NUMBERED_456, parseApplyitCommand('/applyit 5'));
  assert.equal(disam4.needsUserChoice, false);
  assert.equal(disam4.selectedJob?.company, 'Konkan Cloud');

  const disamRole = disambiguateJobPost(JD_CORPUS.MULTI_NUMBERED_456, cmd);
  assert.equal(disamRole.needsUserChoice, false);
  assert.equal(disamRole.selectedJob?.company, 'Beroe Procurement');

  const disamBullets = disambiguateJobPost(JD_CORPUS.MULTI_BULLETS_REFERRAL, parseApplyitCommand('/applyit 2'));
  assert.equal(disamBullets.isMultiJob, true);
  assert.equal(disamBullets.selectedJob?.company, 'Tapi FinOps');

  // CONF-06 / TC-02: Multi-job without index persists disambiguation_sessions row (does NOT auto-pick item 1)
  const config = loadConfig({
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
      apiBaseUrl: telegram!.baseUrl,
      ingestionBotToken: TEST_IDS.INGESTION_TOKEN,
      solverBotToken: TEST_IDS.SOLVER_TOKEN,
      primaryChatId: TEST_IDS.PRIMARY_CHAT_ID,
      solverChatId: TEST_IDS.SOLVER_CHAT_ID,
      adminUserIds: [TEST_IDS.ADMIN_USER_1],
      masterAdminUserIds: [TEST_IDS.MASTER_ADMIN_USER],
    } as any,
  });

  const ingestion = new IngestionService(db, config);
  const multiParent = buildTelegramMessage({
    messageId: 450,
    chatId: TEST_IDS.PRIMARY_CHAT_ID,
    userId: TEST_IDS.ADMIN_USER_1,
    text: JD_CORPUS.MULTI_NUMBERED_456,
  });
  const res = await ingestion.handleIncomingMessage(
    buildTelegramMessage({
      messageId: 451,
      chatId: TEST_IDS.PRIMARY_CHAT_ID,
      userId: TEST_IDS.ADMIN_USER_1,
      text: '/applyit',
      replyToMessage: multiParent,
    }) as any
  );
  assert.equal(res.status, 'DISAMBIGUATION_REQUIRED');
  const sessions = db.prepare('SELECT * FROM disambiguation_sessions').all() as Array<Record<string, unknown>>;
  assert.equal(sessions.length, 1, 'TC-02: Disambiguation session must be persisted in SQLite');
  assert.equal(sessions[0].status, 'AWAITING_DISAMBIGUATION');
});

test('[Tier 1][Simulated] T1-PARSER-03 Preserve text_link entities, forward_origin & generate input/JD.md, Item_content.md, Remarks.md (MF-A-07, MF-C-12)', async (t) => {
  const { env, telegram } = await setupTier1Env(t, { withTelegram: true });
  const db = env.trackDatabase(getDatabaseConnection(env.databasePath));
  runMigrations(db);
  const repo = new QueueRepository(db);

  const config = loadConfig({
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
      apiBaseUrl: telegram!.baseUrl,
      ingestionBotToken: TEST_IDS.INGESTION_TOKEN,
      solverBotToken: TEST_IDS.SOLVER_TOKEN,
      primaryChatId: TEST_IDS.PRIMARY_CHAT_ID,
      solverChatId: TEST_IDS.SOLVER_CHAT_ID,
      adminUserIds: [TEST_IDS.ADMIN_USER_1],
      masterAdminUserIds: [TEST_IDS.MASTER_ADMIN_USER],
    } as any,
    agy: {
      executablePath: getAgyFixtureBinPath(),
      launchAdapter: 'subprocess',
      defaultModel: 'inherit',
      sessionTimeoutSec: 30,
      submitTimeoutSec: 30,
      strictSubmissionBoundary: true,
      extraFlags: [],
    } as any,
    telemetry: {
      provider: 'os_module',
      minFreeRamMb: 64,
      maxWorkerRssMb: 1024,
      maxSocTempCelsius: 75,
      sensorsSupported: false,
    },
  });

  const ingestion = new IngestionService(db, config);

  const hiddenUrl = 'https://docs.google.com/forms/d/e/1FAIpQLSfHiddenEntityLink/viewform';
  const textLinkParent = createTextLinkJobMessage(501, hiddenUrl);
  const res1 = await ingestion.handleIncomingMessage(
    buildTelegramMessage({
      messageId: 502,
      chatId: TEST_IDS.PRIMARY_CHAT_ID,
      userId: TEST_IDS.ADMIN_USER_1,
      text: '/applyit',
      replyToMessage: textLinkParent,
    }) as any
  );
  assert.equal(res1.status, 'ENQUEUED');
  const job1 = repo.getByUuid(res1.jobUuid!)!;
  assert.equal(job1.application_url, hiddenUrl, 'MF-A-07: text_link entity URL must be extracted');

  const fwdParent = createForwardedJobMessage(503, JD_CORPUS.GREENHOUSE);
  const res2 = await ingestion.handleIncomingMessage(
    buildTelegramMessage({
      messageId: 504,
      chatId: TEST_IDS.PRIMARY_CHAT_ID,
      userId: TEST_IDS.ADMIN_USER_1,
      text: '/applyit -- Mention Pune preference',
      replyToMessage: fwdParent,
    }) as any
  );
  assert.equal(res2.status, 'ENQUEUED');
  const job2 = repo.getByUuid(res2.jobUuid!)!;
  assert.ok(job2.forward_origin_json, 'MF-A-07: forward_origin_json must be persisted');

  // Verify workspaceManager writes input/JD.md, input/Item_content.md, input/Remarks.md (MF-C-12)
  const wsMod = await importOptionalModule<{ WorkspaceManager: new (root: string) => any }>(
    'src/worker/workspaceManager.ts'
  );
  assert.equal(wsMod.ok, true);
  const wm = new wsMod.mod.WorkspaceManager(env.workspaceRoot);
  const profile = env.writeCandidateProfile();
  const payload = JSON.parse(job2.canonical_payload_json);
  const paths = wm.provisionWorkspace(
    job2.job_uuid,
    payload,
    job2.raw_job_post_text || JD_CORPUS.GREENHOUSE,
    profile,
    { job_uuid: job2.job_uuid, custom_notes: 'Mention Pune preference' }
  );
  assert.ok(fs.existsSync(path.join(paths.inputDir, 'JD.md')), 'MF-C-12: input/JD.md must be created');
  assert.ok(fs.existsSync(path.join(paths.inputDir, 'Item_content.md')), 'MF-C-12: input/Item_content.md must be created');
  assert.ok(fs.existsSync(path.join(paths.inputDir, 'Remarks.md')), 'MF-C-12: input/Remarks.md must be created');
});

test('[Tier 1][Simulated] T1-PARSER-04 Redirect expansion preserves case-sensitive IDs, strips tracking params & dedup excludes user_id while --force works (TC-10, CONF-07, AS-07, AS-08)', async (t) => {
  const { env, redirect } = await setupTier1Env(t, { withRedirect: true });
  const parserMod = await importOptionalModule<Record<string, any>>('src/telegram/parser.ts');
  assert.equal(parserMod.ok, true);

  const expandFn =
    parserMod.mod.resolveCanonicalUrl ||
    parserMod.mod.expandRedirectUrl ||
    parserMod.mod.normalizeAndExpandUrl;

  assert.equal(
    typeof expandFn,
    'function',
    'TC-10: src/telegram/parser.ts must export redirect-expanding URL normalizer'
  );

  const resolvedUrl: string = await expandFn(redirect!.shortJobUrl, {
    allowedOrigins: [new URL(redirect!.shortJobUrl).origin],
  });
  assert.ok(resolvedUrl.includes('/apply/123'), 'Redirect chain must resolve to /apply/123');
  assert.ok(resolvedUrl.includes('id=CaseSensitive'), 'Case-sensitive query value id=CaseSensitive must be preserved');
  assert.equal(resolvedUrl.includes('utm_source'), false, 'Tracking parameter utm_source must be stripped');
  assert.equal(resolvedUrl.includes('utm_medium'), false, 'Tracking parameter utm_medium must be stripped');

  // CONF-07 / AS-07: Two different admins applying to same posting for same candidate share dedup_hash
  const h1 = computeDedupHash(TEST_IDS.ADMIN_USER_1, resolvedUrl, 'Narmada Payments', 'Backend Engineer');
  const h2 = computeDedupHash(TEST_IDS.ADMIN_USER_2, resolvedUrl, 'Narmada Payments', 'Backend Engineer');
  assert.equal(h1, h2, 'AS-07 / CONF-07: dedup_hash must NOT depend on applicant Telegram user_id');

  // AS-08: --force re-application permitted with audit record
  const db = env.trackDatabase(getDatabaseConnection(env.databasePath));
  runMigrations(db);
  const repo = new QueueRepository(db);
  const basePayload = assembleCanonicalJobPosting(
    { index: 1, company: 'Narmada Payments', role: 'Backend Engineer', rawText: JD_CORPUS.GREENHOUSE, applyUrl: resolvedUrl },
    TEST_IDS.PRIMARY_CHAT_ID,
    601
  );
  const first = repo.enqueue({
    jobUuid: crypto.randomUUID(),
    telegramChatId: TEST_IDS.PRIMARY_CHAT_ID,
    telegramMessageId: 602,
    telegramUserId: TEST_IDS.ADMIN_USER_1,
    dedupHash: h1,
    companyName: 'Narmada Payments',
    roleTitle: 'Backend Engineer',
    applicationUrl: resolvedUrl,
    channelType: 'PORTAL_OTHER',
    canonicalPayloadJson: JSON.stringify(basePayload),
  });
  assert.equal(first.ok, true);

  const forcedUuid = crypto.randomUUID();
  const forced = repo.enqueue({
    jobUuid: forcedUuid,
    telegramChatId: TEST_IDS.PRIMARY_CHAT_ID,
    telegramMessageId: 603,
    telegramUserId: TEST_IDS.ADMIN_USER_1,
    dedupHash: h1,
    forceReapply: true,
    companyName: 'Narmada Payments',
    roleTitle: 'Backend Engineer',
    applicationUrl: resolvedUrl,
    channelType: 'PORTAL_OTHER',
    canonicalPayloadJson: JSON.stringify(basePayload),
  });
  assert.equal(forced.ok, true, 'AS-08: --force re-apply must succeed');
  const auditRows = db.prepare('SELECT event_data_json FROM audit_events WHERE job_uuid = ?').all(forcedUuid) as Array<{ event_data_json: string }>;
  assert.ok(auditRows.some((r) => r.event_data_json.includes('force_reapply_event')));
});

// ============================================================================
// 4. ATTACHMENT MODALITIES — PDF & LATEX ZIP (MF-A-08)
// ============================================================================

test('[Tier 1][Simulated] T1-ATTACH-01 Valid searchable PDF & valid main.tex LaTeX ZIP staged into input/attachments and working/ (MF-A-08)', async (t) => {
  const { env, telegram } = await setupTier1Env(t, { withTelegram: true });
  const db = env.trackDatabase(getDatabaseConnection(env.databasePath));
  runMigrations(db);
  const repo = new QueueRepository(db);

  const pdfBytes = validPdf(1, 'Aarav Kulkarni Searchable Resume');
  const zipBytes = validLatexZip();
  telegram!.registerFile({ fileId: 'valid_pdf_1', filePath: 'docs/resume.pdf', content: pdfBytes });
  telegram!.registerFile({ fileId: 'valid_zip_1', filePath: 'docs/resume_src.zip', content: zipBytes });

  const stagingDir = path.join(env.dataDir, 'staging');
  const stagedPdf = stageAttachment(pdfBytes, 'resume.pdf', stagingDir);
  assert.equal(stagedPdf.valid, true);
  assert.equal(stagedPdf.attachment?.type, 'PDF');

  const stagedZip = stageAttachment(zipBytes, 'resume_src.zip', stagingDir);
  assert.equal(stagedZip.valid, true);
  assert.equal(stagedZip.attachment?.type, 'LATEX_ZIP');

  // Verify IngestionService + WorkspaceManager stage both into input/attachments/ & working/
  const config = loadConfig({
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
      apiBaseUrl: telegram!.baseUrl,
      ingestionBotToken: TEST_IDS.INGESTION_TOKEN,
      solverBotToken: TEST_IDS.SOLVER_TOKEN,
      primaryChatId: TEST_IDS.PRIMARY_CHAT_ID,
      solverChatId: TEST_IDS.SOLVER_CHAT_ID,
      adminUserIds: [TEST_IDS.ADMIN_USER_1],
      masterAdminUserIds: [TEST_IDS.MASTER_ADMIN_USER],
    } as any,
  });

  const ingestion = new IngestionService(db, config);
  const parent = buildTelegramMessage({
    messageId: 701,
    chatId: TEST_IDS.PRIMARY_CHAT_ID,
    userId: TEST_IDS.ADMIN_USER_1,
    text: JD_CORPUS.GOOGLE_FORM,
  });
  const ingestZip = await ingestion.handleIncomingMessage(
    buildTelegramMessage({
      messageId: 702,
      chatId: TEST_IDS.PRIMARY_CHAT_ID,
      userId: TEST_IDS.ADMIN_USER_1,
      caption: '/applyit',
      replyToMessage: parent,
      document: {
        file_id: 'valid_zip_1',
        file_unique_id: 'uniq_valid_zip_1',
        file_name: 'resume_src.zip',
        file_size: zipBytes.length,
      },
    }) as any
  );
  assert.equal(ingestZip.status, 'ENQUEUED');
  const job = repo.getByUuid(ingestZip.jobUuid!)!;
  assert.equal(job.staged_attachment_type, 'LATEX_ZIP');
  assert.ok(job.staged_attachment_path && fs.existsSync(job.staged_attachment_path));

  const wsMod = await importOptionalModule<{ WorkspaceManager: new (root: string) => any }>(
    'src/worker/workspaceManager.ts'
  );
  assert.equal(wsMod.ok, true);
  const wm = new wsMod.mod.WorkspaceManager(env.workspaceRoot);
  const profile = env.writeCandidateProfile();
  const paths = wm.provisionWorkspace(
    job.job_uuid,
    JSON.parse(job.canonical_payload_json),
    JD_CORPUS.GOOGLE_FORM,
    profile,
    { job_uuid: job.job_uuid },
    job.staged_attachment_path
  );

  assert.ok(
    fs.existsSync(path.join(paths.inputDir, 'attachments')) ||
      fs.existsSync(path.join(paths.workingDir, 'main.tex')) ||
      fs.existsSync(paths.resumeTexPath),
    'MF-A-08: LaTeX ZIP attachment must be extracted into working/ and/or staged under input/attachments/'
  );
  assert.ok(
    fs.existsSync(path.join(paths.workingDir, 'main.tex')) || fs.existsSync(paths.resumeTexPath),
    'MF-A-08: main.tex from LaTeX ZIP must be staged into working/'
  );
});

// ============================================================================
// 5. CHANNEL ROUTING (CONF-10, MF-C-09)
// ============================================================================

test('[Tier 1][Simulated] T1-ROUTE-01 Channel routing: Google Form, Greenhouse/Ashby, Workday/Coding -> MANUAL_REVIEW, Direct Email capability gate (CONF-10, MF-C-09)', () => {
  const makePosting = (
    channelType: 'GOOGLE_FORM' | 'ATS_GREENHOUSE' | 'ATS_ASHBY' | 'ATS_WORKDAY' | 'DIRECT_EMAIL' | 'PORTAL_OTHER',
    target: { web_url?: string; email_target?: { to_address: string } }
  ) => ({
    job_uuid: crypto.randomUUID(),
    company_name: 'Test Corp',
    role_title: 'Engineer',
    channel_type: channelType,
    application_target: target,
    provenance: {
      telegram_chat_id: TEST_IDS.PRIMARY_CHAT_ID,
      telegram_message_id: 1,
      captured_at: new Date().toISOString(),
    },
  });

  const gform = routeApplicationChannel(
    makePosting('GOOGLE_FORM', { web_url: 'https://docs.google.com/forms/d/e/123/viewform' })
  );
  assert.equal(gform.route, 'GOOGLE_FORMS');
  assert.equal(gform.canAutomate, true);

  const greenhouse = routeApplicationChannel(
    makePosting('ATS_GREENHOUSE', { web_url: 'https://boards.greenhouse.io/company/jobs/1' })
  );
  assert.equal(greenhouse.route, 'WEB_ATS');

  const ashby = routeApplicationChannel(
    makePosting('ATS_ASHBY', { web_url: 'https://jobs.ashbyhq.com/company/1' })
  );
  assert.equal(ashby.route, 'WEB_ATS');

  const workday = routeApplicationChannel(
    makePosting('ATS_WORKDAY', { web_url: 'https://corp.wd5.myworkdayjobs.com/en-US/Careers/job/1' })
  );
  assert.equal(workday.route, 'MANUAL_REVIEW');
  assert.equal(workday.canAutomate, false);

  const coding = routeApplicationChannel(
    makePosting('PORTAL_OTHER', { web_url: 'https://challenge.example.invalid/round1' })
  );
  assert.equal(coding.route, 'MANUAL_REVIEW');

  // CONF-10: DIRECT_EMAIL is capability-gated -> MANUAL_REVIEW unless email adapter is explicitly configured
  const emailWithoutAdapter = routeApplicationChannel(
    makePosting('DIRECT_EMAIL', { email_target: { to_address: 'jobs@example.invalid' } })
  );
  assert.equal(
    emailWithoutAdapter.route,
    'MANUAL_REVIEW',
    'CONF-10: DIRECT_EMAIL must route to MANUAL_REVIEW when no email adapter is configured'
  );
});

// ============================================================================
// 6. CONFIG PRECEDENCE, WORKER ENTRYPOINT, CLI & TELEMETRY (AS-56..58, TC-20)
// ============================================================================

test('[Tier 1][Simulated] T1-CONFIG-01 Config precedence Env > jobautom.config.json > neutral defaults (CONF-09, AS-58)', async (t) => {
  const { env } = await setupTier1Env(t);

  // Write custom values into jobautom.config.json
  env.writeConfig({
    maxPendingQueueSize: 77,
    agyLaunchAdapter: 'fake',
    browserCdpEndpoint: 'http://127.0.0.1:41111',
  });

  // 1. Defaults when config file is absent and env vars are cleared
  const emptyDir = path.join(env.rootDir, 'empty-cfg');
  fs.mkdirSync(emptyDir, { recursive: true });
  withSavedEnv(t, {
    JOBAUTOM_CONFIG_DIR: emptyDir,
    MAX_PENDING_QUEUE_SIZE: undefined,
    AGY_LAUNCH_ADAPTER: undefined,
    AGENTICLEAF_ENDPOINT: undefined,
    BROWSER_CDP_ENDPOINT: undefined,
  });

  const defaultsCfg = loadConfig() as any;
  assert.equal(defaultsCfg.queue.maxPendingQueueSize, 50, 'CONF-09: Default maxPendingQueueSize must be 50');
  assert.equal(defaultsCfg.queue.estimatedWaitMinutesPerJob, 8.5, 'CONF-09: Default estimatedWaitMinutesPerJob must be 8.5');
  assert.equal(defaultsCfg.agy.launchAdapter, 'subprocess', 'CONF-09/CONF-03: Default launchAdapter must be subprocess');
  assert.equal(
    Boolean(defaultsCfg.skills?.agenticleafEndpoint),
    false,
    'CONF-09: Default agenticleafEndpoint must be empty/unconfigured (must NOT default to 127.0.0.1:3013)'
  );
  assert.equal(
    Boolean(defaultsCfg.skills?.browserCdpEndpoint),
    false,
    'CONF-09: Default browserCdpEndpoint must be empty/unconfigured (must NOT default to 127.0.0.1:9222)'
  );
  assert.notEqual(defaultsCfg.skills?.agenticleafEndpoint, 'http://127.0.0.1:3013');
  assert.notEqual(defaultsCfg.skills?.browserCdpEndpoint, 'http://127.0.0.1:9222');

  // 2. jobautom.config.json overrides neutral defaults
  process.env.JOBAUTOM_CONFIG_DIR = env.configDir;
  const fileCfg = loadConfig() as any;
  assert.equal(fileCfg.queue.maxPendingQueueSize, 77, 'CONF-09: jobautom.config.json must override defaults');
  assert.equal(fileCfg.skills.browserCdpEndpoint, 'http://127.0.0.1:41111');

  // 3. Env vars override jobautom.config.json
  process.env.MAX_PENDING_QUEUE_SIZE = '25';
  const envCfg = loadConfig() as any;
  assert.equal(envCfg.queue.maxPendingQueueSize, 25, 'CONF-09: Env vars must override jobautom.config.json');
});

test('[Tier 1][Simulated] T1-WORKER-01 Worker standalone entrypoint src/worker/main.ts & package.json script (CONF-09)', async () => {
  const pkgJson = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'));
  assert.ok(
    String(pkgJson.scripts?.worker ?? '').includes('src/worker/main.ts'),
    'CONF-09: npm run worker script must invoke src/worker/main.ts'
  );

  const workerMain = await requireModuleExport<unknown>('src/worker/main.ts', 'startWorkerEntrypoint');
  assert.equal(typeof workerMain, 'function');
});

test('[Tier 1][Simulated] T1-CLI-01 Operator CLI status, queue, inspect (PII masked), pause, resume, catalog rebuild, archive export (AS-56, CONF-14)', async (t) => {
  const { env } = await setupTier1Env(t);
  env.writeConfig();
  const profile = env.writeCandidateProfile();
  withSavedEnv(t, {
    JOBAUTOM_ROOT: env.rootDir,
    JOBAUTOM_DATA_DIR: env.dataDir,
    JOBAUTOM_WORKSPACE_ROOT: env.workspaceRoot,
    JOBAUTOM_ARCHIVE_DIR: env.archiveDir,
    JOBAUTOM_RESUMES_DIR: env.resumesDir,
    JOBAUTOM_CONFIG_DIR: env.configDir,
    JOBAUTOM_DATABASE_PATH: env.databasePath,
  });

  const db = env.trackDatabase(getDatabaseConnection(env.databasePath));
  runMigrations(db);
  const repo = new QueueRepository(db);

  const jobUuid = crypto.randomUUID();
  const payload = assembleCanonicalJobPosting(
    { index: 1, company: 'Satpura AI', role: 'Backend Engineer', rawText: JD_CORPUS.ASHBY, applyUrl: 'https://jobs.ashbyhq.com/satpura-ai/1' },
    TEST_IDS.PRIMARY_CHAT_ID,
    801
  );
  payload.job_uuid = jobUuid;
  repo.enqueue({
    jobUuid,
    telegramChatId: TEST_IDS.PRIMARY_CHAT_ID,
    telegramMessageId: 802,
    telegramUserId: TEST_IDS.ADMIN_USER_1,
    telegramUsername: 'sensitive_user_handle',
    dedupHash: 'dedup_cli_' + jobUuid,
    companyName: 'Satpura AI',
    roleTitle: 'Backend Engineer',
    applicationUrl: 'https://jobs.ashbyhq.com/satpura-ai/1',
    channelType: 'ATS_ASHBY',
    canonicalPayloadJson: JSON.stringify(payload),
    rawJobPostText: `Contact candidate at ${profile.contact.primary_email} or ${profile.contact.phone_number}`,
  });

  // pause & resume
  await captureConsole(() => runCli(['pause'], db));
  assert.equal(repo.dequeueNext('w-test'), null, 'CLI pause must prevent dequeuing');
  await captureConsole(() => runCli(['resume'], db));

  // status & queue
  const statusOut = await captureConsole(() => runCli(['status'], db));
  assert.ok(statusOut.stdout.length > 0);
  const queueOut = await captureConsole(() => runCli(['queue'], db));
  assert.ok(queueOut.stdout.includes('Satpura AI'));

  // inspect <id> --tail must mask PII by default (AS-56)
  const inspectOut = await captureConsole(() => runCli(['inspect', jobUuid.slice(0, 8), '--tail'], db));
  assert.equal(
    inspectOut.stdout.includes(profile.contact.primary_email),
    false,
    'AS-56: CLI inspect must mask candidate email PII by default'
  );
  assert.equal(
    inspectOut.stdout.includes(profile.contact.phone_number),
    false,
    'AS-56: CLI inspect must mask candidate phone PII by default'
  );

  // Move job through SUBMITTING -> COMPLETING -> ZipPackager -> DONE, then test catalog rebuild + archive export
  repo.dequeueNext('w-test');
  repo.transition(jobUuid, CanonicalState.RUNNING, 'WORKER');
  repo.setCheckpoint({ jobUuid, checkpointId: 'cp-1' });
  repo.authorizeAndStartSubmission({ jobUuid, checkpointId: 'cp-1', approvedBy: TEST_IDS.ADMIN_USER_1 });
  repo.confirmSubmissionResult({ jobUuid });

  const wsDir = path.join(env.workspaceRoot, jobUuid);
  fs.mkdirSync(path.join(wsDir, 'artifacts'), { recursive: true });
  fs.mkdirSync(path.join(wsDir, 'logs'), { recursive: true });
  fs.mkdirSync(path.join(wsDir, 'working'), { recursive: true });
  fs.writeFileSync(path.join(wsDir, 'artifacts', 'JD.md'), '# JD');
  fs.writeFileSync(path.join(wsDir, 'working', 'resume.pdf'), validPdf(1));
  fs.writeFileSync(path.join(wsDir, 'logs', 'agy_stdout.log'), 'ok\n');

  const packager = new ZipPackager(db, env.archiveDir);
  const archiveRes = await packager.packageAndVerifyArchive(repo.getByUuid(jobUuid)!, {
    workspaceDir: wsDir,
    inputDir: path.join(wsDir, 'input'),
    workingDir: path.join(wsDir, 'working'),
    artifactsDir: path.join(wsDir, 'artifacts'),
    logsDir: path.join(wsDir, 'logs'),
    jobMetadataPath: path.join(wsDir, 'input', 'job_metadata.json'),
    rawJobPostPath: path.join(wsDir, 'input', 'raw_job_post.txt'),
    candidateProfilePath: path.join(wsDir, 'input', 'candidate_profile.json'),
    userInstructionsPath: path.join(wsDir, 'input', 'user_instructions.md'),
    systemPromptPath: path.join(wsDir, 'system_prompt.md'),
    stdoutLogPath: path.join(wsDir, 'logs', 'agy_stdout.log'),
    stderrLogPath: path.join(wsDir, 'logs', 'agy_stderr.log'),
    eventStreamLogPath: path.join(wsDir, 'logs', 'event_trace.jsonl'),
    resumeTexPath: path.join(wsDir, 'working', 'resume.tex'),
    resumePdfPath: path.join(wsDir, 'working', 'resume.pdf'),
    verificationScreenshotPath: path.join(wsDir, 'artifacts', 'verification_fullpage.png'),
    submissionReceiptPath: path.join(wsDir, 'artifacts', 'submission_receipt.png'),
    preSubmissionSummaryPath: path.join(wsDir, 'artifacts', 'pre_submission_summary.json'),
    jdMarkdownPath: path.join(wsDir, 'artifacts', 'JD.md'),
  }, payload as any);
  assert.equal(archiveRes.success, true);

  const rebuilt = rebuildCatalog(db, env.archiveDir);
  assert.equal(rebuilt.rebuiltCount, 1);

  const exportDest = path.join(env.rootDir, 'exported_archive.zip');
  await captureConsole(() => runCli(['archive', 'export', jobUuid.slice(0, 8), exportDest], db));
  assert.ok(fs.existsSync(exportDest), 'CONF-14: jobautom archive export must copy verified archive to destination');
});

test('[Tier 1][Simulated] T1-TELEMETRY-01 ResourceTelemetryProvider os_module, unsupported sensors & malformed/500 http_daemon degradation (TC-20, AS-57)', async (t) => {
  const { redirect } = await setupTier1Env(t, { withRedirect: true });

  const osProvider = new ResourceTelemetryProvider({
    provider: 'os_module',
    minFreeRamMb: 1,
    maxWorkerRssMb: 8192,
    maxSocTempCelsius: 75,
    sensorsSupported: false,
  });
  const osMetrics = await osProvider.getMetrics();
  assert.ok(osMetrics.freeRamMb > 0);
  assert.ok(osMetrics.totalRamMb > 0);
  assert.equal(osMetrics.temperatureCelsius, 'unsupported', 'TC-20: Unsupported sensors must return "unsupported"');

  const httpProvider = new ResourceTelemetryProvider({
    provider: 'http_daemon' as any,
    endpointUrl: redirect!.baseUrl,
    minFreeRamMb: 1,
    maxWorkerRssMb: 8192,
    maxSocTempCelsius: 75,
    sensorsSupported: true,
  });

  redirect!.setTelemetryPayload({ temperature: 48 });
  const okMetrics = await httpProvider.getMetrics();
  assert.equal(okMetrics.temperatureCelsius, 48);
  assert.equal(okMetrics.healthy, true);

  redirect!.setTelemetryMode('HTTP_500');
  const err500Metrics = await httpProvider.getMetrics();
  assert.equal(err500Metrics.temperatureCelsius, 'unsupported', 'AS-57: HTTP 500 telemetry must degrade to unsupported');

  redirect!.setTelemetryMode('MALFORMED_JSON');
  const badJsonMetrics = await httpProvider.getMetrics();
  assert.equal(badJsonMetrics.temperatureCelsius, 'unsupported', 'AS-57: Malformed JSON telemetry must degrade to unsupported');
});
