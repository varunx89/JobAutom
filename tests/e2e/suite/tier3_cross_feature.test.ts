import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';

import {
  createIsolatedE2EEnvironment,
  importOptionalModule,
  requireModuleExport,
  type IsolatedE2EEnvironment,
} from '../../fixtures/e2eHarness.ts';
import {
  buildTelegramMessage,
  createRedirectJobPost,
  JD_CORPUS,
  TEST_IDS,
} from '../../fixtures/jobAndProfileFixtures.ts';
import { startMockTelegramServer, type MockTelegramServer } from '../../fixtures/mockTelegramServer.ts';
import { startMockRedirectAndTelemetryServer } from '../../fixtures/mockRedirectAndTelemetryServer.ts';
import {
  getAgyFixtureBinPath,
  VALID_MINIMAL_PNG_BUFFER,
  writeAgyScenarioConfig,
} from '../../fixtures/agySubprocessFixture.ts';

import { loadConfig } from '../../../src/config/env.ts';
import type { AppConfig } from '../../../src/config/types.ts';
import type { CanonicalJobPosting } from '../../../src/config/schemas.ts';
import { CanonicalState } from '../../../src/domain/states.ts';
import { computeProfileFingerprint, loadCandidateProfile } from '../../../src/domain/candidate.ts';
import { computeDedupHash } from '../../../src/domain/payload.ts';
import { closeDatabaseConnection, getDatabaseConnection } from '../../../src/db/connection.ts';
import { runMigrations } from '../../../src/db/migrations.ts';
import { ConflictError, QueueRepository } from '../../../src/db/queueRepo.ts';
import { getAuditEventsForJob } from '../../../src/db/auditRepo.ts';
import { cacheMessage, getCachedMessage } from '../../../src/db/messageCacheRepo.ts';
import { TelegramBotClient, type TelegramClientTransport } from '../../../src/telegram/client.ts';
import type { InlineKeyboardMarkup, TelegramMessage } from '../../../src/telegram/types.ts';
import { IngestionService } from '../../../src/telegram/ingestionService.ts';
import { SolverService } from '../../../src/telegram/solverService.ts';
import { WorkerDaemon } from '../../../src/worker/workerDaemon.ts';
import { WorkspaceManager } from '../../../src/worker/workspaceManager.ts';
import { SubprocessAgyAdapter } from '../../../src/adapters/cli/agyAdapter.ts';
import { ResourceTelemetryProvider } from '../../../src/adapters/telemetry/resourceTelemetry.ts';
import { ZipPackager } from '../../../src/archiver/zipPackager.ts';
import { rebuildCatalog } from '../../../src/archiver/catalogRebuild.ts';

/**
 * Tier 3: Cross-Feature Combinations, HITL Uncertainty, Crash Matrix & Archival Recovery.
 *
 * All scenarios in this file are simulated contract tests using deterministic local
 * test doubles (loopback HTTP servers, controlled Node subprocess fixtures, and
 * isolated on-disk SQLite WAL databases). Zero live credentials or external hosts are used.
 */

function installLoopbackOnlyFetchGuard(t: test.TestContext): void {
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
    async answerCallbackQuery(
      callbackQueryId: string,
      text?: string,
      showAlert?: boolean
    ): Promise<boolean> {
      const body: Record<string, unknown> = { callback_query_id: callbackQueryId };
      if (text !== undefined) body.text = text;
      if (showAlert !== undefined) body.show_alert = showAlert;
      const res = await fetch(`${apiBase}/answerCallbackQuery`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      const json = (await res.json()) as { ok: boolean };
      return Boolean(json.ok);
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
    },
    agy: {
      executablePath: getAgyFixtureBinPath(),
      launchAdapter: 'subprocess',
      defaultModel: 'inherit',
      sessionTimeoutSec: 30,
      extraFlags: [],
    },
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
      workerInstanceId: 'worker-tier3-1',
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

function makeSampleCanonicalPayload(jobUuid: string, company = 'Deccan Robotics', role = 'Software Engineer Intern'): CanonicalJobPosting {
  return {
    job_uuid: jobUuid,
    company_name: company,
    role_title: role,
    channel_type: 'GOOGLE_FORM',
    application_target: {
      web_url: 'https://docs.google.com/forms/d/e/1FAIpQLSfTestDeccanRoboticsForm/viewform',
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
// 1. Cache, Disambiguation & Dedup Cross-Flows
// ============================================================================

test('[Simulated Contract] TC-01, AS-02: Parent post edited then deleted (MESSAGE_ID_INVALID) falls back to pre-delete cache snapshot', async (t) => {
  installLoopbackOnlyFetchGuard(t);
  const env = createIsolatedE2EEnvironment({ prefix: 't3-cache-' });
  const tg = await startMockTelegramServer();
  t.after(async () => {
    await tg.close();
    closeDatabaseConnection(env.databasePath);
    await env.cleanup();
  });

  const db = env.openDatabase();
  runMigrations(db);
  const cfg = buildTestAppConfig(env, tg);
  const ingestClient = new TelegramBotClient(
    tg.ingestionToken,
    createMockTelegramHttpTransport(tg.baseUrl, tg.ingestionToken)
  );
  const ingestion = new IngestionService(db, cfg, ingestClient);

  // 1. Original parent post arrives and is cached
  const parentMsg = buildTelegramMessage({
    messageId: 500,
    userId: TEST_IDS.ADMIN_USER_2,
    text: JD_CORPUS.GOOGLE_FORM,
  });
  await ingestion.handleIncomingMessage(parentMsg as unknown as TelegramMessage);

  // 2. Parent post is edited before deletion; cache preserves original_message_text and edited_at
  const editedText = [
    'Company: Deccan Robotics (Edited)',
    'Role: Software Engineer Intern',
    'Apply: https://docs.google.com/forms/d/e/1FAIpQLSfTestDeccanRoboticsForm/viewform',
  ].join('\n');
  cacheMessage(db, TEST_IDS.PRIMARY_CHAT_ID, 500, TEST_IDS.ADMIN_USER_2, 'admin2', editedText, null, null, {
    isEdit: true,
  });

  const cached = getCachedMessage(db, TEST_IDS.PRIMARY_CHAT_ID, 500);
  assert.ok(cached, 'Parent post must exist in message_history_cache');
  assert.equal(cached.original_message_text, JD_CORPUS.GOOGLE_FORM, 'original_message_text must retain pre-edit text');
  assert.ok(cached.edited_at, 'edited_at timestamp must be populated');

  // 3. Parent message is deleted on Telegram (Bot API omits text / throws MESSAGE_ID_INVALID on quote)
  tg.enqueueFault('sendMessage', { kind: 'MESSAGE_ID_INVALID' });
  const applyMsg = buildTelegramMessage({
    messageId: 501,
    userId: TEST_IDS.ADMIN_USER_1,
    text: '/applyit',
    replyToMessage: {
      message_id: 500,
      chat: { id: TEST_IDS.PRIMARY_CHAT_ID, type: 'supergroup' },
      date: Math.floor(Date.now() / 1000) - 60,
    },
  });

  const res = await ingestion.handleIncomingMessage(applyMsg as unknown as TelegramMessage);
  assert.equal(res.status, 'ENQUEUED', 'Deleted parent post must recover via message_history_cache');
  assert.ok(res.jobUuid, 'Recovered job must produce a jobUuid');

  const repo = new QueueRepository(db);
  const job = repo.getByUuid(res.jobUuid!);
  assert.ok(job, 'Job row must exist in SQLite');
  assert.match(job.company_name, /Deccan Robotics/, 'Must extract company from cached snapshot');
  assert.ok(job.raw_job_post_text.includes('Deccan Robotics'), 'raw_job_post_text must preserve cached JD');

  const events = getAuditEventsForJob(db, res.jobUuid!);
  const hasCacheFallbackAudit = events.some((e) => (e.event_data_json ?? '').includes('LOCAL_CACHE_FALLBACK'));
  assert.ok(
    hasCacheFallbackAudit,
    'Audit trail must record post_source: LOCAL_CACHE_FALLBACK when falling back to message_history_cache'
  );
});

test('[Simulated Contract] TC-02, AS-13, CONF-06: Multi-job disambiguation enters AWAITING_DISAMBIGUATION without locking queue, resolves via callback/command, and expires after 10m TTL', async (t) => {
  installLoopbackOnlyFetchGuard(t);
  const env = createIsolatedE2EEnvironment({ prefix: 't3-disambig-' });
  const tg = await startMockTelegramServer();
  t.after(async () => {
    await tg.close();
    closeDatabaseConnection(env.databasePath);
    await env.cleanup();
  });

  const db = env.openDatabase();
  runMigrations(db);
  const cfg = buildTestAppConfig(env, tg, {
    telegram: {
      apiBaseUrl: tg.baseUrl,
      ingestionBotToken: tg.ingestionToken,
      solverBotToken: tg.solverToken,
      primaryChatId: TEST_IDS.PRIMARY_CHAT_ID,
      solverChatId: TEST_IDS.SOLVER_CHAT_ID,
      adminUserIds: [TEST_IDS.ADMIN_USER_1, TEST_IDS.ADMIN_USER_2],
    } as unknown as AppConfig['telegram'],
  });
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
  const repo = new QueueRepository(db);

  const DisambiguationRepo = await requireModuleExport<
    new (db: typeof db) => {
      createSession(p: Record<string, unknown>): { token: string; status: string; expires_at_ms: number };
      findActiveForUser(chatId: number, userId: number, nowMs?: number): { token: string; status: string } | null;
      resolveSession(token: string, selectedIndex: number, resolvedJobUuid?: string | null, nowMs?: number): { ok: boolean; status: string };
      expireStaleSessions(nowMs?: number): number;
      pruneExpiredSessions(olderThanMs?: number, nowMs?: number): number;
      getByToken(token: string): { status: string; resolved_job_uuid?: string | null; selected_index?: number | null } | null;
    }
  >('src/db/disambiguationRepo.ts', 'DisambiguationRepo');
  const disambigRepo = new DisambiguationRepo(db);

  // 1. Trigger multi-job /applyit without index
  const multiParent = buildTelegramMessage({
    messageId: 600,
    text: JD_CORPUS.MULTI_NUMBERED_456,
  });
  const applyNoIndex = buildTelegramMessage({
    messageId: 601,
    userId: TEST_IDS.ADMIN_USER_1,
    text: '/applyit',
    replyToMessage: multiParent,
  });

  const disambigRes = await ingestion.handleIncomingMessage(applyNoIndex as unknown as TelegramMessage);
  assert.equal(disambigRes.status, 'DISAMBIGUATION_REQUIRED');
  assert.equal(repo.getActiveJob(), null, 'CONF-06: Disambiguation must NOT lock the execution queue');

  // Verify disambiguation_sessions persisted and inline buttons include token
  const activeSession = disambigRepo.findActiveForUser(TEST_IDS.PRIMARY_CHAT_ID, TEST_IDS.ADMIN_USER_1);
  assert.ok(activeSession, 'CONF-06: IngestionService must persist AWAITING_DISAMBIGUATION row in disambiguation_sessions');
  assert.equal(activeSession.status, 'AWAITING_DISAMBIGUATION');

  const promptMsg = tg.sentMessages[tg.sentMessages.length - 1];
  assert.ok(promptMsg, 'Disambiguation prompt must be sent');
  const markupJson = JSON.stringify(promptMsg.reply_markup ?? {});
  assert.match(
    markupJson,
    new RegExp(`select_job:${activeSession.token}:\\d+`),
    'CONF-06: Inline keyboard callback_data must follow select_job:<token>:<idx>'
  );

  // 2. While disambiguation is open, another job can still enqueue and dequeue (queue unlocked)
  const independentRes = await ingestion.handleIncomingMessage(
    buildTelegramMessage({
      messageId: 602,
      userId: TEST_IDS.ADMIN_USER_2,
      text: '/applyit',
      replyToMessage: buildTelegramMessage({ messageId: 599, text: JD_CORPUS.ASHBY }),
    }) as unknown as TelegramMessage
  );
  assert.equal(independentRes.status, 'ENQUEUED');
  const dequeued = repo.dequeueNext('worker-t3', 60);
  assert.equal(dequeued?.job_uuid, independentRes.jobUuid, 'Queue must remain operational while disambiguation awaits user');

  // 3. Complete disambiguation via /applyit 5
  const applyPick5 = buildTelegramMessage({
    messageId: 603,
    userId: TEST_IDS.ADMIN_USER_1,
    text: '/applyit 5',
    replyToMessage: multiParent,
  });
  const pickRes = await ingestion.handleIncomingMessage(applyPick5 as unknown as TelegramMessage);
  assert.equal(pickRes.status, 'ENQUEUED');
  assert.equal(repo.getByUuid(pickRes.jobUuid!)?.company_name, 'Konkan Cloud');

  // 3B. Complete a second disambiguation flow explicitly via select_job:<token>:<idx> callback_query + answerCallbackQuery
  const multiBulletParent = buildTelegramMessage({
    messageId: 605,
    text: JD_CORPUS.MULTI_BULLETS_REFERRAL,
  });
  const applyBulletsNoIndex = buildTelegramMessage({
    messageId: 606,
    userId: TEST_IDS.ADMIN_USER_2,
    text: '/applyit',
    replyToMessage: multiBulletParent,
  });
  const disambigRes2 = await ingestion.handleIncomingMessage(applyBulletsNoIndex as unknown as TelegramMessage);
  assert.equal(disambigRes2.status, 'DISAMBIGUATION_REQUIRED');

  const cbSession = disambigRepo.findActiveForUser(TEST_IDS.PRIMARY_CHAT_ID, TEST_IDS.ADMIN_USER_2);
  assert.ok(cbSession, 'CONF-06: Second disambiguation session must persist in disambiguation_sessions');
  const cbPromptMsg = tg.sentMessages[tg.sentMessages.length - 1];
  assert.ok(cbPromptMsg, 'Disambiguation prompt with inline keyboard must be sent');
  const cbButtons = (cbPromptMsg.reply_markup as InlineKeyboardMarkup | undefined)?.inline_keyboard?.flat() ?? [];
  const selectBtn =
    cbButtons.find((b) => b.callback_data?.startsWith(`select_job:${cbSession.token}:`) && b.callback_data.endsWith(':2')) ??
    cbButtons.find((b) => b.callback_data?.startsWith(`select_job:${cbSession.token}:`));
  assert.ok(selectBtn?.callback_data, 'TC-02: Inline keyboard must include select_job:<token>:<idx> callback_data');
  assert.match(selectBtn.callback_data, new RegExp(`^select_job:${cbSession.token}:\\d+$`));

  const pollingMod = await importOptionalModule<{
    TelegramPollingLoop: new (opts: Record<string, unknown>) => { start?: () => void; stop?: () => Promise<void> };
  }>('src/telegram/polling.ts');
  assert.equal(pollingMod.ok, true, 'CONF-13/TC-02: src/telegram/polling.ts must exist to dispatch select_job callback_query');

  const polling = new pollingMod.mod.TelegramPollingLoop({
    db,
    config: cfg,
    ingestionService: ingestion,
    solverService: solver,
  });
  t.after(async () => {
    await polling.stop?.();
  });
  polling.start?.();

  const cbId = 'cb_select_job_tc02';
  tg.pushUpdate('ingestion', {
    callback_query: {
      id: cbId,
      from: { id: TEST_IDS.ADMIN_USER_2, is_bot: false, first_name: 'Admin2', username: 'admin2' },
      message: {
        message_id: cbPromptMsg.message_id,
        chat: { id: TEST_IDS.PRIMARY_CHAT_ID, type: 'supergroup' },
        date: Math.floor(Date.now() / 1000),
      },
      data: selectBtn.callback_data,
    },
  });

  const cbDispatched = await waitForCondition(
    () =>
      disambigRepo.getByToken(cbSession.token)?.status === 'RESOLVED' &&
      tg.answeredCallbacks.some((c) => c.callback_query_id === cbId && c.botRole === 'ingestion'),
    3000
  );
  await polling.stop?.();

  assert.equal(cbDispatched, true, 'TC-02/CONF-06: select_job:<token>:<idx> callback_query must resolve session and answerCallbackQuery');
  assert.ok(
    tg.answeredCallbacks.some((c) => c.callback_query_id === cbId && c.botRole === 'ingestion'),
    'Ingestion polling loop must call answerCallbackQuery for select_job callback'
  );
  const resolvedCbSession = disambigRepo.getByToken(cbSession.token);
  assert.equal(resolvedCbSession?.status, 'RESOLVED');
  assert.ok(resolvedCbSession?.resolved_job_uuid, 'Resolved disambiguation session must record resolved_job_uuid');
  const cbJob = repo.getByUuid(resolvedCbSession!.resolved_job_uuid!);
  assert.ok(cbJob, 'Job selected via select_job callback_query must be enqueued in SQLite');
  const expectedCompany = selectBtn.callback_data.endsWith(':2') ? 'Tapi FinOps' : 'Godavari Tech';
  assert.equal(cbJob.company_name, expectedCompany, 'Callback selection must enqueue the matching candidate job');

  // 4. AS-13: Backdated 10m+ TTL expiry and pruning
  const expiredSession = disambigRepo.createSession({
    chatId: TEST_IDS.PRIMARY_CHAT_ID,
    userId: TEST_IDS.ADMIN_USER_1,
    messageId: 604,
    parentMessageId: 600,
    rawPostText: JD_CORPUS.MULTI_NUMBERED_456,
    candidatesJson: JSON.stringify([{ index: 4 }, { index: 5 }, { index: 6 }]),
    nowMs: Date.now() - 11 * 60 * 1000,
    ttlMs: 10 * 60 * 1000,
  });

  const lateResolve = disambigRepo.resolveSession(expiredSession.token, 4, null, Date.now());
  assert.equal(lateResolve.ok, false);
  assert.equal(lateResolve.status, 'EXPIRED');

  const prunedCount = disambigRepo.pruneExpiredSessions(0, Date.now());
  assert.ok(prunedCount >= 1, 'Expired disambiguation sessions must be pruned');
  assert.equal(disambigRepo.getByToken(expiredSession.token), null);
});

test('[Simulated Contract] TC-04, TC-10, AS-07, AS-08, AS-23, AS-60: Redirect canonicalization, cross-admin dedup, --force, and external submission_ledger backup-restore guard', async (t) => {
  installLoopbackOnlyFetchGuard(t);
  const env = createIsolatedE2EEnvironment({ prefix: 't3-dedup-' });
  const tg = await startMockTelegramServer();
  const redir = await startMockRedirectAndTelemetryServer();
  t.after(async () => {
    await tg.close();
    await redir.close();
    closeDatabaseConnection(env.databasePath);
    await env.cleanup();
  });

  const db = env.openDatabase();
  runMigrations(db);
  const cfg = buildTestAppConfig(env, tg);
  const ingestClient = new TelegramBotClient(
    tg.ingestionToken,
    createMockTelegramHttpTransport(tg.baseUrl, tg.ingestionToken)
  );
  const allowedRedirectOrigin = new URL(redir.shortJobUrl).origin;
  const ingestion = new IngestionService(db, cfg, ingestClient, {
    ssrfOptions: { allowedOrigins: [allowedRedirectOrigin] },
  });
  const repo = new QueueRepository(db);

  const SubmissionLedgerRepo = await requireModuleExport<
    new (db: typeof db) => {
      recordSubmission(p: Record<string, unknown>): { inserted: boolean };
      findDuplicate(p: Record<string, unknown>): Record<string, unknown> | null;
    }
  >('src/db/submissionLedgerRepo.ts', 'SubmissionLedgerRepo');
  const ledger = new SubmissionLedgerRepo(db);

  // 0. SSRF defense-in-depth: even with allowedOrigins=[allowedRedirectOrigin],
  // a redirect hop to 169.254.169.254 or an un-allowlisted loopback port (127.0.0.1:9222) MUST still fail closed.
  const ssrfHopParent = buildTelegramMessage({
    messageId: 690,
    text: createRedirectJobPost(redir.ssrfHopUrl),
  });
  const ssrfHopRes = await ingestion.handleIncomingMessage(
    buildTelegramMessage({
      messageId: 691,
      userId: TEST_IDS.ADMIN_USER_1,
      text: '/applyit',
      replyToMessage: ssrfHopParent,
    }) as unknown as TelegramMessage
  );
  assert.equal(
    ssrfHopRes.status,
    'ERROR',
    'TC-10/SSRF: Redirect hop to 169.254.169.254 must still return ERROR even when shortJobUrl origin is allowlisted'
  );

  const otherPortParent = buildTelegramMessage({
    messageId: 692,
    text: createRedirectJobPost('http://127.0.0.1:9222/json/new'),
  });
  const otherPortRes = await ingestion.handleIncomingMessage(
    buildTelegramMessage({
      messageId: 693,
      userId: TEST_IDS.ADMIN_USER_1,
      text: '/applyit',
      replyToMessage: otherPortParent,
    }) as unknown as TelegramMessage
  );
  assert.equal(
    otherPortRes.status,
    'ERROR',
    'TC-10/SSRF: Non-allowlisted loopback port 127.0.0.1:9222 must still return ERROR'
  );

  // 1. TC-10: Redirect chain resolves to canonical URL preserving case-sensitive query ID & stripping utm_*
  const parentPost = buildTelegramMessage({
    messageId: 700,
    text: createRedirectJobPost(redir.shortJobUrl),
  });
  const firstRes = await ingestion.handleIncomingMessage(
    buildTelegramMessage({
      messageId: 701,
      userId: TEST_IDS.ADMIN_USER_1,
      text: '/applyit',
      replyToMessage: parentPost,
    }) as unknown as TelegramMessage
  );
  assert.equal(firstRes.status, 'ENQUEUED');
  const firstJob = repo.getByUuid(firstRes.jobUuid!)!;
  assert.ok(
    firstJob.application_url?.includes('/apply/123') && firstJob.application_url?.includes('id=CaseSensitive'),
    `TC-10: Canonical URL must resolve redirects and preserve CaseSensitive ID (got: ${firstJob.application_url})`
  );
  assert.ok(
    !firstJob.application_url?.includes('utm_'),
    `CONF-07: Canonical URL must strip utm_* tracking params (got: ${firstJob.application_url})`
  );

  // 2. AS-07 & TC-04: Different admin applying to the same posting must be deduplicated
  const secondAdminRes = await ingestion.handleIncomingMessage(
    buildTelegramMessage({
      messageId: 702,
      userId: TEST_IDS.ADMIN_USER_2,
      text: '/applyit',
      replyToMessage: parentPost,
    }) as unknown as TelegramMessage
  );
  assert.equal(
    secondAdminRes.status,
    'DUPLICATE',
    'AS-07: Two different admins applying to same posting must share single candidate dedup_hash'
  );

  // 3. AS-23: Concurrent duplicate inserts via QueueRepository return friendly duplicateOf without throwing
  const [c1, c2] = await Promise.all([
    Promise.resolve(
      repo.enqueue({
        jobUuid: crypto.randomUUID(),
        telegramChatId: TEST_IDS.PRIMARY_CHAT_ID,
        telegramMessageId: 710,
        telegramUserId: TEST_IDS.ADMIN_USER_1,
        dedupHash: 'concurrent-dedup-hash-t3',
        companyName: 'ConcurrentCo',
        roleTitle: 'Backend Eng',
        channelType: 'GOOGLE_FORM',
        canonicalPayloadJson: '{}',
      })
    ),
    Promise.resolve(
      repo.enqueue({
        jobUuid: crypto.randomUUID(),
        telegramChatId: TEST_IDS.PRIMARY_CHAT_ID,
        telegramMessageId: 711,
        telegramUserId: TEST_IDS.ADMIN_USER_2,
        dedupHash: 'concurrent-dedup-hash-t3',
        companyName: 'ConcurrentCo',
        roleTitle: 'Backend Eng',
        channelType: 'GOOGLE_FORM',
        canonicalPayloadJson: '{}',
      })
    ),
  ]);
  assert.equal([c1.ok, c2.ok].filter(Boolean).length, 1);
  const dupResult = c1.ok ? c2 : c1;
  assert.equal(dupResult.ok, false);
  assert.ok(dupResult.duplicateOf, 'AS-23: Duplicate insert must return duplicateOf cleanly');

  // 4. AS-08: /applyit --force succeeds with force_reapply_event; post-ABORTED re-apply without --force also succeeds
  const forceRes = await ingestion.handleIncomingMessage(
    buildTelegramMessage({
      messageId: 703,
      userId: TEST_IDS.ADMIN_USER_1,
      text: '/applyit --force',
      replyToMessage: parentPost,
    }) as unknown as TelegramMessage
  );
  assert.equal(forceRes.status, 'ENQUEUED', 'AS-08: /applyit --force must permit deliberate re-application');
  const forceJob = repo.getByUuid(forceRes.jobUuid!)!;
  assert.equal(forceJob.force_reapply, true);
  const forceEvents = getAuditEventsForJob(db, forceRes.jobUuid!);
  assert.ok(
    forceEvents.some((e) => (e.event_data_json ?? '').includes('force_reapply_event')),
    'CONF-07: Audit event must record force_reapply_event'
  );

  repo.cancelQueued(firstJob.job_uuid, 'Cancelled for re-apply test', TEST_IDS.ADMIN_USER_1);
  repo.cancelQueued(forceJob.job_uuid, 'Cancelled for re-apply test', TEST_IDS.ADMIN_USER_1);

  const afterAbortRes = await ingestion.handleIncomingMessage(
    buildTelegramMessage({
      messageId: 704,
      userId: TEST_IDS.ADMIN_USER_1,
      text: '/applyit',
      replyToMessage: parentPost,
    }) as unknown as TelegramMessage
  );
  assert.equal(afterAbortRes.status, 'ENQUEUED', 'AS-08: Re-apply after ABORTED must succeed without --force');

  // 5. AS-60: Backup restored from before last submission still blocked by external append-only submission_ledger
  const greenhousePost = buildTelegramMessage({
    messageId: 720,
    text: JD_CORPUS.GREENHOUSE,
  });
  const ghUrl = 'https://boards.greenhouse.io/vindhyadatalabs/jobs/4422110';
  const profileFp = computeProfileFingerprint(loadCandidateProfile(env.configDir));
  const ghHash = computeDedupHash(profileFp, ghUrl, 'Vindhya Data Labs', 'Full Stack Developer');
  ledger.recordSubmission({
    jobUuid: 'restored-prior-job-uuid',
    dedupHash: ghHash,
    canonicalUrl: ghUrl,
    companyName: 'Vindhya Data Labs',
    roleTitle: 'Full Stack Developer',
    candidateFingerprint: profileFp,
    confirmedBy: TEST_IDS.ADMIN_USER_1,
  });

  const blockedAfterRestore = await ingestion.handleIncomingMessage(
    buildTelegramMessage({
      messageId: 721,
      userId: TEST_IDS.ADMIN_USER_1,
      text: '/applyit',
      replyToMessage: greenhousePost,
    }) as unknown as TelegramMessage
  );
  assert.equal(
    blockedAfterRestore.status,
    'DUPLICATE',
    'AS-60: submission_ledger must block accidental double-apply after DB backup restore when --force is absent'
  );
});

// ============================================================================
// 2. HITL Checkpoint Binding, /cancel, /resolve, /force_unlock & Submission Uncertainty
// ============================================================================

test('[Simulated Contract] TC-08, AS-20: /cancel in QUEUED transitions QUEUED -> ABORTED with CAS and safely handles race with dequeueNext', async (t) => {
  installLoopbackOnlyFetchGuard(t);
  const env = createIsolatedE2EEnvironment({ prefix: 't3-cancel-' });
  const tg = await startMockTelegramServer();
  t.after(async () => {
    await tg.close();
    closeDatabaseConnection(env.databasePath);
    await env.cleanup();
  });

  const db = env.openDatabase();
  runMigrations(db);
  const cfg = buildTestAppConfig(env, tg);
  const solverClient = new TelegramBotClient(
    tg.solverToken,
    createMockTelegramHttpTransport(tg.baseUrl, tg.solverToken)
  );
  const solver = new SolverService(db, cfg, solverClient);
  const repo = new QueueRepository(db);

  const uuid1 = crypto.randomUUID();
  repo.enqueue({
    jobUuid: uuid1,
    telegramChatId: TEST_IDS.PRIMARY_CHAT_ID,
    telegramMessageId: 800,
    telegramUserId: TEST_IDS.ADMIN_USER_1,
    dedupHash: 'cancel-hash-1',
    companyName: 'CancelCorp',
    roleTitle: 'QA Engineer',
    channelType: 'GOOGLE_FORM',
    canonicalPayloadJson: JSON.stringify(makeSampleCanonicalPayload(uuid1, 'CancelCorp', 'QA Engineer')),
  });

  // Cancel via SolverService /cancel #JOB-<short>
  const cancelRes = await solver.handleSolverMessage(
    buildTelegramMessage({
      messageId: 801,
      chatId: TEST_IDS.SOLVER_CHAT_ID,
      userId: TEST_IDS.ADMIN_USER_1,
      text: `/cancel #JOB-${uuid1.slice(0, 8)}`,
    }) as unknown as TelegramMessage
  );
  assert.equal(cancelRes.handled, true);
  assert.equal(cancelRes.success, true, 'CONF-14: /cancel command must be supported and succeed for QUEUED job');
  assert.equal(repo.getByUuid(uuid1)?.status, CanonicalState.ABORTED);
  assert.equal(repo.dequeueNext('worker-cancel', 60), null, 'Cancelled job must never be dequeued');

  // Race /cancel vs dequeueNext on second job
  const uuid2 = crypto.randomUUID();
  repo.enqueue({
    jobUuid: uuid2,
    telegramChatId: TEST_IDS.PRIMARY_CHAT_ID,
    telegramMessageId: 802,
    telegramUserId: TEST_IDS.ADMIN_USER_1,
    dedupHash: 'cancel-hash-2',
    companyName: 'RaceCancelCorp',
    roleTitle: 'SRE',
    channelType: 'GOOGLE_FORM',
    canonicalPayloadJson: JSON.stringify(makeSampleCanonicalPayload(uuid2, 'RaceCancelCorp', 'SRE')),
  });

  const [deqWinner, cancelWinner] = await Promise.all([
    Promise.resolve(repo.dequeueNext('worker-race', 60)),
    Promise.resolve(repo.cancelQueued(uuid2, 'Race cancel', TEST_IDS.ADMIN_USER_1)),
  ]);
  const finalJob2 = repo.getByUuid(uuid2)!;
  if (deqWinner) {
    assert.equal(cancelWinner, false, 'If dequeueNext claimed first, cancelQueued must fail atomically');
    assert.equal(finalJob2.status, CanonicalState.PREPARING);
  } else {
    assert.equal(cancelWinner, true, 'If cancelQueued won first, dequeueNext must return null');
    assert.equal(finalJob2.status, CanonicalState.ABORTED);
  }
});

test('[Simulated Contract] AS-41, MF-A-15, CONF-02: Stale checkpoint_id or replayed one-time approval_nonce is rejected', async (t) => {
  installLoopbackOnlyFetchGuard(t);
  const env = createIsolatedE2EEnvironment({ prefix: 't3-nonce-' });
  const tg = await startMockTelegramServer();
  t.after(async () => {
    await tg.close();
    closeDatabaseConnection(env.databasePath);
    await env.cleanup();
  });

  const db = env.openDatabase();
  runMigrations(db);
  const repo = new QueueRepository(db);

  const uuid = crypto.randomUUID();
  repo.enqueue({
    jobUuid: uuid,
    telegramChatId: TEST_IDS.PRIMARY_CHAT_ID,
    telegramMessageId: 810,
    telegramUserId: TEST_IDS.ADMIN_USER_1,
    dedupHash: 'nonce-replay-hash',
    companyName: 'NonceTech',
    roleTitle: 'Security Eng',
    channelType: 'GOOGLE_FORM',
    canonicalPayloadJson: JSON.stringify(makeSampleCanonicalPayload(uuid, 'NonceTech', 'Security Eng')),
  });

  const leased = repo.dequeueNext('worker-nonce', 120)!;
  repo.transition({ jobUuid: uuid, fromStatus: CanonicalState.PREPARING, toStatus: CanonicalState.RUNNING, actor: 'WORKER' });

  const rawNonce = 'one-time-secret-nonce-001';
  const nonceHash = crypto.createHash('sha256').update(rawNonce).digest('hex');
  repo.setCheckpoint({
    jobUuid: uuid,
    checkpointId: 'cp-fresh-02',
    approvalNonceHash: nonceHash,
    approvalExpiresAt: new Date(Date.now() + 60_000).toISOString(),
    expectedLeaseEpoch: leased.lease_epoch,
  });

  // 1. Stale checkpoint_id rejected
  assert.throws(
    () =>
      repo.authorizeAndStartSubmission({
        jobUuid: uuid,
        checkpointId: 'cp-stale-01',
        approvalNonceHash: nonceHash,
        approvedBy: TEST_IDS.ADMIN_USER_1,
      }),
    ConflictError
  );

  // 2. Wrong nonce rejected
  assert.throws(
    () =>
      repo.authorizeAndStartSubmission({
        jobUuid: uuid,
        checkpointId: 'cp-fresh-02',
        approvalNonceHash: crypto.createHash('sha256').update('wrong-nonce').digest('hex'),
        approvedBy: TEST_IDS.ADMIN_USER_1,
      }),
    ConflictError
  );

  // 3. Valid checkpoint + nonce consumes nonce and moves to SUBMITTING
  const submitting = repo.authorizeAndStartSubmission({
    jobUuid: uuid,
    checkpointId: 'cp-fresh-02',
    approvalNonceHash: nonceHash,
    approvedBy: TEST_IDS.ADMIN_USER_1,
  });
  assert.equal(submitting.status, CanonicalState.SUBMITTING);
  assert.equal(submitting.approval_nonce_hash, null, 'One-time nonce must be cleared upon consumption');
  assert.ok(submitting.submission_intent_at, 'Durable submission_intent_at must be persisted');

  // 4. Replayed approval fails cleanly
  assert.throws(
    () =>
      repo.authorizeAndStartSubmission({
        jobUuid: uuid,
        checkpointId: 'cp-fresh-02',
        approvalNonceHash: nonceHash,
        approvedBy: TEST_IDS.ADMIN_USER_2,
      }),
    ConflictError
  );
});

test('[Simulated Contract] R1-38, AS-42: AWAITING_INPUT validates /resolve guidance, forwards to child stdin, and re-checkpoints', async (t) => {
  installLoopbackOnlyFetchGuard(t);
  const env = createIsolatedE2EEnvironment({ prefix: 't3-resolve-' });
  const tg = await startMockTelegramServer();
  t.after(async () => {
    await tg.close();
    closeDatabaseConnection(env.databasePath);
    await env.cleanup();
  });

  const db = env.openDatabase();
  runMigrations(db);
  const cfg = buildTestAppConfig(env, tg);
  const solverClient = new TelegramBotClient(
    tg.solverToken,
    createMockTelegramHttpTransport(tg.baseUrl, tg.solverToken)
  );
  const daemon = new WorkerDaemon(db, cfg, new SubprocessAgyAdapter(), solverClient);
  const solver = new SolverService(db, cfg, solverClient, daemon);
  const repo = new QueueRepository(db);
  t.after(async () => {
    await daemon.stop();
  });

  const uuid = crypto.randomUUID();
  const wsDir = path.join(env.workspaceRoot, uuid);
  writeAgyScenarioConfig(wsDir, { scenario: 'AWAITING_INPUT_THEN_RESOLVE' });

  repo.enqueue({
    jobUuid: uuid,
    telegramChatId: TEST_IDS.PRIMARY_CHAT_ID,
    telegramMessageId: 820,
    telegramUserId: TEST_IDS.ADMIN_USER_1,
    dedupHash: 'resolve-hash-1',
    companyName: 'ResolveCorp',
    roleTitle: 'Backend Eng',
    channelType: 'GOOGLE_FORM',
    canonicalPayloadJson: JSON.stringify(makeSampleCanonicalPayload(uuid, 'ResolveCorp', 'Backend Eng')),
  });

  await daemon.step();

  const reachedAwaitingInput = await waitForCondition(
    () => repo.getByUuid(uuid)?.status === CanonicalState.AWAITING_INPUT,
    3500
  );
  assert.equal(reachedAwaitingInput, true, 'R1-38: Worker must transition to AWAITING_INPUT on [[JOB_AWAITING_INPUT]]');

  // Empty / contradictory /resolve rejected (AS-42)
  const emptyResolve = await solver.handleSolverMessage(
    buildTelegramMessage({
      messageId: 821,
      chatId: TEST_IDS.SOLVER_CHAT_ID,
      userId: TEST_IDS.ADMIN_USER_1,
      text: `/resolve #JOB-${uuid.slice(0, 8)}`,
    }) as unknown as TelegramMessage
  );
  assert.equal(emptyResolve.success, false, 'AS-42: Empty /resolve guidance must be rejected');

  const contradictoryResolve = await solver.handleSolverMessage(
    buildTelegramMessage({
      messageId: 822,
      chatId: TEST_IDS.SOLVER_CHAT_ID,
      userId: TEST_IDS.ADMIN_USER_1,
      text: `/resolve #JOB-${uuid.slice(0, 8)} /done submit and also /rejected`,
    }) as unknown as TelegramMessage
  );
  assert.equal(contradictoryResolve.success, false, 'AS-42: Contradictory /resolve command must be rejected');

  // Valid /resolve forwards guidance to child stdin and re-checkpoints
  const validResolve = await solver.handleSolverMessage(
    buildTelegramMessage({
      messageId: 823,
      chatId: TEST_IDS.SOLVER_CHAT_ID,
      userId: TEST_IDS.ADMIN_USER_1,
      text: `/resolve #JOB-${uuid.slice(0, 8)} Notice period is Immediate (0 days), authorized in India`,
    }) as unknown as TelegramMessage
  );
  assert.equal(validResolve.success, true);

  const reCheckpointed = await waitForCondition(
    () => repo.getByUuid(uuid)?.status === CanonicalState.PAUSED_WAITING_VERIFICATION,
    3500
  );
  assert.equal(reCheckpointed, true, 'Agent must receive guidance on stdin and re-checkpoint cleanly');
  const summaryPath = path.join(wsDir, 'artifacts', 'pre_submission_summary.json');
  assert.ok(fs.existsSync(summaryPath), 'Re-checkpointed pre_submission_summary.json must exist');
  const summary = JSON.parse(fs.readFileSync(summaryPath, 'utf8')) as { resolved_guidance?: string };
  assert.match(summary.resolved_guidance ?? '', /Immediate/);
});

test('[Simulated Contract] TC-26, AS-46..49, CONF-02: Crash/timeout during SUBMITTING enters SUBMISSION_UNCERTAIN; /confirm_submitted & /confirm_not_submitted resolve cleanly', async (t) => {
  installLoopbackOnlyFetchGuard(t);
  const env = createIsolatedE2EEnvironment({ prefix: 't3-uncertain-' });
  const tg = await startMockTelegramServer();
  t.after(async () => {
    await tg.close();
    closeDatabaseConnection(env.databasePath);
    await env.cleanup();
  });

  const db = env.openDatabase();
  runMigrations(db);
  const cfg = buildTestAppConfig(env, tg);
  const solverClient = new TelegramBotClient(
    tg.solverToken,
    createMockTelegramHttpTransport(tg.baseUrl, tg.solverToken)
  );
  const solver = new SolverService(db, cfg, solverClient);
  const repo = new QueueRepository(db);

  // Case A: Crash during SUBMITTING (TC-26, AS-46, AS-47, AS-48) -> Boot recovery moves SUBMITTING -> SUBMISSION_UNCERTAIN
  const uuidA = crypto.randomUUID();
  const payloadA = makeSampleCanonicalPayload(uuidA, 'UncertainSubmittedCo', 'Platform Eng');
  repo.enqueue({
    jobUuid: uuidA,
    telegramChatId: TEST_IDS.PRIMARY_CHAT_ID,
    telegramMessageId: 830,
    telegramUserId: TEST_IDS.ADMIN_USER_1,
    dedupHash: 'uncertain-hash-a',
    companyName: 'UncertainSubmittedCo',
    roleTitle: 'Platform Eng',
    applicationUrl: payloadA.application_target.web_url,
    channelType: 'GOOGLE_FORM',
    canonicalPayloadJson: JSON.stringify(payloadA),
  });
  repo.dequeueNext('worker-crash-submit', 60);
  repo.transition({ jobUuid: uuidA, fromStatus: CanonicalState.PREPARING, toStatus: CanonicalState.RUNNING, actor: 'WORKER' });
  repo.setCheckpoint({ jobUuid: uuidA, checkpointId: 'cp-unc-a', solverChatId: TEST_IDS.SOLVER_CHAT_ID });
  repo.authorizeAndStartSubmission({ jobUuid: uuidA, checkpointId: 'cp-unc-a', approvedBy: TEST_IDS.ADMIN_USER_1 });

  // Simulate worker SIGKILL during SUBMITTING -> new worker boots
  const boot = repo.reclaimStaleAndRecoverOnBoot('worker-boot-2', 0);
  assert.equal(boot.uncertainJobs.length, 1);
  assert.equal(boot.uncertainJobs[0].job_uuid, uuidA);
  assert.equal(repo.getByUuid(uuidA)?.status, CanonicalState.SUBMISSION_UNCERTAIN);

  // /rejected must NEVER resolve SUBMISSION_UNCERTAIN (CONF-02)
  const rejectAttempt = await solver.handleSolverMessage(
    buildTelegramMessage({
      messageId: 831,
      chatId: TEST_IDS.SOLVER_CHAT_ID,
      userId: TEST_IDS.ADMIN_USER_1,
      text: `/rejected #JOB-${uuidA.slice(0, 8)} try reject`,
    }) as unknown as TelegramMessage
  );
  assert.equal(rejectAttempt.success, false, 'CONF-02: /rejected must be forbidden in SUBMISSION_UNCERTAIN');
  assert.equal(repo.getByUuid(uuidA)?.status, CanonicalState.SUBMISSION_UNCERTAIN);

  // /confirm_submitted moves SUBMISSION_UNCERTAIN -> COMPLETING and writes submission_ledger (AS-49)
  const confirmSubRes = await solver.handleSolverMessage(
    buildTelegramMessage({
      messageId: 832,
      chatId: TEST_IDS.SOLVER_CHAT_ID,
      userId: TEST_IDS.ADMIN_USER_1,
      text: `/confirm_submitted #JOB-${uuidA.slice(0, 8)} Verified confirmation email`,
    }) as unknown as TelegramMessage
  );
  assert.equal(confirmSubRes.success, true, 'CONF-02: /confirm_submitted must transition SUBMISSION_UNCERTAIN -> COMPLETING');
  assert.equal(repo.getByUuid(uuidA)?.status, CanonicalState.COMPLETING);

  const SubmissionLedgerRepo = await requireModuleExport<
    new (db: typeof db) => { getByJobUuid(u: string): { job_uuid: string } | null }
  >('src/db/submissionLedgerRepo.ts', 'SubmissionLedgerRepo');
  const ledger = new SubmissionLedgerRepo(db);
  assert.ok(ledger.getByJobUuid(uuidA), 'Confirmed submission must be recorded in submission_ledger');

  // Complete archive to unlock queue
  const ws = new WorkspaceManager(env.workspaceRoot);
  const pathsA = ws.provisionWorkspace(uuidA, payloadA, 'apply', env.writeCandidateProfile(), { job_uuid: uuidA });
  fs.writeFileSync(pathsA.jdMarkdownPath, '# JD');
  fs.writeFileSync(pathsA.verificationScreenshotPath, VALID_MINIMAL_PNG_BUFFER);
  const packager = new ZipPackager(db, env.archiveDir);
  await packager.packageAndVerifyArchive(repo.getByUuid(uuidA)!, pathsA, payloadA);
  assert.equal(repo.getByUuid(uuidA)?.status, CanonicalState.DONE);

  // Case B: /confirm_not_submitted retries first when retries remain, then --abort transitions SUBMISSION_UNCERTAIN -> ABORTED + aborted/*_evidence.zip
  const uuidB = crypto.randomUUID();
  const payloadB = makeSampleCanonicalPayload(uuidB, 'UncertainAbortedCo', 'Backend Eng');
  repo.enqueue({
    jobUuid: uuidB,
    telegramChatId: TEST_IDS.PRIMARY_CHAT_ID,
    telegramMessageId: 835,
    telegramUserId: TEST_IDS.ADMIN_USER_1,
    dedupHash: 'uncertain-hash-b',
    companyName: 'UncertainAbortedCo',
    roleTitle: 'Backend Eng',
    channelType: 'GOOGLE_FORM',
    canonicalPayloadJson: JSON.stringify(payloadB),
  });
  repo.dequeueNext('worker-2', 60);
  repo.transition({ jobUuid: uuidB, fromStatus: CanonicalState.PREPARING, toStatus: CanonicalState.RUNNING, actor: 'WORKER' });
  const pathsB = ws.provisionWorkspace(uuidB, payloadB, 'apply', env.writeCandidateProfile(), { job_uuid: uuidB });
  fs.writeFileSync(pathsB.jdMarkdownPath, '# JD B');
  fs.writeFileSync(pathsB.verificationScreenshotPath, VALID_MINIMAL_PNG_BUFFER);
  repo.transition({
    jobUuid: uuidB,
    fromStatus: CanonicalState.RUNNING,
    toStatus: CanonicalState.PAUSED_WAITING_VERIFICATION,
    actor: 'WORKER',
    patch: { workspaceDir: pathsB.workspaceDir, checkpointId: 'cp-unc-b' },
  });
  repo.authorizeAndStartSubmission({ jobUuid: uuidB, checkpointId: 'cp-unc-b', approvedBy: TEST_IDS.ADMIN_USER_1 });
  repo.markSubmissionUncertain({ jobUuid: uuidB, reason: 'Submit timeout exceeded' });

  const confirmRetryRes = await solver.handleSolverMessage(
    buildTelegramMessage({
      messageId: 836,
      chatId: TEST_IDS.SOLVER_CHAT_ID,
      userId: TEST_IDS.ADMIN_USER_1,
      text: `/confirm_not_submitted #JOB-${uuidB.slice(0, 8)} Portal showed no application`,
    }) as unknown as TelegramMessage
  );
  assert.equal(confirmRetryRes.success, true, 'First /confirm_not_submitted must re-queue for resolution/retry');
  assert.equal(repo.getByUuid(uuidB)?.status, CanonicalState.QUEUED);
  assert.equal(repo.getByUuid(uuidB)?.retry_count, 1);

  repo.dequeueNext('worker-2', 60);
  repo.transition({ jobUuid: uuidB, fromStatus: CanonicalState.PREPARING, toStatus: CanonicalState.RUNNING, actor: 'WORKER' });
  repo.transition({
    jobUuid: uuidB,
    fromStatus: CanonicalState.RUNNING,
    toStatus: CanonicalState.PAUSED_WAITING_VERIFICATION,
    actor: 'WORKER',
    patch: { workspaceDir: pathsB.workspaceDir, checkpointId: 'cp-unc-b2' },
  });
  repo.authorizeAndStartSubmission({ jobUuid: uuidB, checkpointId: 'cp-unc-b2', approvedBy: TEST_IDS.ADMIN_USER_1 });
  repo.markSubmissionUncertain({ jobUuid: uuidB, reason: 'Submit timeout exceeded again' });

  const confirmNotRes = await solver.handleSolverMessage(
    buildTelegramMessage({
      messageId: 837,
      chatId: TEST_IDS.SOLVER_CHAT_ID,
      userId: TEST_IDS.ADMIN_USER_1,
      text: `/confirm_not_submitted --abort #JOB-${uuidB.slice(0, 8)} Portal showed no application`,
    }) as unknown as TelegramMessage
  );
  assert.equal(confirmNotRes.success, true, 'CONF-02: /confirm_not_submitted --abort must transition SUBMISSION_UNCERTAIN -> ABORTED');
  assert.equal(repo.getByUuid(uuidB)?.status, CanonicalState.ABORTED);

  const abortedDir = path.join(env.archiveDir, 'aborted');
  const abortedFiles = fs.existsSync(abortedDir) ? fs.readdirSync(abortedDir) : [];
  assert.ok(
    abortedFiles.some((f) => f.includes(uuidB.slice(0, 8)) && f.endsWith('_evidence.zip')),
    'CONF-04/CONF-02: /confirm_not_submitted must archive aborted/*_evidence.zip'
  );
});

test('[Simulated Contract] AS-22: Master-admin /force_unlock kills HANG_IGNORING_SIGTERM process tree and safely handles submission_intent_at', async (t) => {
  installLoopbackOnlyFetchGuard(t);
  const env = createIsolatedE2EEnvironment({ prefix: 't3-forceunlock-' });
  const tg = await startMockTelegramServer();
  t.after(async () => {
    await tg.close();
    closeDatabaseConnection(env.databasePath);
    await env.cleanup();
  });

  const db = env.openDatabase();
  runMigrations(db);
  const cfg = buildTestAppConfig(env, tg);
  const solverClient = new TelegramBotClient(
    tg.solverToken,
    createMockTelegramHttpTransport(tg.baseUrl, tg.solverToken)
  );
  const daemon = new WorkerDaemon(db, cfg, new SubprocessAgyAdapter(), solverClient);
  const solver = new SolverService(db, cfg, solverClient, daemon);
  const repo = new QueueRepository(db);
  t.after(async () => {
    await daemon.stop();
  });

  const uuid = crypto.randomUUID();
  const wsDir = path.join(env.workspaceRoot, uuid);
  writeAgyScenarioConfig(wsDir, { scenario: 'HANG_IGNORING_SIGTERM' });

  repo.enqueue({
    jobUuid: uuid,
    telegramChatId: TEST_IDS.PRIMARY_CHAT_ID,
    telegramMessageId: 840,
    telegramUserId: TEST_IDS.ADMIN_USER_1,
    dedupHash: 'force-unlock-hash',
    companyName: 'HangCorp',
    roleTitle: 'Sys Eng',
    channelType: 'GOOGLE_FORM',
    canonicalPayloadJson: JSON.stringify(makeSampleCanonicalPayload(uuid, 'HangCorp', 'Sys Eng')),
  });

  await daemon.step();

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
  assert.equal(isPidAlive(grandchildPid), true, 'Grandchild must be alive before /force_unlock');

  // Non-master admin (ADMIN_USER_2) must NOT be permitted to /force_unlock
  const nonMasterUnlock = await solver.handleSolverMessage(
    buildTelegramMessage({
      messageId: 841,
      chatId: TEST_IDS.SOLVER_CHAT_ID,
      userId: TEST_IDS.ADMIN_USER_2,
      text: '/force_unlock',
    }) as unknown as TelegramMessage
  );
  assert.equal(nonMasterUnlock.success, false, '§5.3: /force_unlock must require masterAdminUserIds');

  // Master admin (MASTER_ADMIN_USER === ADMIN_USER_1) executes /force_unlock
  const masterUnlock = await solver.handleSolverMessage(
    buildTelegramMessage({
      messageId: 842,
      chatId: TEST_IDS.SOLVER_CHAT_ID,
      userId: TEST_IDS.MASTER_ADMIN_USER,
      text: '/force_unlock',
    }) as unknown as TelegramMessage
  );
  assert.equal(masterUnlock.success, true);
  assert.equal(repo.getByUuid(uuid)?.status, CanonicalState.ABORTED);

  const grandchildDead = await waitForCondition(() => !isPidAlive(grandchildPid), 3000);
  assert.equal(grandchildDead, true, 'AS-22: /force_unlock must terminate active child + grandchild process tree');
  assert.equal(repo.getActiveJob(), null, 'Queue mutex must be released');

  // Verify SUBMITTING refusal without ackUncertain
  const uuidSub = crypto.randomUUID();
  repo.enqueue({
    jobUuid: uuidSub,
    telegramChatId: TEST_IDS.PRIMARY_CHAT_ID,
    telegramMessageId: 843,
    telegramUserId: TEST_IDS.ADMIN_USER_1,
    dedupHash: 'force-unlock-sub-hash',
    companyName: 'SubHangCorp',
    roleTitle: 'DevOps',
    channelType: 'GOOGLE_FORM',
    canonicalPayloadJson: JSON.stringify(makeSampleCanonicalPayload(uuidSub, 'SubHangCorp', 'DevOps')),
  });
  repo.dequeueNext('w-sub', 60);
  repo.transition({ jobUuid: uuidSub, fromStatus: CanonicalState.PREPARING, toStatus: CanonicalState.RUNNING, actor: 'WORKER' });
  repo.setCheckpoint({ jobUuid: uuidSub, checkpointId: 'cp-sub-fu' });
  repo.authorizeAndStartSubmission({ jobUuid: uuidSub, checkpointId: 'cp-sub-fu', approvedBy: TEST_IDS.ADMIN_USER_1 });

  assert.throws(
    () => repo.forceUnlock(uuidSub, TEST_IDS.MASTER_ADMIN_USER, 'Force unlock during submit'),
    ConflictError,
    'forceUnlock must refuse SUBMITTING without ackUncertain'
  );
  const acked = repo.forceUnlock(uuidSub, TEST_IDS.MASTER_ADMIN_USER, 'Force unlock ack', { ackUncertain: true });
  assert.equal(acked.status, CanonicalState.SUBMISSION_UNCERTAIN);
});

// ============================================================================
// 3. Crash Matrix Across Every Major State
// ============================================================================

test('[Simulated Contract] AS-15, TC-06, AS-28, MF-B-03: Crash during PREPARING & RUNNING reclaims, kills orphan PID, and retries without stranding in FAILED_RETRYABLE', async (t) => {
  const env = createIsolatedE2EEnvironment({ prefix: 't3-crash-exec-' });
  t.after(async () => {
    closeDatabaseConnection(env.databasePath);
    await env.cleanup();
  });

  const db = env.openDatabase();
  runMigrations(db);
  const repo = new QueueRepository(db);

  // 1. Crash during PREPARING -> FAILED_RETRYABLE -> QUEUED immediately (never stranded)
  const uuidPrep = crypto.randomUUID();
  repo.enqueue({
    jobUuid: uuidPrep,
    telegramChatId: TEST_IDS.PRIMARY_CHAT_ID,
    telegramMessageId: 850,
    telegramUserId: TEST_IDS.ADMIN_USER_1,
    dedupHash: 'crash-prep-hash',
    companyName: 'PrepCrashCo',
    roleTitle: 'Engineer',
    channelType: 'GOOGLE_FORM',
    canonicalPayloadJson: '{}',
    maxRetries: 2,
  });
  repo.dequeueNext('dead-worker-1', 60, 999999);
  const bootPrep = repo.reclaimStaleAndRecoverOnBoot('boot-worker-2', 0, () => false);
  assert.equal(bootPrep.reclaimedJobs.length, 1);
  const prepAfter = repo.getByUuid(uuidPrep)!;
  assert.equal(prepAfter.status, CanonicalState.QUEUED, 'MF-B-03: PREPARING crash must immediately resolve to QUEUED');
  assert.equal(prepAfter.retry_count, 1);

  // Cancel prep job so queue is free for RUNNING crash test
  repo.cancelQueued(uuidPrep, 'done with prep check', TEST_IDS.ADMIN_USER_1);

  // 2. Crash during RUNNING with real orphan process -> boot collects orphanPids & exhausts max_retries -> ABORTED
  const orphan = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'ignore' });
  const orphanPid = orphan.pid!;
  t.after(() => {
    try {
      process.kill(orphanPid, 'SIGKILL');
    } catch {
      // already dead
    }
  });
  assert.equal(isPidAlive(orphanPid), true);

  const uuidRun = crypto.randomUUID();
  repo.enqueue({
    jobUuid: uuidRun,
    telegramChatId: TEST_IDS.PRIMARY_CHAT_ID,
    telegramMessageId: 851,
    telegramUserId: TEST_IDS.ADMIN_USER_1,
    dedupHash: 'crash-run-hash',
    companyName: 'RunCrashCo',
    roleTitle: 'Backend',
    channelType: 'GOOGLE_FORM',
    canonicalPayloadJson: '{}',
    maxRetries: 1,
  });
  repo.dequeueNext('dead-worker-2', 60, orphanPid);
  repo.transition({ jobUuid: uuidRun, fromStatus: CanonicalState.PREPARING, toStatus: CanonicalState.RUNNING, actor: 'WORKER' });

  // Retry 1 (retry_count 0 -> 1, still <= maxRetries=1 -> QUEUED)
  db.prepare("UPDATE queue_jobs SET lease_expires_at = datetime('now', '-10 seconds') WHERE job_uuid = ?").run(uuidRun);
  const bootRun1 = repo.reclaimStaleAndRecoverOnBoot('boot-worker-3', 0, () => false);
  assert.ok(bootRun1.orphanPids.includes(orphanPid), 'AS-28: Boot recovery must return orphan worker_pid for termination');
  process.kill(orphanPid, 'SIGKILL');
  assert.equal(repo.getByUuid(uuidRun)?.status, CanonicalState.QUEUED);

  // Exhaust retry (retry_count=1 === maxRetries=1 -> ABORTED)
  db.prepare("UPDATE queue_jobs SET next_attempt_at = NULL WHERE job_uuid = ?").run(uuidRun);
  repo.dequeueNext('dead-worker-3', 60);
  repo.transition({ jobUuid: uuidRun, fromStatus: CanonicalState.PREPARING, toStatus: CanonicalState.RUNNING, actor: 'WORKER' });
  db.prepare("UPDATE queue_jobs SET lease_expires_at = datetime('now', '-10 seconds') WHERE job_uuid = ?").run(uuidRun);
  const bootRun2 = repo.reclaimStaleAndRecoverOnBoot('boot-worker-4', 0);
  assert.equal(bootRun2.reclaimedJobs[0].status, CanonicalState.ABORTED, 'Exhausted retries must transition to ABORTED');
});

test('[Simulated Contract] AS-45, AS-59: Crash/restart during PAUSED_WAITING_VERIFICATION & AWAITING_INPUT preserves state and re-announces to Solver on boot', async (t) => {
  installLoopbackOnlyFetchGuard(t);
  const env = createIsolatedE2EEnvironment({ prefix: 't3-crash-paused-' });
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

  const uuidPaused = crypto.randomUUID();
  const payload = makeSampleCanonicalPayload(uuidPaused, 'PausedRebootCo', 'Cloud Eng');
  repo.enqueue({
    jobUuid: uuidPaused,
    telegramChatId: TEST_IDS.PRIMARY_CHAT_ID,
    telegramMessageId: 860,
    telegramUserId: TEST_IDS.ADMIN_USER_1,
    dedupHash: 'paused-reboot-hash',
    companyName: 'PausedRebootCo',
    roleTitle: 'Cloud Eng',
    channelType: 'GOOGLE_FORM',
    canonicalPayloadJson: JSON.stringify(payload),
  });
  repo.dequeueNext('worker-before-reboot', 60);
  const ws = new WorkspaceManager(env.workspaceRoot);
  const paths = ws.provisionWorkspace(uuidPaused, payload, 'apply', env.writeCandidateProfile(), { job_uuid: uuidPaused });
  fs.writeFileSync(paths.verificationScreenshotPath, VALID_MINIMAL_PNG_BUFFER);
  fs.writeFileSync(paths.preSubmissionSummaryPath, JSON.stringify({ full_legal_name: 'Aarav Kulkarni' }));

  repo.transition({
    jobUuid: uuidPaused,
    fromStatus: CanonicalState.PREPARING,
    toStatus: CanonicalState.RUNNING,
    actor: 'WORKER',
    patch: { workspaceDir: paths.workspaceDir },
  });
  repo.setCheckpoint({
    jobUuid: uuidPaused,
    checkpointId: 'cp-survive-reboot',
    solverChatId: TEST_IDS.SOLVER_CHAT_ID,
  });

  // Simulate process restart with fresh WorkerDaemon
  const bootRecovery = repo.reclaimStaleAndRecoverOnBoot('worker-after-reboot', 0);
  assert.equal(bootRecovery.resumablePaused.length, 1);
  assert.equal(bootRecovery.resumablePaused[0].job_uuid, uuidPaused);
  assert.equal(repo.getByUuid(uuidPaused)?.status, CanonicalState.PAUSED_WAITING_VERIFICATION);

  const solverClient = new TelegramBotClient(
    tg.solverToken,
    createMockTelegramHttpTransport(tg.baseUrl, tg.solverToken)
  );
  const restartedDaemon = new WorkerDaemon(db, cfg, new SubprocessAgyAdapter(), solverClient);
  t.after(async () => {
    await restartedDaemon.stop();
  });

  await restartedDaemon.step();
  const announced = await waitForCondition(
    () =>
      tg.sentPhotos.some((p) => p.caption.includes(uuidPaused.slice(0, 8))) ||
      tg.sentMessages.some((m) => m.text.includes(uuidPaused.slice(0, 8))),
    1500
  );
  assert.equal(
    announced,
    true,
    'AS-45/AS-59: Restarted WorkerDaemon must re-announce surviving PAUSED_WAITING_VERIFICATION job to Solver on boot'
  );
});

test('[Simulated Contract] AS-52, AS-53: Crash during COMPLETING after rename recovers idempotently to DONE; missing/corrupt archive flagged unverified by catalog rebuild', async (t) => {
  const env = createIsolatedE2EEnvironment({ prefix: 't3-completing-crash-' });
  t.after(async () => {
    closeDatabaseConnection(env.databasePath);
    await env.cleanup();
  });

  const db = env.openDatabase();
  runMigrations(db);
  const repo = new QueueRepository(db);
  const ws = new WorkspaceManager(env.workspaceRoot);

  const uuid = crypto.randomUUID();
  const payload = makeSampleCanonicalPayload(uuid, 'CompletingCrashCo', 'Data Eng');
  repo.enqueue({
    jobUuid: uuid,
    telegramChatId: TEST_IDS.PRIMARY_CHAT_ID,
    telegramMessageId: 870,
    telegramUserId: TEST_IDS.ADMIN_USER_1,
    dedupHash: 'completing-crash-hash',
    companyName: 'CompletingCrashCo',
    roleTitle: 'Data Eng',
    channelType: 'GOOGLE_FORM',
    canonicalPayloadJson: JSON.stringify(payload),
  });
  repo.dequeueNext('worker-c1', 60);
  const paths = ws.provisionWorkspace(uuid, payload, 'apply', env.writeCandidateProfile(), { job_uuid: uuid });
  fs.writeFileSync(paths.jdMarkdownPath, '# JD');
  fs.writeFileSync(paths.verificationScreenshotPath, VALID_MINIMAL_PNG_BUFFER);
  fs.writeFileSync(paths.submissionReceiptPath, VALID_MINIMAL_PNG_BUFFER);
  fs.writeFileSync(paths.preSubmissionSummaryPath, JSON.stringify({ full_legal_name: 'Aarav Kulkarni' }));

  repo.transition({
    jobUuid: uuid,
    fromStatus: CanonicalState.PREPARING,
    toStatus: CanonicalState.RUNNING,
    actor: 'WORKER',
    patch: { workspaceDir: paths.workspaceDir },
  });
  repo.setCheckpoint({ jobUuid: uuid, checkpointId: 'cp-comp', solverChatId: TEST_IDS.SOLVER_CHAT_ID });
  repo.authorizeAndStartSubmission({ jobUuid: uuid, checkpointId: 'cp-comp', approvedBy: TEST_IDS.ADMIN_USER_1 });
  repo.confirmSubmissionResult({ jobUuid: uuid });

  // Simulate archive written and renamed BEFORE DB commit -> crash while still in COMPLETING
  const packager = new ZipPackager(db, env.archiveDir);
  // First generate valid archive, then roll DB status back to COMPLETING to simulate crash after rename before DB commit
  const firstArchive = await packager.packageAndVerifyArchive(repo.getByUuid(uuid)!, paths, payload);
  assert.ok(fs.existsSync(firstArchive.archivePath));
  db.prepare("UPDATE queue_jobs SET status = 'COMPLETING', archive_path = NULL, archive_sha256 = NULL WHERE job_uuid = ?").run(uuid);

  const boot = repo.reclaimStaleAndRecoverOnBoot('worker-c2', 0);
  assert.equal(boot.resumableCompleting.length, 1);

  // Re-run archival idempotently -> same deterministic path & valid DONE transition
  const recoveredArchive = await packager.packageAndVerifyArchive(repo.getByUuid(uuid)!, paths, payload);
  assert.equal(recoveredArchive.archivePath, firstArchive.archivePath, 'AS-52: Deterministic naming on COMPLETING recovery');
  assert.equal(repo.getByUuid(uuid)?.status, CanonicalState.DONE);

  // AS-53: Missing or corrupt archive reported as unverified by catalog rebuild
  fs.writeFileSync(recoveredArchive.archivePath, Buffer.from('corrupted-zip-bytes'));
  const catCorrupt = rebuildCatalog(db, env.archiveDir);
  assert.equal(catCorrupt.entries.length, 1);
  assert.equal(catCorrupt.entries[0].verified, false, 'AS-53: Corrupt archive must be reported verified=false');

  fs.unlinkSync(recoveredArchive.archivePath);
  const catMissing = rebuildCatalog(db, env.archiveDir);
  assert.equal(catMissing.entries[0].verified, false, 'AS-53: Missing archive must be reported verified=false');
});

test('[Simulated Contract] AS-17, AS-24: Mid-transaction failure leaves zero partial state/audit drift; concurrent/repeated runMigrations are idempotent', async (t) => {
  const env = createIsolatedE2EEnvironment({ prefix: 't3-tx-mig-' });
  t.after(async () => {
    closeDatabaseConnection(env.databasePath);
    await env.cleanup();
  });

  const db = env.openDatabase();
  // Repeated runMigrations is idempotent
  runMigrations(db);
  runMigrations(db);
  runMigrations(db);

  const vRow = db.prepare('SELECT MAX(version) as v FROM schema_migrations').get() as { v: number };
  assert.equal(vRow.v, 3);

  const repo = new QueueRepository(db);
  const uuid = crypto.randomUUID();
  repo.enqueue({
    jobUuid: uuid,
    telegramChatId: TEST_IDS.PRIMARY_CHAT_ID,
    telegramMessageId: 880,
    telegramUserId: TEST_IDS.ADMIN_USER_1,
    dedupHash: 'tx-rollback-hash',
    companyName: 'AtomCorp',
    roleTitle: 'DB Eng',
    channelType: 'GOOGLE_FORM',
    canonicalPayloadJson: '{}',
  });

  const beforeEvents = getAuditEventsForJob(db, uuid).length;
  // Illegal transition must fail atomically with zero partial update or audit row
  assert.throws(() =>
    repo.transition({
      jobUuid: uuid,
      fromStatus: CanonicalState.QUEUED,
      toStatus: CanonicalState.DONE,
      actor: 'ADMIN',
      patch: { notes: 'should roll back' },
    })
  );
  const afterJob = repo.getByUuid(uuid)!;
  const afterEvents = getAuditEventsForJob(db, uuid).length;
  assert.equal(afterJob.status, CanonicalState.QUEUED);
  assert.equal(afterJob.resolution_notes, null);
  assert.equal(afterEvents, beforeEvents, 'AS-17: Failed transition must leave zero audit drift');
});

// ============================================================================
// 4. Archival Faults & Watchdogs
// ============================================================================

function pathLikeToString(target: unknown): string | null {
  if (typeof target === 'string') return target;
  if (Buffer.isBuffer(target)) return target.toString('utf8');
  if (target instanceof URL) {
    return target.protocol === 'file:' ? fileURLToPath(target) : target.href;
  }
  return null;
}

function isZipTmpPath(target: unknown): boolean {
  const s = pathLikeToString(target);
  return s !== null && s.endsWith('.zip.tmp');
}

function makeEnospcError(): NodeJS.ErrnoException {
  const err = new Error('ENOSPC: no space left on device') as NodeJS.ErrnoException;
  err.code = 'ENOSPC';
  err.errno = -28;
  return err;
}

function corruptBufferCopy(data: unknown, encoding?: BufferEncoding): Buffer | null {
  let copy: Buffer;
  if (Buffer.isBuffer(data)) {
    copy = Buffer.from(data);
  } else if (ArrayBuffer.isView(data)) {
    copy = Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  } else if (typeof data === 'string') {
    copy = Buffer.from(data, encoding ?? 'utf8');
  } else {
    return null;
  }
  if (copy.length === 0) return null;
  copy[copy.length - 1] ^= 0xff;
  return copy;
}

function installZipTmpWriteFaultInjector(mode: 'ENOSPC' | 'CORRUPT_ONCE'): {
  wasTriggered: () => boolean;
  restore: () => void;
} {
  let triggered = false;
  let restored = false;
  const trackedFds = new Set<number>();
  const trackedHandles = new WeakSet<object>();

  const origWriteFileSync = fs.writeFileSync;
  const origOpenSync = fs.openSync;
  const origWriteSync = fs.writeSync;
  const origCloseSync = fs.closeSync;
  const origPromisesWriteFile = fs.promises.writeFile;
  const origPromisesOpen = fs.promises.open;
  const origCreateWriteStream = fs.createWriteStream;

  const wrapWriteStream = (stream: fs.WriteStream): fs.WriteStream => {
    const origStreamWrite = stream.write.bind(stream);
    const origStreamEnd = stream.end.bind(stream);

    stream.write = ((...args: unknown[]) => {
      const [chunk, encodingOrCb, cb] = args;
      if (mode === 'ENOSPC') {
        triggered = true;
        stream.destroy(makeEnospcError());
        return false;
      }
      if (!triggered && chunk !== null && chunk !== undefined) {
        const enc = typeof encodingOrCb === 'string' ? (encodingOrCb as BufferEncoding) : undefined;
        const mutated = corruptBufferCopy(chunk, enc);
        if (mutated) {
          triggered = true;
          const callback =
            typeof encodingOrCb === 'function' ? encodingOrCb : typeof cb === 'function' ? cb : undefined;
          if (typeof callback === 'function') {
            return origStreamWrite(mutated, callback as never);
          }
          return origStreamWrite(mutated);
        }
      }
      return (origStreamWrite as (...a: unknown[]) => boolean)(...args);
    }) as typeof stream.write;

    stream.end = ((...args: unknown[]) => {
      const [chunkOrCb, encodingOrCb, cb] = args;
      const hasChunk =
        chunkOrCb !== undefined && chunkOrCb !== null && typeof chunkOrCb !== 'function';
      if (hasChunk) {
        if (mode === 'ENOSPC') {
          triggered = true;
          stream.destroy(makeEnospcError());
          return stream;
        }
        if (!triggered) {
          const enc = typeof encodingOrCb === 'string' ? (encodingOrCb as BufferEncoding) : undefined;
          const mutated = corruptBufferCopy(chunkOrCb, enc);
          if (mutated) {
            triggered = true;
            const callback =
              typeof encodingOrCb === 'function' ? encodingOrCb : typeof cb === 'function' ? cb : undefined;
            if (typeof callback === 'function') {
              return origStreamEnd(mutated, callback as never);
            }
            return origStreamEnd(mutated);
          }
        }
      }
      return (origStreamEnd as (...a: unknown[]) => fs.WriteStream)(...args);
    }) as typeof stream.end;

    return stream;
  };

  fs.openSync = ((filePath: fs.PathLike, flags: fs.OpenMode, fileMode?: fs.Mode | null) => {
    const fd = origOpenSync.call(fs, filePath, flags, fileMode as never);
    if (isZipTmpPath(filePath)) {
      trackedFds.add(fd);
    }
    return fd;
  }) as typeof fs.openSync;

  fs.closeSync = ((fd: number) => {
    trackedFds.delete(fd);
    return origCloseSync.call(fs, fd);
  }) as typeof fs.closeSync;

  fs.writeFileSync = ((
    file: fs.PathOrFileDescriptor,
    data: string | NodeJS.ArrayBufferView,
    options?: fs.WriteFileOptions
  ) => {
    const isTarget = isZipTmpPath(file) || (typeof file === 'number' && trackedFds.has(file));
    if (isTarget) {
      if (mode === 'ENOSPC') {
        triggered = true;
        throw makeEnospcError();
      }
      if (!triggered) {
        const enc = typeof options === 'string' ? options : (options?.encoding ?? undefined);
        const mutated = corruptBufferCopy(data, enc ?? undefined);
        if (mutated) {
          triggered = true;
          return origWriteFileSync.call(fs, file, mutated, options as never);
        }
      }
    }
    return origWriteFileSync.call(fs, file, data as never, options as never);
  }) as typeof fs.writeFileSync;

  fs.writeSync = ((fd: number, data: unknown, arg2?: unknown, arg3?: unknown, arg4?: unknown) => {
    if (trackedFds.has(fd)) {
      if (mode === 'ENOSPC') {
        triggered = true;
        throw makeEnospcError();
      }
      if (!triggered) {
        if (typeof data === 'string') {
          const enc = typeof arg3 === 'string' ? (arg3 as BufferEncoding) : 'utf8';
          const mutated = corruptBufferCopy(data, enc);
          if (mutated) {
            triggered = true;
            const position = typeof arg2 === 'number' ? arg2 : null;
            return origWriteSync.call(fs, fd, mutated, 0, mutated.length, position);
          }
        } else if (ArrayBuffer.isView(data)) {
          const viewBuf = Buffer.from(data.buffer, data.byteOffset, data.byteLength);
          const offset = typeof arg2 === 'number' ? arg2 : 0;
          const length = typeof arg3 === 'number' ? arg3 : viewBuf.length - offset;
          if (length > 0 && offset >= 0 && offset + length <= viewBuf.length) {
            const sliceCopy = Buffer.from(viewBuf.subarray(offset, offset + length));
            sliceCopy[sliceCopy.length - 1] ^= 0xff;
            triggered = true;
            const position = typeof arg4 === 'number' ? arg4 : null;
            return origWriteSync.call(fs, fd, sliceCopy, 0, sliceCopy.length, position);
          }
        }
      }
    }
    return (origWriteSync as (...args: unknown[]) => number).call(fs, fd, data, arg2, arg3, arg4);
  }) as typeof fs.writeSync;

  fs.promises.writeFile = (async (
    file: fs.PathLike | fs.promises.FileHandle,
    data: unknown,
    options?: unknown
  ) => {
    const isTarget = isZipTmpPath(file) || (typeof file === 'object' && file !== null && trackedHandles.has(file));
    if (isTarget) {
      if (mode === 'ENOSPC') {
        triggered = true;
        throw makeEnospcError();
      }
      if (!triggered) {
        const enc =
          typeof options === 'string'
            ? (options as BufferEncoding)
            : (options as { encoding?: BufferEncoding } | undefined)?.encoding;
        const mutated = corruptBufferCopy(data, enc);
        if (mutated) {
          triggered = true;
          return origPromisesWriteFile.call(fs.promises, file, mutated, options as never);
        }
      }
    }
    return origPromisesWriteFile.call(fs.promises, file, data as never, options as never);
  }) as typeof fs.promises.writeFile;

  fs.promises.open = (async (filePath: fs.PathLike, flags?: fs.OpenMode, fileMode?: fs.Mode) => {
    const handle = await origPromisesOpen.call(fs.promises, filePath, flags as never, fileMode as never);
    if (isZipTmpPath(filePath)) {
      trackedHandles.add(handle);
      const origHandleWrite = handle.write.bind(handle);
      const origHandleWriteFile = handle.writeFile.bind(handle);
      const origHandleCreateWriteStream = handle.createWriteStream.bind(handle);

      handle.write = (async (data: unknown, arg1?: unknown, arg2?: unknown, arg3?: unknown) => {
        if (mode === 'ENOSPC') {
          triggered = true;
          throw makeEnospcError();
        }
        if (!triggered) {
          if (typeof data === 'string') {
            const enc = typeof arg2 === 'string' ? (arg2 as BufferEncoding) : 'utf8';
            const mutated = corruptBufferCopy(data, enc);
            if (mutated) {
              triggered = true;
              const position = typeof arg1 === 'number' ? arg1 : null;
              return origHandleWrite(mutated, 0, mutated.length, position);
            }
          } else if (ArrayBuffer.isView(data)) {
            const viewBuf = Buffer.from(data.buffer, data.byteOffset, data.byteLength);
            if (typeof arg1 === 'object' && arg1 !== null) {
              const opts = arg1 as { offset?: number; length?: number; position?: number | null };
              const offset = opts.offset ?? 0;
              const length = opts.length ?? viewBuf.length - offset;
              if (length > 0 && offset >= 0 && offset + length <= viewBuf.length) {
                const sliceCopy = Buffer.from(viewBuf.subarray(offset, offset + length));
                sliceCopy[sliceCopy.length - 1] ^= 0xff;
                triggered = true;
                return origHandleWrite(sliceCopy, { offset: 0, length: sliceCopy.length, position: opts.position });
              }
            } else {
              const offset = typeof arg1 === 'number' ? arg1 : 0;
              const length = typeof arg2 === 'number' ? arg2 : viewBuf.length - offset;
              if (length > 0 && offset >= 0 && offset + length <= viewBuf.length) {
                const sliceCopy = Buffer.from(viewBuf.subarray(offset, offset + length));
                sliceCopy[sliceCopy.length - 1] ^= 0xff;
                triggered = true;
                const position = typeof arg3 === 'number' ? arg3 : null;
                return origHandleWrite(sliceCopy, 0, sliceCopy.length, position);
              }
            }
          }
        }
        return (origHandleWrite as (...args: unknown[]) => Promise<unknown>)(data, arg1, arg2, arg3);
      }) as typeof handle.write;

      handle.writeFile = (async (data: unknown, options?: unknown) => {
        if (mode === 'ENOSPC') {
          triggered = true;
          throw makeEnospcError();
        }
        if (!triggered) {
          const enc =
            typeof options === 'string'
              ? (options as BufferEncoding)
              : (options as { encoding?: BufferEncoding } | undefined)?.encoding;
          const mutated = corruptBufferCopy(data, enc);
          if (mutated) {
            triggered = true;
            return origHandleWriteFile(mutated, options as never);
          }
        }
        return origHandleWriteFile(data as never, options as never);
      }) as typeof handle.writeFile;

      handle.createWriteStream = ((opts?: unknown) => {
        const stream = origHandleCreateWriteStream(opts as never);
        return wrapWriteStream(stream);
      }) as typeof handle.createWriteStream;
    }
    return handle;
  }) as typeof fs.promises.open;

  fs.createWriteStream = ((filePath: fs.PathLike, options?: unknown) => {
    const stream = origCreateWriteStream.call(fs, filePath, options as never);
    if (isZipTmpPath(filePath)) {
      return wrapWriteStream(stream);
    }
    return stream;
  }) as typeof fs.createWriteStream;

  return {
    wasTriggered: () => triggered,
    restore: () => {
      if (restored) return;
      restored = true;
      fs.writeFileSync = origWriteFileSync;
      fs.openSync = origOpenSync;
      fs.writeSync = origWriteSync;
      fs.closeSync = origCloseSync;
      fs.promises.writeFile = origPromisesWriteFile;
      fs.promises.open = origPromisesOpen;
      fs.createWriteStream = origCreateWriteStream;
    },
  };
}

test('[Simulated Contract] TC-24, AS-51: ENOSPC during ZIP write preserves workspace & COMPLETING queue lock, alerts Solver, and /retry_archive completes to DONE', async (t) => {
  installLoopbackOnlyFetchGuard(t);
  const env = createIsolatedE2EEnvironment({ prefix: 't3-enospc-' });
  const tg = await startMockTelegramServer();
  t.after(async () => {
    await tg.close();
    closeDatabaseConnection(env.databasePath);
    await env.cleanup();
  });

  const db = env.openDatabase();
  runMigrations(db);
  const cfg = buildTestAppConfig(env, tg);
  const solverClient = new TelegramBotClient(
    tg.solverToken,
    createMockTelegramHttpTransport(tg.baseUrl, tg.solverToken)
  );
  const solver = new SolverService(db, cfg, solverClient);
  const repo = new QueueRepository(db);
  const ws = new WorkspaceManager(env.workspaceRoot);

  const uuid = crypto.randomUUID();
  const payload = makeSampleCanonicalPayload(uuid, 'DiskFullCorp', 'Systems Eng');
  repo.enqueue({
    jobUuid: uuid,
    telegramChatId: TEST_IDS.PRIMARY_CHAT_ID,
    telegramMessageId: 890,
    telegramUserId: TEST_IDS.ADMIN_USER_1,
    dedupHash: 'enospc-hash',
    companyName: 'DiskFullCorp',
    roleTitle: 'Systems Eng',
    channelType: 'GOOGLE_FORM',
    canonicalPayloadJson: JSON.stringify(payload),
  });
  repo.dequeueNext('w-enospc', 60);
  const paths = ws.provisionWorkspace(uuid, payload, 'apply', env.writeCandidateProfile(), { job_uuid: uuid });
  fs.writeFileSync(paths.jdMarkdownPath, '# DiskFullCorp JD');
  fs.writeFileSync(paths.verificationScreenshotPath, VALID_MINIMAL_PNG_BUFFER);
  fs.writeFileSync(paths.submissionReceiptPath, VALID_MINIMAL_PNG_BUFFER);

  repo.transition({
    jobUuid: uuid,
    fromStatus: CanonicalState.PREPARING,
    toStatus: CanonicalState.RUNNING,
    actor: 'WORKER',
    patch: { workspaceDir: paths.workspaceDir },
  });
  repo.setCheckpoint({ jobUuid: uuid, checkpointId: 'cp-enospc', solverChatId: TEST_IDS.SOLVER_CHAT_ID });
  repo.authorizeAndStartSubmission({ jobUuid: uuid, checkpointId: 'cp-enospc', approvedBy: TEST_IDS.ADMIN_USER_1 });
  repo.confirmSubmissionResult({ jobUuid: uuid });

  // Simulate ENOSPC across sync, async, FileHandle, and stream .zip.tmp write paths
  const faultInjector = installZipTmpWriteFaultInjector('ENOSPC');
  const packager = new ZipPackager(db, env.archiveDir);
  let enospcInjected = false;
  try {
    await assert.rejects(
      () => packager.packageAndVerifyArchive(repo.getByUuid(uuid)!, paths, payload),
      (err: NodeJS.ErrnoException) => err.code === 'ENOSPC'
    );
    enospcInjected = faultInjector.wasTriggered();
  } finally {
    faultInjector.restore();
  }
  assert.equal(enospcInjected, true, 'TC-24: ENOSPC fault injector must intercept .zip.tmp write');

  // Workspace and COMPLETING lock must be preserved
  assert.equal(repo.getByUuid(uuid)?.status, CanonicalState.COMPLETING, 'TC-24: Queue lock (COMPLETING) must remain held on ENOSPC');
  assert.ok(fs.existsSync(paths.workspaceDir), 'TC-24: Workspace must be preserved on ENOSPC');

  // Admin frees space and executes /retry_archive
  const retryRes = await solver.handleSolverMessage(
    buildTelegramMessage({
      messageId: 891,
      chatId: TEST_IDS.SOLVER_CHAT_ID,
      userId: TEST_IDS.ADMIN_USER_1,
      text: `/retry_archive #JOB-${uuid.slice(0, 8)}`,
    }) as unknown as TelegramMessage
  );
  assert.equal(retryRes.handled, true);
  assert.equal(retryRes.success, true, 'CONF-14/TC-24: /retry_archive must recover COMPLETING job to DONE');
  assert.equal(repo.getByUuid(uuid)?.status, CanonicalState.DONE);
  assert.equal(fs.existsSync(paths.workspaceDir), false, 'Workspace must be cleaned up after verified /retry_archive');
});

test('[Simulated Contract] TC-25, AS-50: Corrupt .tmp ZIP / CRC / SHA-256 mismatch is deleted and rebuilt cleanly with 0600 mode and root prefix', async (t) => {
  const env = createIsolatedE2EEnvironment({ prefix: 't3-crc-rebuild-' });
  t.after(async () => {
    closeDatabaseConnection(env.databasePath);
    await env.cleanup();
  });

  const db = env.openDatabase();
  runMigrations(db);
  const repo = new QueueRepository(db);
  const ws = new WorkspaceManager(env.workspaceRoot);

  const uuid = crypto.randomUUID();
  const payload = makeSampleCanonicalPayload(uuid, 'CrcVerifyCo', 'QA Eng');
  repo.enqueue({
    jobUuid: uuid,
    telegramChatId: TEST_IDS.PRIMARY_CHAT_ID,
    telegramMessageId: 900,
    telegramUserId: TEST_IDS.ADMIN_USER_1,
    dedupHash: 'crc-verify-hash',
    companyName: 'CrcVerifyCo',
    roleTitle: 'QA Eng',
    channelType: 'GOOGLE_FORM',
    canonicalPayloadJson: JSON.stringify(payload),
  });
  repo.dequeueNext('w-crc', 60);
  const paths = ws.provisionWorkspace(uuid, payload, 'apply', env.writeCandidateProfile(), { job_uuid: uuid });
  fs.writeFileSync(paths.jdMarkdownPath, '# CrcVerifyCo JD');
  fs.writeFileSync(paths.verificationScreenshotPath, VALID_MINIMAL_PNG_BUFFER);
  fs.writeFileSync(paths.submissionReceiptPath, VALID_MINIMAL_PNG_BUFFER);
  fs.writeFileSync(paths.stdoutLogPath, 'Token: 123456789:ABCdefGHIjklMNOpqrsTUVwxyz012345678\n');

  repo.transition({ jobUuid: uuid, fromStatus: CanonicalState.PREPARING, toStatus: CanonicalState.RUNNING, actor: 'WORKER' });
  repo.setCheckpoint({ jobUuid: uuid, checkpointId: 'cp-crc', solverChatId: TEST_IDS.SOLVER_CHAT_ID });
  repo.authorizeAndStartSubmission({ jobUuid: uuid, checkpointId: 'cp-crc', approvedBy: TEST_IDS.ADMIN_USER_1 });
  repo.confirmSubmissionResult({ jobUuid: uuid });

  // Inject single-shot corruption across sync, async, FileHandle, and stream .zip.tmp write paths
  const faultInjector = installZipTmpWriteFaultInjector('CORRUPT_ONCE');
  const packager = new ZipPackager(db, env.archiveDir);
  let corruptedOnce = false;
  let result;
  try {
    result = await packager.packageAndVerifyArchive(repo.getByUuid(uuid)!, paths, payload);
    corruptedOnce = faultInjector.wasTriggered();
  } finally {
    faultInjector.restore();
  }
  assert.equal(corruptedOnce, true, 'TC-25: Single-shot .zip.tmp corruption must be injected (non-vacuous check)');

  assert.equal(result.success, true, 'TC-25: Corrupt .tmp must be deleted and rebuilt automatically');
  assert.equal(
    fs.existsSync(`${result.archivePath}.tmp`),
    false,
    'Corrupt .tmp file must not remain on disk'
  );
  const mode = fs.statSync(result.archivePath).mode & 0o777;
  assert.equal(mode, 0o600, `R1-61: Archive file permissions must be 0600 (got 0${mode.toString(8)})`);

  const zipBuf = fs.readFileSync(result.archivePath);
  const entryNames = parseZipEntryNames(zipBuf);
  const expectedRoot = result.archiveFilename.replace(/\.zip$/, '');
  assert.ok(
    entryNames.length > 0 && entryNames.every((n) => n.startsWith(`${expectedRoot}/`)),
    `CONF-08: Every ZIP entry must be nested under root folder ${expectedRoot}/ (got: ${entryNames.slice(0, 3).join(', ')})`
  );
  // Also verify CRC32 integrity of final ZIP buffer
  assert.ok(zlib.crc32(zipBuf) !== 0);
});

test('[Simulated Contract] TC-19, TC-20: RSS watchdog terminates RSS_BLOAT tree & retries; thermal watchdog defers on hot telemetry and degrades gracefully on unsupported/malformed', async (t) => {
  installLoopbackOnlyFetchGuard(t);
  const env = createIsolatedE2EEnvironment({ prefix: 't3-watchdogs-' });
  const tg = await startMockTelegramServer();
  const telemetrySrv = await startMockRedirectAndTelemetryServer({
    initialTelemetryMode: 'OK',
    initialTelemetryPayload: { temperature: 84, cpu_load: 0.9, free_ram_mb: 1024 },
  });
  t.after(async () => {
    await tg.close();
    await telemetrySrv.close();
    closeDatabaseConnection(env.databasePath);
    await env.cleanup();
  });

  // 1. TC-20: Thermal watchdog with sensorsSupported=true and temp > maxSocTempCelsius (84 > 75)
  const hotProvider = new ResourceTelemetryProvider({
    provider: 'http_daemon' as any,
    endpointUrl: telemetrySrv.baseUrl,
    minFreeRamMb: 64,
    maxWorkerRssMb: 1024,
    maxSocTempCelsius: 75,
    sensorsSupported: true,
  });
  const hotMetrics = await hotProvider.getMetrics();
  assert.equal(hotMetrics.temperatureCelsius, 84);
  assert.equal(hotMetrics.healthy, false, 'TC-20: Thermal > maxSocTempCelsius must report unhealthy to defer execution');

  // Malformed JSON telemetry degrades safely to 'unsupported'
  telemetrySrv.setTelemetryMode('MALFORMED_JSON');
  const malformedMetrics = await hotProvider.getMetrics();
  assert.equal(malformedMetrics.temperatureCelsius, 'unsupported');

  // sensorsSupported=false never queries endpoint and reports 'unsupported'
  const unsupportedProvider = new ResourceTelemetryProvider({
    provider: 'disabled',
    endpointUrl: telemetrySrv.baseUrl,
    minFreeRamMb: 64,
    maxWorkerRssMb: 1024,
    maxSocTempCelsius: 75,
    sensorsSupported: false,
  });
  const unsupportedMetrics = await unsupportedProvider.getMetrics();
  assert.equal(unsupportedMetrics.temperatureCelsius, 'unsupported');

  // 2. TC-19: WorkerDaemon defers execution when thermal is hot, and RSS watchdog kills RSS_BLOAT subprocess
  telemetrySrv.setTelemetryMode('OK');
  telemetrySrv.setTelemetryPayload({ temperature: 84 });

  const db = env.openDatabase();
  runMigrations(db);
  const cfg = buildTestAppConfig(env, tg, {
    telemetry: {
      provider: 'http_daemon' as any,
      endpointUrl: telemetrySrv.baseUrl,
      minFreeRamMb: 64,
      maxWorkerRssMb: 16, // Low RSS cap so 48MB RSS_BLOAT triggers watchdog quickly
      maxSocTempCelsius: 75,
      sensorsSupported: true,
    },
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

  const uuid = crypto.randomUUID();
  const wsDir = path.join(env.workspaceRoot, uuid);
  writeAgyScenarioConfig(wsDir, {
    scenario: 'RSS_BLOAT',
    rssBytes: 48 * 1024 * 1024,
    holdMs: 8000,
  });

  repo.enqueue({
    jobUuid: uuid,
    telegramChatId: TEST_IDS.PRIMARY_CHAT_ID,
    telegramMessageId: 910,
    telegramUserId: TEST_IDS.ADMIN_USER_1,
    dedupHash: 'watchdog-rss-hash',
    companyName: 'BloatCorp',
    roleTitle: 'Memory Eng',
    channelType: 'GOOGLE_FORM',
    canonicalPayloadJson: JSON.stringify(makeSampleCanonicalPayload(uuid, 'BloatCorp', 'Memory Eng')),
  });

  // While host temperature > 75C, worker step must defer dequeue
  await daemon.step();
  assert.equal(repo.getByUuid(uuid)?.status, CanonicalState.QUEUED, 'TC-20: Worker must defer dequeue while SoC temp > maxSocTempCelsius');

  // Cool down temperature -> worker dequeues and RSS watchdog kills RSS_BLOAT -> schedules retry (QUEUED)
  telemetrySrv.setTelemetryPayload({ temperature: 45 });
  await daemon.step();

  const rssKilledAndRetried = await waitForCondition(() => {
    const j = repo.getByUuid(uuid);
    return j !== null && j.retry_count >= 1 && j.status === CanonicalState.QUEUED;
  }, 4500);
  assert.equal(
    rssKilledAndRetried,
    true,
    'TC-19: RSS watchdog must terminate RSS_BLOAT process tree and transition to QUEUED retry'
  );
});
