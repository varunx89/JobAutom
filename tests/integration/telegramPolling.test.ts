import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { runMigrations } from '../../src/db/migrations.ts';
import { QueueRepository } from '../../src/db/queueRepo.ts';
import { getCachedMessage } from '../../src/db/messageCacheRepo.ts';
import { loadConfig } from '../../src/config/env.ts';
import { TelegramBotClient, redactTelegramSecrets } from '../../src/telegram/client.ts';
import { TelegramPollingLoop } from '../../src/telegram/polling.ts';
import { IngestionService } from '../../src/telegram/ingestionService.ts';
import { SolverService } from '../../src/telegram/solverService.ts';
import { CanonicalState } from '../../src/domain/states.ts';
import { startMockTelegramServer } from '../fixtures/mockTelegramServer.ts';
import { buildTelegramMessage, JD_CORPUS, TEST_IDS } from '../fixtures/jobAndProfileFixtures.ts';
import { validPdf } from '../fixtures/attachmentGenerator.ts';

async function waitFor(fn: () => boolean, timeoutMs = 4000, intervalMs = 25): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (fn()) return;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for condition`);
}

test('Telegram Polling: Startup getMe Visibility, Durable Offsets, Dedup, Edits & Callbacks (AS-01, AS-04, MF-A-03/04)', async (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jobautom-poll-1-'));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));

  const telegram = await startMockTelegramServer({
    ingestionCanReadAllGroupMessages: false,
    solverCanReadAllGroupMessages: true,
  });
  t.after(() => telegram.close());

  const db = new DatabaseSync(':memory:');
  runMigrations(db);
  const repo = new QueueRepository(db);

  const config = loadConfig({
    paths: { dataDir },
    telegram: {
      apiBaseUrl: telegram.baseUrl,
      ingestionBotToken: TEST_IDS.INGESTION_TOKEN,
      solverBotToken: TEST_IDS.SOLVER_TOKEN,
      primaryChatId: TEST_IDS.PRIMARY_CHAT_ID,
      solverChatId: TEST_IDS.SOLVER_CHAT_ID,
      adminUserIds: [TEST_IDS.ADMIN_USER_1],
      masterAdminUserIds: [TEST_IDS.MASTER_ADMIN_USER],
      pollingTimeoutSec: 1,
    },
  });

  const ingestion = new IngestionService(db, config);
  const solver = new SolverService(db, config);

  const polling = new TelegramPollingLoop({ db, config, ingestionService: ingestion, solverService: solver });
  t.after(() => polling.stop());

  // 1. Privacy mode check fails when can_read_all_group_messages is false, passes when true
  const visFail = await polling.verifyBotVisibility();
  assert.equal(visFail.ok, false);
  telegram.setBotPrivacy('ingestion', true);
  const visPass = await polling.verifyBotVisibility();
  assert.equal(visPass.ok, true);

  // 2. Push parent post + /applyit + edit + multi-job callback
  const parent = buildTelegramMessage({
    messageId: 100,
    chatId: TEST_IDS.PRIMARY_CHAT_ID,
    userId: TEST_IDS.ADMIN_USER_1,
    text: JD_CORPUS.GOOGLE_FORM,
  });
  telegram.pushUpdate('ingestion', { update_id: 500, message: parent });
  telegram.pushUpdate('ingestion', {
    update_id: 501,
    message: buildTelegramMessage({
      messageId: 101,
      chatId: TEST_IDS.PRIMARY_CHAT_ID,
      userId: TEST_IDS.ADMIN_USER_1,
      text: '/applyit',
      replyToMessage: parent,
    }),
  });

  polling.start();
  await waitFor(() => repo.listJobs(10).length === 1);
  await polling.stop();

  assert.equal(repo.getSystemMetadata('telegram_offset_ingestion'), '502');

  // 3. Re-push duplicate update_id 501 across restart -> ignored
  telegram.pushUpdate('ingestion', {
    update_id: 501,
    message: buildTelegramMessage({
      messageId: 101,
      chatId: TEST_IDS.PRIMARY_CHAT_ID,
      userId: TEST_IDS.ADMIN_USER_1,
      text: '/applyit --force',
      replyToMessage: parent,
    }),
  });
  const polling2 = new TelegramPollingLoop({ db, config, ingestionService: ingestion, solverService: solver });
  t.after(() => polling2.stop());
  polling2.start();

  // Route edited_message & solver callback_query
  telegram.pushUpdate('ingestion', {
    update_id: 502,
    edited_message: {
      ...parent,
      text: `${JD_CORPUS.GOOGLE_FORM}\nEdited: Urgent`,
      edit_date: Math.floor(Date.now() / 1000),
    },
  });

  const job = repo.listJobs(10)[0];
  repo.dequeueNext('worker-poll', 300);
  repo.transition(job.job_uuid, CanonicalState.RUNNING, 'WORKER');
  repo.setCheckpoint({ jobUuid: job.job_uuid, checkpointId: 'cp-poll-1', solverChatId: TEST_IDS.SOLVER_CHAT_ID });

  telegram.pushUpdate('solver', {
    update_id: 700,
    callback_query: {
      id: 'cb-poll-approve',
      from: { id: TEST_IDS.ADMIN_USER_1, is_bot: false, first_name: 'Admin' },
      message: { message_id: 2001, chat: { id: TEST_IDS.SOLVER_CHAT_ID, type: 'supergroup' }, date: 1 },
      data: `approve:${job.job_uuid.slice(0, 8)}:cp-poll-1`,
    },
  });

  await waitFor(
    () =>
      Boolean(getCachedMessage(db, TEST_IDS.PRIMARY_CHAT_ID, 100)?.message_text.includes('Edited: Urgent')) &&
      repo.getByUuid(job.job_uuid)?.status === CanonicalState.SUBMITTING
  );
  await polling2.stop();

  assert.equal(repo.listJobs(10).length, 1, 'Duplicate update_id 501 must not enqueue a second job');
  assert.ok(telegram.answeredCallbacks.some((c) => c.callback_query_id === 'cb-poll-approve'));
});

test('Telegram Transport: 429/502 Backoff, Download Stream Integrity & Secret Redaction (MF-A-05, T2-ATTACH-03)', async (t) => {
  const telegram = await startMockTelegramServer();
  t.after(() => telegram.close());

  const client = new TelegramBotClient(TEST_IDS.INGESTION_TOKEN, undefined, {
    apiBaseUrl: telegram.baseUrl,
    maxRetries: 3,
  });

  const pdfBytes = validPdf(1);
  telegram.registerFile({ fileId: 'file_ok', filePath: 'docs/ok.pdf', content: pdfBytes });

  // 1. Recover from 429 + 502 on downloadFile
  telegram.enqueueFault('downloadFile', { kind: '429', retryAfterSec: 1 });
  telegram.enqueueFault('downloadFile', { kind: '502' });
  const downloaded = await client.downloadFile('file_ok');
  assert.equal(downloaded.equals(pdfBytes), true);

  // 2. Reject TRUNCATE_STREAM, CONTENT_LENGTH_MISMATCH, OVERSIZE_PAYLOAD, and exhausted 500
  for (const fault of [
    { kind: 'TRUNCATE_STREAM' as const, sendBytes: 10 },
    { kind: 'CONTENT_LENGTH_MISMATCH' as const, declaredBytes: 4096, actualBytes: 64 },
    { kind: 'OVERSIZE_PAYLOAD' as const, sizeBytes: 21 * 1024 * 1024 },
  ]) {
    telegram.clearFaults();
    telegram.enqueueFault('downloadFile', fault);
    await assert.rejects(() => client.downloadFile('file_ok'));
  }

  telegram.clearFaults();
  for (let i = 0; i < 4; i++) {
    telegram.enqueueFault('downloadFile', { kind: '500' });
  }
  await assert.rejects(
    () => client.downloadFile('file_ok'),
    (err: Error) => {
      assert.equal(err.message.includes(TEST_IDS.INGESTION_TOKEN), false, 'Bot token must be redacted from error');
      return true;
    }
  );

  assert.equal(
    redactTelegramSecrets(`Failed https://api.telegram.org/bot${TEST_IDS.INGESTION_TOKEN}/getMe`, TEST_IDS.INGESTION_TOKEN).includes(
      TEST_IDS.INGESTION_TOKEN
    ),
    false
  );

  // 3. URL-encoded (%3A) bot token redaction
  const encodedErr = redactTelegramSecrets(
    `Telegram API sendMessage HTTP 502: upstream https://api.telegram.org/bot${encodeURIComponent(TEST_IDS.INGESTION_TOKEN)}/sendMessage and 987654321%3AAAFakeSecretTokenForRedactionTest12345 failed`,
    TEST_IDS.INGESTION_TOKEN
  );
  assert.equal(encodedErr.includes(encodeURIComponent(TEST_IDS.INGESTION_TOKEN)), false);
  assert.equal(encodedErr.includes('987654321%3A'), false);
  assert.equal(encodedErr.includes('AAFakeSecretTokenForRedactionTest12345'), false);
});

test('Telegram Polling & Transport Regression: Poison-Pill Update Offset Isolation & Plain-Text 429 Retry-After', async (t) => {
  const db = new DatabaseSync(':memory:');
  runMigrations(db);
  const config = loadConfig({
    telegram: {
      ingestionBotToken: TEST_IDS.INGESTION_TOKEN,
      solverBotToken: TEST_IDS.SOLVER_TOKEN,
      primaryChatId: TEST_IDS.PRIMARY_CHAT_ID,
      solverChatId: TEST_IDS.SOLVER_CHAT_ID,
      adminUserIds: [TEST_IDS.ADMIN_USER_1],
      masterAdminUserIds: [TEST_IDS.MASTER_ADMIN_USER],
    },
  });

  // 1. Poison-pill update throwing inside handler must NOT wedge update_id offset
  const seenIds: number[] = [];
  const origConsoleError = console.error;
  const loggedErrors: string[] = [];
  console.error = (...args: unknown[]) => {
    loggedErrors.push(args.map(String).join(' '));
  };
  t.after(() => {
    console.error = origConsoleError;
  });

  const polling = new TelegramPollingLoop({
    db,
    config,
    ingestionService: {
      async handleIncomingMessage(msg) {
        if (msg.message_id === 9001) {
          throw new Error(`Poison pill failure with token ${encodeURIComponent(TEST_IDS.INGESTION_TOKEN)}`);
        }
        seenIds.push(msg.message_id);
        return { handled: true, status: 'OK' };
      },
    },
    solverService: {
      async handleSolverMessage() {
        return { handled: true, success: true };
      },
      async handleCallbackQuery() {
        throw new Error('Poison pill callback failure');
      },
    },
  });

  const processed = await polling.processUpdates('ingestion', [
    {
      update_id: 503,
      message: buildTelegramMessage({
        messageId: 9001,
        chatId: TEST_IDS.PRIMARY_CHAT_ID,
        userId: TEST_IDS.ADMIN_USER_1,
        text: 'poison',
      }),
    },
    {
      update_id: 504,
      message: buildTelegramMessage({
        messageId: 9002,
        chatId: TEST_IDS.PRIMARY_CHAT_ID,
        userId: TEST_IDS.ADMIN_USER_1,
        text: 'healthy',
      }),
    },
  ]);

  assert.equal(processed, 1);
  assert.deepEqual(seenIds, [9002]);
  assert.equal(polling.getPersistedOffset('ingestion'), 505);
  assert.ok(loggedErrors.some((e) => e.includes('telegram_update_handler_error') && !e.includes(encodeURIComponent(TEST_IDS.INGESTION_TOKEN))));

  // Solver poison-pill callback_query also advances offset cleanly
  await polling.processUpdates('solver', [
    {
      update_id: 800,
      callback_query: {
        id: 'cb-poison',
        from: { id: TEST_IDS.ADMIN_USER_1, is_bot: false, first_name: 'Admin' },
        message: { message_id: 10, chat: { id: TEST_IDS.SOLVER_CHAT_ID, type: 'group' }, date: 1 },
        data: 'approve:1234:cp1',
      },
    },
  ]);
  assert.equal(polling.getPersistedOffset('solver'), 801);

  // 2. downloadFile honors Retry-After header on plain-text (non-JSON) 429 responses
  const pdfBytes = validPdf(1);
  let fileAttempts = 0;
  const server = http.createServer((req, res) => {
    const reqPath = (req.url || '').split('?')[0];
    if (reqPath.endsWith('/getFile')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          ok: true,
          result: { file_id: 'plain_429_file', file_path: 'docs/plain429.pdf', file_size: pdfBytes.length },
        })
      );
      return;
    }
    if (reqPath.includes('/docs/plain429.pdf')) {
      fileAttempts++;
      if (fileAttempts === 1) {
        res.writeHead(429, { 'Content-Type': 'text/plain', 'Retry-After': '0.1' });
        res.end('Too Many Requests');
        return;
      }
      res.writeHead(200, {
        'Content-Type': 'application/pdf',
        'Content-Length': String(pdfBytes.length),
      });
      res.end(pdfBytes);
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address();
  assert.ok(addr && typeof addr !== 'string');
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));

  const client = new TelegramBotClient(TEST_IDS.INGESTION_TOKEN, undefined, {
    apiBaseUrl: `http://127.0.0.1:${addr.port}`,
    maxRetries: 2,
  });

  const startedAt = Date.now();
  const downloaded = await client.downloadFile('plain_429_file');
  const elapsedMs = Date.now() - startedAt;

  assert.equal(downloaded.equals(pdfBytes), true);
  assert.equal(fileAttempts, 2);
  assert.ok(elapsedMs < 600, `Expected plain-text Retry-After: 0.1 (~100ms), got ${elapsedMs}ms`);
});
