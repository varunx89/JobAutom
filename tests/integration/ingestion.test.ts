import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { runMigrations } from '../../src/db/migrations.ts';
import { getAuditEventsForJob } from '../../src/db/auditRepo.ts';
import { QueueRepository } from '../../src/db/queueRepo.ts';
import { DisambiguationRepo } from '../../src/db/disambiguationRepo.ts';
import { SubmissionLedgerRepo } from '../../src/db/submissionLedgerRepo.ts';
import { getCachedMessage } from '../../src/db/messageCacheRepo.ts';
import { IngestionService } from '../../src/telegram/ingestionService.ts';
import {
  isReplyTargetNotFoundError,
  TelegramApiError,
  TelegramBotClient,
  type TelegramClientTransport,
} from '../../src/telegram/client.ts';
import type { TelegramMessage, InlineKeyboardMarkup } from '../../src/telegram/types.ts';
import { loadConfig } from '../../src/config/env.ts';
import { CanonicalState } from '../../src/domain/states.ts';
import { computeDedupHash } from '../../src/domain/payload.ts';
import { validLatexZip, validPdf, zipBombRealDeflate } from '../fixtures/attachmentGenerator.ts';

class MockTelegramTransport implements TelegramClientTransport {
  public sentMessages: Array<{
    chatId: number;
    text: string;
    replyToMessageId?: number;
    replyMarkup?: InlineKeyboardMarkup;
  }> = [];
  public editedMessages: Array<{ chatId: number; messageId: number; text: string }> = [];
  public answeredCallbacks: Array<{ id: string; text?: string }> = [];
  public downloadedFileIds: string[] = [];
  private files = new Map<string, Buffer>();

  registerFile(fileId: string, buf: Buffer): void {
    this.files.set(fileId, buf);
  }

  async sendMessage(
    chatId: number,
    text: string,
    replyToMessageId?: number,
    replyMarkup?: InlineKeyboardMarkup
  ): Promise<TelegramMessage> {
    this.sentMessages.push({ chatId, text, replyToMessageId, replyMarkup });
    return {
      message_id: 1000 + this.sentMessages.length,
      chat: { id: chatId, type: 'group' },
      date: Math.floor(Date.now() / 1000),
      text,
    };
  }

  async editMessageText(chatId: number, messageId: number, text: string): Promise<boolean> {
    this.editedMessages.push({ chatId, messageId, text });
    return true;
  }

  async sendPhoto(chatId: number, _photoBuffer: Buffer, caption: string): Promise<TelegramMessage> {
    return {
      message_id: 9999,
      chat: { id: chatId, type: 'group' },
      date: Math.floor(Date.now() / 1000),
      caption,
    };
  }

  async downloadFile(fileId: string): Promise<Buffer> {
    this.downloadedFileIds.push(fileId);
    return this.files.get(fileId) ?? validPdf(1);
  }

  async answerCallbackQuery(callbackQueryId: string, text?: string): Promise<boolean> {
    this.answeredCallbacks.push({ id: callbackQueryId, text });
    return true;
  }
}

test('Ingestion Service: Fail-Closed RBAC, Chat Binding, Dedup Excluding user_id, --force & Ticket Persistence (MF-A-02, CONF-07)', async (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jobautom-ingest-1-'));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));

  const db = new DatabaseSync(':memory:');
  runMigrations(db);
  const repo = new QueueRepository(db);

  const mockTransport = new MockTelegramTransport();
  const botClient = new TelegramBotClient('mock_token', mockTransport);

  // 1. Fail-closed when adminUserIds is empty
  const emptyAdminConfig = loadConfig({
    paths: { dataDir },
    telegram: { primaryChatId: -1001, solverChatId: -1002, adminUserIds: [] },
  });
  const emptyIngestion = new IngestionService(db, emptyAdminConfig, botClient);
  const jobPostMsg: TelegramMessage = {
    message_id: 200,
    chat: { id: -1001, type: 'group' },
    date: Math.floor(Date.now() / 1000),
    text: `🚨 Referral Alert 🚨\nCompany - Staqu Technologies\nRole - HR Intern\nLocation - Gurgaon\nHow to Apply: hr@staqu.example.invalid`,
  };
  await emptyIngestion.handleIncomingMessage(jobPostMsg);
  const failClosedRes = await emptyIngestion.handleIncomingMessage({
    message_id: 201,
    chat: { id: -1001, type: 'group' },
    from: { id: 501, is_bot: false, first_name: 'Admin' },
    date: Math.floor(Date.now() / 1000),
    text: '/applyit',
    reply_to_message: jobPostMsg,
  });
  assert.equal(failClosedRes.status, 'UNAUTHORIZED');
  assert.equal(mockTransport.sentMessages.length, 0, 'Fail-closed RBAC must send zero reply messages');

  // 2. Normal authorized setup
  const config = loadConfig({
    paths: { dataDir },
    telegram: {
      ingestionBotToken: 'mock_token',
      solverBotToken: 'mock_solver',
      primaryChatId: -1001,
      solverChatId: -1002,
      adminUserIds: [501, 502],
    },
  });
  const ingestion = new IngestionService(db, config, botClient);

  // Wrong chat ID silently ignored
  const wrongChatRes = await ingestion.handleIncomingMessage({
    message_id: 202,
    chat: { id: -9999, type: 'private' },
    from: { id: 501, is_bot: false, first_name: 'User' },
    date: Math.floor(Date.now() / 1000),
    text: '/applyit',
    reply_to_message: jobPostMsg,
  });
  assert.equal(wrongChatRes.status, 'IGNORED');
  assert.equal(mockTransport.sentMessages.length, 0);

  // Unauthorized user silently ignored (no reply noise)
  const unauthRes = await ingestion.handleIncomingMessage({
    message_id: 203,
    chat: { id: -1001, type: 'group' },
    from: { id: 999, is_bot: false, first_name: 'Stranger' },
    date: Math.floor(Date.now() / 1000),
    text: '/applyit',
    reply_to_message: jobPostMsg,
  });
  assert.equal(unauthRes.status, 'UNAUTHORIZED');
  assert.equal(mockTransport.sentMessages.length, 0);

  // 3. Authorized user 501 enqueues with custom notes & forward_origin
  const fwdParent: TelegramMessage = {
    ...jobPostMsg,
    forward_origin: {
      type: 'channel',
      chat: { id: -100777, type: 'channel', title: 'Tech Jobs' },
      message_id: 77,
    },
  };
  const authRes = await ingestion.handleIncomingMessage({
    message_id: 204,
    chat: { id: -1001, type: 'group' },
    from: { id: 501, is_bot: false, first_name: 'Applicant1' },
    date: Math.floor(Date.now() / 1000),
    text: '/applyit -- Emphasize talent acquisition background',
    reply_to_message: fwdParent,
  });
  assert.equal(authRes.status, 'ENQUEUED');
  assert.ok(authRes.jobUuid);

  const savedJob = repo.getByUuid(authRes.jobUuid!)!;
  assert.ok(savedJob.raw_job_post_text.includes('Staqu Technologies'));
  assert.ok(savedJob.forward_origin_json?.includes('Tech Jobs'));
  assert.ok(savedJob.ticket_message_id && savedJob.ticket_message_id > 1000);
  assert.equal(savedJob.ticket_chat_id, -1001);

  // 4. Different authorized user 502 applying for the same job MUST hit DUPLICATE (dedup excludes user_id)
  const dupRes = await ingestion.handleIncomingMessage({
    message_id: 205,
    chat: { id: -1001, type: 'group' },
    from: { id: 502, is_bot: false, first_name: 'Applicant2' },
    date: Math.floor(Date.now() / 1000),
    text: '/applyit',
    reply_to_message: jobPostMsg,
  });
  assert.equal(dupRes.status, 'DUPLICATE');

  // 5. --force allows deliberate re-apply
  const forceRes = await ingestion.handleIncomingMessage({
    message_id: 206,
    chat: { id: -1001, type: 'group' },
    from: { id: 501, is_bot: false, first_name: 'Applicant1' },
    date: Math.floor(Date.now() / 1000),
    text: '/applyit --force',
    reply_to_message: jobPostMsg,
  });
  assert.equal(forceRes.status, 'ENQUEUED');
  assert.notEqual(forceRes.jobUuid, authRes.jobUuid);

  // 6. /cancel #JOB-<id> transitions QUEUED -> ABORTED
  const cancelRes = await ingestion.handleIncomingMessage({
    message_id: 207,
    chat: { id: -1001, type: 'group' },
    from: { id: 501, is_bot: false, first_name: 'Applicant1' },
    date: Math.floor(Date.now() / 1000),
    text: `/cancel #JOB-${forceRes.jobUuid!.slice(0, 8)}`,
  });
  assert.equal(cancelRes.status, 'CANCELLED');
  assert.equal(repo.getByUuid(forceRes.jobUuid!)?.status, CanonicalState.ABORTED);
});

test('Ingestion Service: Cache Fallback (TC-01), Edited Messages, Disambiguation TTL & Callback (TC-02)', async (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jobautom-ingest-2-'));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));

  const db = new DatabaseSync(':memory:');
  runMigrations(db);
  const repo = new QueueRepository(db);
  const disambigRepo = new DisambiguationRepo(db);
  const mockTransport = new MockTelegramTransport();
  const botClient = new TelegramBotClient('mock_token', mockTransport);

  const config = loadConfig({
    paths: { dataDir },
    telegram: { primaryChatId: -1001, solverChatId: -1002, adminUserIds: [501] },
  });
  const ingestion = new IngestionService(db, config, botClient);

  // 1. Cache parent post, simulate edit, then simulate deleted parent text on reply
  const origPost: TelegramMessage = {
    message_id: 300,
    chat: { id: -1001, type: 'group' },
    date: Math.floor(Date.now() / 1000),
    text: 'Company: Vindhya Labs\nRole: Backend Engineer\nApply: https://boards.greenhouse.io/vindhya/jobs/42',
  };
  await ingestion.handleIncomingMessage(origPost);
  await ingestion.handleEditedMessage({
    ...origPost,
    text: `${origPost.text}\nLocation: Pune`,
    edit_date: Math.floor(Date.now() / 1000),
  });
  const cached = getCachedMessage(db, -1001, 300);
  assert.equal(cached?.original_message_text, origPost.text);

  const deletedParentReplyRes = await ingestion.handleIncomingMessage({
    message_id: 301,
    chat: { id: -1001, type: 'group' },
    from: { id: 501, is_bot: false, first_name: 'Admin' },
    date: Math.floor(Date.now() / 1000),
    text: '/applyit',
    reply_to_message: { message_id: 300, chat: { id: -1001, type: 'group' }, date: 1 },
  });
  assert.equal(deletedParentReplyRes.status, 'ENQUEUED');
  const payload = JSON.parse(repo.getByUuid(deletedParentReplyRes.jobUuid!)!.canonical_payload_json);
  assert.equal(payload.provenance.post_source, 'LOCAL_CACHE_FALLBACK');

  // 2. Multi-job disambiguation -> persisted session -> select_job:<token>:<idx> callback
  const multiPost: TelegramMessage = {
    message_id: 310,
    chat: { id: -1001, type: 'group' },
    date: Math.floor(Date.now() / 1000),
    text: `1) Company - Beroe\nRole - Data Analyst\nApply: hr@beroe.example.invalid\n\n2) Company - AtmousMind\nRole - AI Intern\nApply: hr@atmousmind.example.invalid`,
  };
  await ingestion.handleIncomingMessage(multiPost);

  const disRes = await ingestion.handleIncomingMessage({
    message_id: 311,
    chat: { id: -1001, type: 'group' },
    from: { id: 501, is_bot: false, first_name: 'Admin' },
    date: Math.floor(Date.now() / 1000),
    text: '/applyit',
    reply_to_message: multiPost,
  });
  assert.equal(disRes.status, 'DISAMBIGUATION_REQUIRED');

  const disMsg = mockTransport.sentMessages[mockTransport.sentMessages.length - 1];
  const cbData = disMsg.replyMarkup?.inline_keyboard[0][1].callback_data!;
  assert.ok(cbData.startsWith('select_job:'));
  const token = cbData.split(':')[1];

  const cbRes = await ingestion.handleCallbackQuery({
    id: 'cb-select-2',
    from: { id: 501, is_bot: false, first_name: 'Admin' },
    message: { message_id: 901, chat: { id: -1001, type: 'group' }, date: 1 },
    data: cbData,
  });
  assert.equal(cbRes.status, 'ENQUEUED');
  assert.equal(repo.getByUuid(cbRes.jobUuid!)?.company_name, 'AtmousMind');
  assert.ok(mockTransport.answeredCallbacks.some((c) => c.id === 'cb-select-2'));

  // Replay of already-resolved token fails cleanly
  const replayRes = await ingestion.handleCallbackQuery({
    id: 'cb-replay',
    from: { id: 501, is_bot: false, first_name: 'Admin' },
    message: { message_id: 902, chat: { id: -1001, type: 'group' }, date: 1 },
    data: cbData,
  });
  assert.equal(replayRes.status, 'ERROR');
  assert.equal(disambigRepo.getByToken(token)?.status, 'RESOLVED');
});

test('Ingestion Service: MALFORMED_INPUT, SSRF, External Ledger, Backpressure & Post-Dedup Attachment Validation', async (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jobautom-ingest-3-'));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));

  const db = new DatabaseSync(':memory:');
  runMigrations(db);
  const repo = new QueueRepository(db);
  const ledger = new SubmissionLedgerRepo(db);
  const mockTransport = new MockTelegramTransport();
  const botClient = new TelegramBotClient('mock_token', mockTransport);

  const config = loadConfig({
    paths: { dataDir },
    telegram: { primaryChatId: -1001, solverChatId: -1002, adminUserIds: [501] },
    queue: { maxPendingQueueSize: 2 },
  });
  const ingestion = new IngestionService(db, config, botClient);

  // 1. MALFORMED_INPUT (chatter) rejected before DB write
  const malformedRes = await ingestion.handleIncomingMessage({
    message_id: 401,
    chat: { id: -1001, type: 'group' },
    from: { id: 501, is_bot: false, first_name: 'Admin' },
    date: Math.floor(Date.now() / 1000),
    text: '/applyit',
    reply_to_message: {
      message_id: 400,
      chat: { id: -1001, type: 'group' },
      date: 1,
      text: 'Anyone up for lunch?',
    },
  });
  assert.equal(malformedRes.status, 'ERROR');
  assert.match(malformedRes.errorMessage ?? '', /MALFORMED_INPUT/i);

  // 2. SSRF URL rejected before DB write or attachment download
  mockTransport.registerFile('valid_att', validPdf(1));
  const ssrfRes = await ingestion.handleIncomingMessage({
    message_id: 403,
    chat: { id: -1001, type: 'group' },
    from: { id: 501, is_bot: false, first_name: 'Admin' },
    date: Math.floor(Date.now() / 1000),
    caption: '/applyit',
    document: { file_id: 'valid_att', file_unique_id: 'u1', file_name: 'cv.pdf' },
    reply_to_message: {
      message_id: 402,
      chat: { id: -1001, type: 'group' },
      date: 1,
      text: 'Company: Evil Corp\nRole: SRE\nApply: http://127.0.0.1:9222/json/new',
    },
  });
  assert.equal(ssrfRes.status, 'ERROR');
  assert.match(ssrfRes.errorMessage ?? '', /SSRF_BLOCKED/i);
  assert.equal(mockTransport.downloadedFileIds.length, 0, 'SSRF must reject before attachment download');

  // 3. External submission ledger blocks double-apply after DB restore unless --force
  const ledgerUrl = 'https://docs.google.com/forms/d/e/LedgerForm/viewform';
  const ledgerHash = computeDedupHash('default_candidate', ledgerUrl, 'Ledger Co', 'Analyst');
  ledger.recordSubmission({
    jobUuid: 'old-restored-uuid',
    dedupHash: ledgerHash,
    canonicalUrl: ledgerUrl,
    companyName: 'Ledger Co',
    roleTitle: 'Analyst',
    candidateFingerprint: 'default_candidate',
  });
  const ledgerBlocked = await ingestion.handleIncomingMessage({
    message_id: 405,
    chat: { id: -1001, type: 'group' },
    from: { id: 501, is_bot: false, first_name: 'Admin' },
    date: Math.floor(Date.now() / 1000),
    text: '/applyit',
    reply_to_message: {
      message_id: 404,
      chat: { id: -1001, type: 'group' },
      date: 1,
      text: `Company: Ledger Co\nRole: Analyst\nApply: ${ledgerUrl}`,
    },
  });
  assert.equal(ledgerBlocked.status, 'DUPLICATE');

  // 4. Malicious ZIP attachment rejected before DB write
  mockTransport.registerFile('bomb_zip', zipBombRealDeflate());
  const bombRes = await ingestion.handleIncomingMessage({
    message_id: 407,
    chat: { id: -1001, type: 'group' },
    from: { id: 501, is_bot: false, first_name: 'Admin' },
    date: Math.floor(Date.now() / 1000),
    caption: '/applyit',
    document: { file_id: 'bomb_zip', file_unique_id: 'u2', file_name: 'bomb.zip' },
    reply_to_message: {
      message_id: 406,
      chat: { id: -1001, type: 'group' },
      date: 1,
      text: 'Company: Safe Co\nRole: SWE\nApply: https://jobs.ashbyhq.com/safeco/123',
    },
  });
  assert.equal(bombRes.status, 'ERROR');
  assert.equal(repo.listJobs(10).length, 0);

  // 5. Valid LaTeX ZIP attachment stages and persists staged_attachment_path + type
  mockTransport.registerFile('good_zip', validLatexZip());
  const zipRes = await ingestion.handleIncomingMessage({
    message_id: 408,
    chat: { id: -1001, type: 'group' },
    from: { id: 501, is_bot: false, first_name: 'Admin' },
    date: Math.floor(Date.now() / 1000),
    caption: '/applyit',
    document: { file_id: 'good_zip', file_unique_id: 'u3', file_name: 'resume.zip' },
    reply_to_message: {
      message_id: 406,
      chat: { id: -1001, type: 'group' },
      date: 1,
      text: 'Company: Safe Co\nRole: SWE\nApply: https://jobs.ashbyhq.com/safeco/123',
    },
  });
  assert.equal(zipRes.status, 'ENQUEUED');
  const savedZipJob = repo.getByUuid(zipRes.jobUuid!)!;
  assert.equal(savedZipJob.staged_attachment_type, 'LATEX_ZIP');
  assert.ok(savedZipJob.staged_attachment_path && fs.existsSync(savedZipJob.staged_attachment_path));
});

test('Ingestion Service Regression (TC-01): LOCAL_CACHE_FALLBACK audit event and sendMessage retry without reply_to_message_id on 400 reply-target errors', async (t) => {
  const db = new DatabaseSync(':memory:');
  runMigrations(db);
  const repo = new QueueRepository(db);

  const sendMessageBodies: Array<Record<string, unknown>> = [];
  let nextFaultDescription: string | null = null;
  let msgSeq = 7000;

  const server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(Buffer.from(c));
    const bodyText = Buffer.concat(chunks).toString('utf8');
    const parsed = bodyText ? (JSON.parse(bodyText) as Record<string, unknown>) : {};

    if ((req.url || '').endsWith('/sendMessage')) {
      sendMessageBodies.push(parsed);
      if (nextFaultDescription) {
        const desc = nextFaultDescription;
        nextFaultDescription = null;
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error_code: 400, description: desc }));
        return;
      }
      msgSeq++;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          ok: true,
          result: {
            message_id: msgSeq,
            chat: { id: parsed.chat_id, type: 'supergroup' },
            date: Math.floor(Date.now() / 1000),
            text: parsed.text,
          },
        })
      );
      return;
    }

    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: false, error_code: 404, description: 'Not Found' }));
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address();
  assert.ok(addr && typeof addr !== 'string');
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));

  const apiBaseUrl = `http://127.0.0.1:${addr.port}`;
  const botClient = new TelegramBotClient('123456:FakeIntegrationTokenForTest123456', undefined, {
    apiBaseUrl,
    maxRetries: 1,
  });

  const config = loadConfig({
    telegram: {
      apiBaseUrl,
      primaryChatId: -1001,
      solverChatId: -1002,
      adminUserIds: [501],
    },
  });
  const ingestion = new IngestionService(db, config, botClient);

  // 1. Cache parent post, edit it, then delete parent text on reply + inject HTTP 400 MESSAGE_ID_INVALID
  const origPost: TelegramMessage = {
    message_id: 600,
    chat: { id: -1001, type: 'supergroup' },
    date: Math.floor(Date.now() / 1000) - 120,
    text: 'Company: Aravali Systems\nRole: Systems Intern\nApply: https://jobs.lever.co/aravali/sys-intern',
  };
  await ingestion.handleIncomingMessage(origPost);
  const editedText =
    'Company: Aravali Systems (Edited)\nRole: Systems Intern\nLocation: Bengaluru\nApply: https://jobs.lever.co/aravali/sys-intern';
  await ingestion.handleEditedMessage({
    ...origPost,
    text: editedText,
    edit_date: Math.floor(Date.now() / 1000) - 60,
  });

  nextFaultDescription = 'Bad Request: MESSAGE_ID_INVALID';
  const enqRes = await ingestion.handleIncomingMessage({
    message_id: 601,
    chat: { id: -1001, type: 'supergroup' },
    from: { id: 501, is_bot: false, first_name: 'Admin' },
    date: Math.floor(Date.now() / 1000),
    text: '/applyit -- Prioritize systems projects',
    reply_to_message: { message_id: 600, chat: { id: -1001, type: 'supergroup' }, date: 1 },
  });

  assert.equal(enqRes.status, 'ENQUEUED');
  assert.ok(enqRes.jobUuid);

  // Verify two sendMessage attempts: first with reply_to_message_id=601, second without reply_to_message_id
  assert.equal(sendMessageBodies.length, 2);
  assert.equal(sendMessageBodies[0].reply_to_message_id, 601);
  assert.equal('reply_to_message_id' in sendMessageBodies[1], false);

  // Verify ticket_message_id persisted & full JD/payload preserved
  const job = repo.getByUuid(enqRes.jobUuid!)!;
  assert.equal(job.ticket_chat_id, -1001);
  assert.equal(job.ticket_message_id, 7001);
  assert.equal(job.raw_job_post_text, editedText);
  const payload = JSON.parse(job.canonical_payload_json);
  assert.equal(payload.provenance.post_source, 'LOCAL_CACHE_FALLBACK');
  assert.equal(payload.role_title, 'Systems Intern');

  // Verify LOCAL_CACHE_FALLBACK recorded in audit_events for the enqueued job_uuid
  const auditEvents = getAuditEventsForJob(db, enqRes.jobUuid!);
  const fallbackEvent = auditEvents.find((e) =>
    (e.event_data_json ?? '').includes('LOCAL_CACHE_FALLBACK')
  );
  assert.ok(fallbackEvent, 'Expected LOCAL_CACHE_FALLBACK audit event in audit_events');
  const fallbackData = JSON.parse(fallbackEvent.event_data_json!);
  assert.equal(fallbackData.post_source, 'LOCAL_CACHE_FALLBACK');
  assert.equal(fallbackData.parent_message_id, 600);

  // 2. Error/clarification reply & disambiguation card also retry on "message to be replied not found" (preserving reply_markup)
  sendMessageBodies.length = 0;
  nextFaultDescription = 'Bad Request: message to be replied not found';
  const malformedRes = await ingestion.handleIncomingMessage({
    message_id: 602,
    chat: { id: -1001, type: 'supergroup' },
    from: { id: 501, is_bot: false, first_name: 'Admin' },
    date: Math.floor(Date.now() / 1000),
    text: '/applyit',
    reply_to_message: {
      message_id: 603,
      chat: { id: -1001, type: 'supergroup' },
      date: 1,
      text: 'Just saying hi!',
    },
  });
  assert.equal(malformedRes.status, 'ERROR');
  assert.equal(sendMessageBodies.length, 2);
  assert.equal(sendMessageBodies[0].reply_to_message_id, 602);
  assert.equal('reply_to_message_id' in sendMessageBodies[1], false);

  sendMessageBodies.length = 0;
  nextFaultDescription = 'Bad Request: reply message not found';
  const multiRes = await ingestion.handleIncomingMessage({
    message_id: 604,
    chat: { id: -1001, type: 'supergroup' },
    from: { id: 501, is_bot: false, first_name: 'Admin' },
    date: Math.floor(Date.now() / 1000),
    text: '/applyit',
    reply_to_message: {
      message_id: 605,
      chat: { id: -1001, type: 'supergroup' },
      date: 1,
      text: '1) Company - Alpha\nRole - SWE\nApply: https://jobs.ashbyhq.com/alpha/1\n\n2) Company - Beta\nRole - ML\nApply: https://jobs.ashbyhq.com/beta/2',
    },
  });
  assert.equal(multiRes.status, 'DISAMBIGUATION_REQUIRED');
  assert.equal(sendMessageBodies.length, 2);
  assert.equal(sendMessageBodies[0].reply_to_message_id, 604);
  assert.equal('reply_to_message_id' in sendMessageBodies[1], false);
  assert.ok(sendMessageBodies[1].reply_markup, 'Fallback retry must preserve inline keyboard reply_markup');

  // 3. Non-reply 400 errors (e.g. "Bad Request: chat not found") must NOT be retried as reply-target errors
  assert.equal(
    isReplyTargetNotFoundError(
      new TelegramApiError('Telegram API sendMessage error (400): Bad Request: chat not found', 400, 400, 'Bad Request: chat not found')
    ),
    false
  );
  assert.equal(
    isReplyTargetNotFoundError(
      new TelegramApiError('Telegram API sendMessage error (500): MESSAGE_ID_INVALID', 500, 500, 'MESSAGE_ID_INVALID')
    ),
    false
  );
  nextFaultDescription = 'Bad Request: chat not found';
  await assert.rejects(
    () =>
      ingestion.handleIncomingMessage({
        message_id: 606,
        chat: { id: -1001, type: 'supergroup' },
        from: { id: 501, is_bot: false, first_name: 'Admin' },
        date: Math.floor(Date.now() / 1000),
        text: '/applyit',
      }),
    (err: Error) => err instanceof TelegramApiError && err.statusCode === 400 && err.description.includes('chat not found')
  );

  // 4. Multi-job LOCAL_CACHE_FALLBACK preserves provenance & records LOCAL_CACHE_FALLBACK audit event after disambiguation
  sendMessageBodies.length = 0;
  nextFaultDescription = null;
  const cachedMultiPost: TelegramMessage = {
    message_id: 610,
    chat: { id: -1001, type: 'supergroup' },
    date: Math.floor(Date.now() / 1000) - 90,
    text: '1) Company - Nebula AI\nRole - ML Intern\nApply: https://jobs.ashbyhq.com/nebula/1\n\n2) Company - Orbit Ops\nRole - SRE Intern\nApply: https://jobs.ashbyhq.com/orbit/2',
  };
  await ingestion.handleIncomingMessage(cachedMultiPost);

  const multiDisambigRes = await ingestion.handleIncomingMessage({
    message_id: 611,
    chat: { id: -1001, type: 'supergroup' },
    from: { id: 501, is_bot: false, first_name: 'Admin' },
    date: Math.floor(Date.now() / 1000),
    text: '/applyit',
    reply_to_message: { message_id: 610, chat: { id: -1001, type: 'supergroup' }, date: 1 },
  });
  assert.equal(multiDisambigRes.status, 'DISAMBIGUATION_REQUIRED');

  const multiSelectRes = await ingestion.handleIncomingMessage({
    message_id: 612,
    chat: { id: -1001, type: 'supergroup' },
    from: { id: 501, is_bot: false, first_name: 'Admin' },
    date: Math.floor(Date.now() / 1000),
    text: '/applyit 2',
  });
  assert.equal(multiSelectRes.status, 'ENQUEUED');
  assert.ok(multiSelectRes.jobUuid);

  const multiJob = repo.getByUuid(multiSelectRes.jobUuid!)!;
  const multiPayload = JSON.parse(multiJob.canonical_payload_json);
  assert.equal(multiPayload.provenance.post_source, 'LOCAL_CACHE_FALLBACK');
  const multiAudit = getAuditEventsForJob(db, multiSelectRes.jobUuid!);
  assert.ok(
    multiAudit.some((e) => (e.event_data_json ?? '').includes('LOCAL_CACHE_FALLBACK')),
    'Expected LOCAL_CACHE_FALLBACK audit event after multi-job disambiguation selection'
  );
  // Ensure user_instructions_json is not polluted with internal _provenance metadata
  assert.equal(multiJob.user_instructions_json.includes('_provenance'), false);
});
