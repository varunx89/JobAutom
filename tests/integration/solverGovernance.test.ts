import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { runMigrations } from '../../src/db/migrations.ts';
import { QueueRepository } from '../../src/db/queueRepo.ts';
import { SubmissionLedgerRepo } from '../../src/db/submissionLedgerRepo.ts';
import { getAuditEventsForJob } from '../../src/db/auditRepo.ts';
import { SolverService, type SolverWorkerBridge } from '../../src/telegram/solverService.ts';
import { TelegramApiError, TelegramBotClient, type TelegramClientTransport } from '../../src/telegram/client.ts';
import type { TelegramMessage } from '../../src/telegram/types.ts';
import { CanonicalState } from '../../src/domain/states.ts';
import { loadConfig } from '../../src/config/env.ts';
import { formatSolverCard, scrubCardSecrets } from '../../src/telegram/cards.ts';
import { validateTelegramHtml } from '../fixtures/mockTelegramServer.ts';

class MockSolverTransport implements TelegramClientTransport {
  public sentMessages: Array<{ chatId: number; text: string }> = [];
  public answeredCallbacks: Array<{ id: string; text?: string }> = [];

  async sendMessage(chatId: number, text: string): Promise<TelegramMessage> {
    this.sentMessages.push({ chatId, text });
    return {
      message_id: 5000 + this.sentMessages.length,
      chat: { id: chatId, type: 'group' },
      date: Math.floor(Date.now() / 1000),
      text,
    };
  }

  async editMessageText(): Promise<boolean> {
    return true;
  }

  async sendPhoto(chatId: number, _photo: Buffer, caption: string): Promise<TelegramMessage> {
    this.sentMessages.push({ chatId, text: caption });
    return {
      message_id: 6000,
      chat: { id: chatId, type: 'group' },
      date: Math.floor(Date.now() / 1000),
      caption,
    };
  }

  async downloadFile(): Promise<Buffer> {
    return Buffer.from('');
  }

  async answerCallbackQuery(id: string, text?: string): Promise<boolean> {
    this.answeredCallbacks.push({ id, text });
    return true;
  }
}

test('Solver Governance: Fail-Closed RBAC, Chat Binding, Checkpoint-Bound /done -> SUBMITTING, /resolve & Replay Prevention', async () => {
  const db = new DatabaseSync(':memory:');
  runMigrations(db);

  const mockTransport = new MockSolverTransport();
  const botClient = new TelegramBotClient('mock_token', mockTransport);

  const config = loadConfig({
    telegram: {
      solverChatId: -1002,
      adminUserIds: [777],
      masterAdminUserIds: [777],
    },
  });

  const repo = new QueueRepository(db);
  const resolvedGuidanceCalls: string[] = [];
  const workerBridge: SolverWorkerBridge = {
    async forwardResolveGuidance(_jobUuid, instructions) {
      resolvedGuidanceCalls.push(instructions);
      return true;
    },
  };
  const solver = new SolverService(db, config, botClient, workerBridge);

  repo.enqueue({
    jobUuid: 'uuid-gov-1',
    telegramChatId: -1001,
    telegramMessageId: 101,
    telegramUserId: 501,
    dedupHash: 'hash-gov-1',
    companyName: 'Blinkit',
    roleTitle: 'Data Analyst',
    channelType: 'GOOGLE_FORM',
    canonicalPayloadJson: '{}',
  });
  repo.dequeueNext('worker-1', 300);
  repo.transition('uuid-gov-1', CanonicalState.RUNNING, 'WORKER');
  repo.setCheckpoint({
    jobUuid: 'uuid-gov-1',
    checkpointId: 'cp-1',
    solverChatId: -1002,
    solverMessageId: 6001,
  });

  // 1. Unauthorized user or wrong chat fails silently (zero reply messages) + audit-logged
  const unauthRes = await solver.handleSolverMessage({
    message_id: 801,
    chat: { id: -1002, type: 'group' },
    from: { id: 999, is_bot: false, first_name: 'Imposter' },
    date: Math.floor(Date.now() / 1000),
    text: '/done #JOB-uuid-gov-1',
  });
  assert.equal(unauthRes.success, false);
  assert.equal(mockTransport.sentMessages.length, 0, 'Unauthorized attempt must be ignored silently');

  const wrongChatRes = await solver.handleSolverMessage({
    message_id: 802,
    chat: { id: -1001, type: 'group' },
    from: { id: 777, is_bot: false, first_name: 'Admin' },
    date: Math.floor(Date.now() / 1000),
    text: '/done #JOB-uuid-gov-1',
  });
  assert.equal(wrongChatRes.success, false);
  assert.equal(mockTransport.sentMessages.length, 0, 'Wrong chat must be ignored silently');
  assert.ok(
    getAuditEventsForJob(db, 'uuid-gov-1').some((e) =>
      e.event_data_json?.includes('unauthorized_command_attempt')
    )
  );

  // 2. Empty '#JOB-' must fail
  const emptyIdRes = await solver.handleSolverMessage({
    message_id: 803,
    chat: { id: -1002, type: 'group' },
    from: { id: 777, is_bot: false, first_name: 'LeadAdmin', username: 'lead_admin' },
    date: Math.floor(Date.now() / 1000),
    text: '/done #JOB-',
  });
  assert.equal(emptyIdRes.success, false);

  // 3. Stale checkpoint callback rejected
  const staleCb = await solver.handleCallbackQuery({
    id: 'cb-stale',
    from: { id: 777, is_bot: false, first_name: 'LeadAdmin' },
    message: { message_id: 6001, chat: { id: -1002, type: 'group' }, date: 1 },
    data: 'approve:uuid-gov:cp-wrong',
  });
  assert.equal(staleCb.success, false);

  // 4. /resolve validates non-empty & non-contradictory guidance, forwards to bridge, clears checkpoint
  const badResolve = await solver.handleSolverMessage({
    message_id: 804,
    chat: { id: -1002, type: 'group' },
    from: { id: 777, is_bot: false, first_name: 'LeadAdmin' },
    date: Math.floor(Date.now() / 1000),
    text: '/resolve Change salary and also /done',
  });
  assert.equal(badResolve.success, false);

  const resolveRes = await solver.handleSolverMessage({
    message_id: 805,
    chat: { id: -1002, type: 'group' },
    from: { id: 777, is_bot: false, first_name: 'LeadAdmin', username: 'lead_admin' },
    date: Math.floor(Date.now() / 1000),
    text: '/review@SolverBot Change expected salary to 60k',
  });
  assert.equal(resolveRes.success, true);
  assert.equal(repo.getByUuid('uuid-gov-1')?.status, CanonicalState.RUNNING);
  assert.deepEqual(resolvedGuidanceCalls, ['Change expected salary to 60k']);

  // Re-checkpoint with cp-2
  repo.setCheckpoint({
    jobUuid: 'uuid-gov-1',
    checkpointId: 'cp-2',
    solverChatId: -1002,
    solverMessageId: 6002,
  });

  // 5. Stale reply_to_message (6001 instead of 6002) rejected
  const staleReplyDone = await solver.handleSolverMessage({
    message_id: 806,
    chat: { id: -1002, type: 'group' },
    from: { id: 777, is_bot: false, first_name: 'LeadAdmin' },
    date: Math.floor(Date.now() / 1000),
    text: '/done',
    reply_to_message: { message_id: 6001, chat: { id: -1002, type: 'group' }, date: 1 },
  });
  assert.equal(staleReplyDone.success, false);

  // 6. Valid /done transitions PAUSED_WAITING_VERIFICATION -> SUBMITTING with submission_intent_at
  const doneRes = await solver.handleSolverMessage({
    message_id: 807,
    chat: { id: -1002, type: 'group' },
    from: { id: 777, is_bot: false, first_name: 'LeadAdmin', username: 'lead_admin' },
    date: Math.floor(Date.now() / 1000),
    text: '/done',
    reply_to_message: { message_id: 6002, chat: { id: -1002, type: 'group' }, date: 1 },
  });
  assert.equal(doneRes.success, true);
  const submittingJob = repo.getByUuid('uuid-gov-1')!;
  assert.equal(submittingJob.status, CanonicalState.SUBMITTING);
  assert.ok(submittingJob.submission_intent_at);

  // 7. Replayed /done rejected gracefully
  const dupDoneRes = await solver.handleSolverMessage({
    message_id: 808,
    chat: { id: -1002, type: 'group' },
    from: { id: 777, is_bot: false, first_name: 'LeadAdmin' },
    date: Math.floor(Date.now() / 1000),
    text: '/done',
  });
  assert.equal(dupDoneRes.success, false);
  assert.ok(mockTransport.sentMessages.some((m) => m.text.includes('cannot authorize submit')));
});

test('Solver Governance: SUBMISSION_UNCERTAIN (/confirm_submitted, /confirm_not_submitted), /force_unlock & /retry_archive (CONF-02, TC-24)', async (t) => {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jobautom-solver-2-'));
  const wsRoot = path.join(rootDir, 'workspaces');
  const archiveDir = path.join(rootDir, 'appliedData');
  fs.mkdirSync(wsRoot, { recursive: true });
  fs.mkdirSync(archiveDir, { recursive: true });
  t.after(() => fs.rmSync(rootDir, { recursive: true, force: true }));

  const db = new DatabaseSync(':memory:');
  runMigrations(db);
  const repo = new QueueRepository(db);
  const ledger = new SubmissionLedgerRepo(db);
  const mockTransport = new MockSolverTransport();
  const botClient = new TelegramBotClient('mock_token', mockTransport);

  const terminated: string[] = [];
  const config = loadConfig({
    paths: { jobautomRoot: rootDir, workspaceRoot: wsRoot, archiveDir },
    telegram: {
      solverChatId: -1002,
      adminUserIds: [777, 778],
      masterAdminUserIds: [777],
    },
  });
  const solver = new SolverService(db, config, botClient, {
    async terminateActiveSession(jobUuid) {
      terminated.push(jobUuid);
    },
  });

  // 1. SUBMISSION_UNCERTAIN blocks /done and /rejected, allows /confirm_submitted -> COMPLETING -> /retry_archive -> DONE
  const job1Id = 'aaaa1111-0000-0000-0000-000000000001';
  repo.enqueue({
    jobUuid: job1Id,
    telegramChatId: -1001,
    telegramMessageId: 11,
    telegramUserId: 501,
    dedupHash: 'h-uncertain-1',
    companyName: 'Uncertain Corp',
    roleTitle: 'Backend Eng',
    channelType: 'GOOGLE_FORM',
    canonicalPayloadJson: JSON.stringify({
      job_uuid: job1Id,
      company_name: 'Uncertain Corp',
      role_title: 'Backend Eng',
      channel_type: 'GOOGLE_FORM',
      application_target: { web_url: 'https://docs.google.com/forms/d/e/u1/viewform' },
      provenance: { telegram_chat_id: -1001, telegram_message_id: 11, captured_at: new Date().toISOString() },
    }),
  });
  repo.dequeueNext('w1', 300);
  repo.transition(job1Id, CanonicalState.RUNNING, 'WORKER');
  repo.setCheckpoint({ jobUuid: job1Id, checkpointId: 'cp-u1', solverChatId: -1002 });
  repo.authorizeAndStartSubmission({ jobUuid: job1Id, checkpointId: 'cp-u1', approvedBy: 777 });
  repo.markSubmissionUncertain({ jobUuid: job1Id, reason: 'Timeout during submit' });

  const doneUnc = await solver.handleSolverMessage({
    message_id: 901,
    chat: { id: -1002, type: 'group' },
    from: { id: 777, is_bot: false, first_name: 'Master' },
    date: Math.floor(Date.now() / 1000),
    text: `/done #JOB-${job1Id.slice(0, 8)}`,
  });
  assert.equal(doneUnc.success, false);

  const rejUnc = await solver.handleSolverMessage({
    message_id: 902,
    chat: { id: -1002, type: 'group' },
    from: { id: 777, is_bot: false, first_name: 'Master' },
    date: Math.floor(Date.now() / 1000),
    text: `/rejected #JOB-${job1Id.slice(0, 8)}`,
  });
  assert.equal(rejUnc.success, false);

  const confirmSub = await solver.handleSolverMessage({
    message_id: 903,
    chat: { id: -1002, type: 'group' },
    from: { id: 777, is_bot: false, first_name: 'Master' },
    date: Math.floor(Date.now() / 1000),
    text: `/confirm_submitted #JOB-${job1Id.slice(0, 8)}`,
  });
  assert.equal(confirmSub.success, true);
  assert.equal(repo.getByUuid(job1Id)?.status, CanonicalState.COMPLETING);
  assert.ok(ledger.getByJobUuid(job1Id));

  // Create minimal workspace files for /retry_archive -> DONE + cleanup
  const jobWs = path.join(wsRoot, job1Id);
  fs.mkdirSync(path.join(jobWs, 'artifacts'), { recursive: true });
  fs.mkdirSync(path.join(jobWs, 'logs'), { recursive: true });
  fs.writeFileSync(path.join(jobWs, 'artifacts', 'JD.md'), '# JD');
  const retryArc = await solver.handleSolverMessage({
    message_id: 904,
    chat: { id: -1002, type: 'group' },
    from: { id: 777, is_bot: false, first_name: 'Master' },
    date: Math.floor(Date.now() / 1000),
    text: `/retry_archive #JOB-${job1Id.slice(0, 8)}`,
  });
  assert.equal(retryArc.success, true);
  assert.equal(repo.getByUuid(job1Id)?.status, CanonicalState.DONE);
  assert.equal(fs.existsSync(jobWs), false);

  // 2. /force_unlock enforces masterAdminUserIds & invokes terminateActiveSession
  const job2Id = 'bbbb2222-0000-0000-0000-000000000002';
  repo.enqueue({
    jobUuid: job2Id,
    telegramChatId: -1001,
    telegramMessageId: 12,
    telegramUserId: 501,
    dedupHash: 'h-force-2',
    companyName: 'Stuck Corp',
    roleTitle: 'SRE',
    channelType: 'PORTAL_OTHER',
    canonicalPayloadJson: '{}',
  });
  repo.dequeueNext('w1', 300);
  repo.transition(job2Id, CanonicalState.RUNNING, 'WORKER');

  // Non-master admin 778 denied
  const nonMasterUnlock = await solver.handleSolverMessage({
    message_id: 905,
    chat: { id: -1002, type: 'group' },
    from: { id: 778, is_bot: false, first_name: 'RegularAdmin' },
    date: Math.floor(Date.now() / 1000),
    text: '/force_unlock',
  });
  assert.equal(nonMasterUnlock.success, false);
  assert.equal(repo.getByUuid(job2Id)?.status, CanonicalState.RUNNING);

  // Master admin 777 succeeds
  const masterUnlock = await solver.handleSolverMessage({
    message_id: 906,
    chat: { id: -1002, type: 'group' },
    from: { id: 777, is_bot: false, first_name: 'Master' },
    date: Math.floor(Date.now() / 1000),
    text: '/force_unlock stuck browser',
  });
  assert.equal(masterUnlock.success, true);
  assert.equal(repo.getByUuid(job2Id)?.status, CanonicalState.ABORTED);
  assert.deepEqual(terminated, [job2Id]);
});

test('Cards: HTML Escaping, PII Masking, Secret Scrubbing & <=1024 Caption Budget (MF-A-14, MF-D-02)', () => {
  const card = formatSolverCard(
    '12345678-aaaa-bbbb-cccc-1234567890ab',
    '<script>Evil & Co</script>',
    '<b>Engineer</b>',
    'GOOGLE_FORM',
    'https://docs.google.com/forms/d/e/123/viewform?a=1&b=2',
    {
      email: 'aarav.test@example.invalid',
      phone_number: '+919000000001',
      api_key: '123456789:ABCdefGHIjklMNOpqrsTUVwxyz012345678',
      f1: 'x'.repeat(250),
      f2: 'y'.repeat(250),
      f3: 'z'.repeat(250),
      f4: 'w'.repeat(250),
      f5: 'v'.repeat(250),
    },
    'cp-test-1'
  );

  assert.ok(card.text.length <= 1024, `Expected <=1024 chars, got ${card.text.length}`);
  assert.equal(validateTelegramHtml(card.text).ok, true);
  assert.equal(card.text.includes('<script>'), false);
  assert.equal(card.text.includes('aarav.test@example.invalid'), false);
  assert.equal(card.text.includes('+919000000001'), false);
  assert.equal(card.text.includes('ABCdefGHIjklMNOpqrsTUVwxyz'), false);
  assert.equal(card.keyboard.inline_keyboard[0][0].callback_data, 'approve:12345678:cp-test-1');

  // Fallback card truncation must slice raw text BEFORE escapeHtml (no mid-entity &am breakage)
  const fallbackCard = formatSolverCard(
    '12345678-aaaa-bbbb-cccc-1234567890ab',
    `${'&'.repeat(79)}Z`,
    `${'<'.repeat(79)}Y`,
    'GOOGLE_FORM',
    `https://docs.google.com/forms/d/e/123/viewform?${'&'.repeat(130)}`,
    {},
    'cp-fallback'
  );
  assert.ok(fallbackCard.text.length <= 1024, `Fallback expected <=1024, got ${fallbackCard.text.length}`);
  assert.equal(validateTelegramHtml(fallbackCard.text).ok, true);
  assert.equal(/&(?!amp;|lt;|gt;|quot;|#\d+;|#x[0-9a-f]+;)/i.test(fallbackCard.text), false);
  assert.ok(fallbackCard.text.includes('📸 <b>VERIFICATION:</b>'), 'Expected minimal fallback card branch to activate');

  // checkpointId exceeding 64-byte Telegram callback_data cap must throw explicitly instead of truncating
  assert.throws(
    () =>
      formatSolverCard(
        '12345678-aaaa-bbbb-cccc-1234567890ab',
        'Acme',
        'Engineer',
        'GOOGLE_FORM',
        undefined,
        {},
        `cp_${'z'.repeat(60)}`
      ),
    /64-byte limit/i
  );
});

test('Solver Governance Regression: resolveCandidateFingerprint fallback aligns with IngestionService default_candidate', async () => {
  const missingCfgDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jobautom-solver-fp-'));
  try {
    const db = new DatabaseSync(':memory:');
    runMigrations(db);
    const repo = new QueueRepository(db);
    const ledger = new SubmissionLedgerRepo(db);
    const mockTransport = new MockSolverTransport();
    const botClient = new TelegramBotClient('mock_token', mockTransport);

    const config = loadConfig({
      paths: { configDir: missingCfgDir },
      telegram: {
        solverChatId: -1002,
        adminUserIds: [777],
        masterAdminUserIds: [777],
      },
    });
    const solver = new SolverService(db, config, botClient);

    const jobId = 'cccc3333-0000-0000-0000-000000000003';
    repo.enqueue({
      jobUuid: jobId,
      telegramChatId: -1001,
      telegramMessageId: 21,
      telegramUserId: 501,
      dedupHash: 'h-fp-align',
      companyName: 'Align Corp',
      roleTitle: 'QA Engineer',
      channelType: 'GOOGLE_FORM',
      canonicalPayloadJson: '{}',
    });
    repo.dequeueNext('w1', 300);
    repo.transition(jobId, CanonicalState.RUNNING, 'WORKER');
    repo.setCheckpoint({ jobUuid: jobId, checkpointId: 'cp-fp', solverChatId: -1002 });
    repo.authorizeAndStartSubmission({ jobUuid: jobId, checkpointId: 'cp-fp', approvedBy: 777 });
    repo.markSubmissionUncertain({ jobUuid: jobId, reason: 'Ambiguous submit' });

    const res = await solver.handleSolverMessage({
      message_id: 950,
      chat: { id: -1002, type: 'group' },
      from: { id: 777, is_bot: false, first_name: 'Admin' },
      date: Math.floor(Date.now() / 1000),
      text: `/confirm_submitted #JOB-${jobId.slice(0, 8)}`,
    });
    assert.equal(res.success, true);
    assert.equal(ledger.getByJobUuid(jobId)?.candidate_fingerprint, 'default_candidate');
  } finally {
    fs.rmSync(missingCfgDir, { recursive: true, force: true });
  }
});

test('Solver Governance Regression: sendMessage retries without reply_to_message_id on deleted target (400 message to be replied not found)', async () => {
  const db = new DatabaseSync(':memory:');
  runMigrations(db);
  const calls: Array<{ chatId: number; replyToMessageId?: number }> = [];

  const transport: TelegramClientTransport = {
    async sendMessage(chatId, text, replyToMessageId) {
      calls.push({ chatId, replyToMessageId });
      if (replyToMessageId !== undefined) {
        throw new TelegramApiError(
          'Telegram API sendMessage error (400): Bad Request: message to be replied not found',
          400,
          400,
          'Bad Request: message to be replied not found'
        );
      }
      return {
        message_id: 8801,
        chat: { id: chatId, type: 'supergroup' },
        date: Math.floor(Date.now() / 1000),
        text,
      };
    },
    async editMessageText() {
      return true;
    },
    async sendPhoto(chatId, _buf, caption) {
      return { message_id: 8802, chat: { id: chatId, type: 'supergroup' }, date: 1, caption };
    },
    async downloadFile() {
      return Buffer.from('');
    },
  };

  const botClient = new TelegramBotClient('mock_token', transport);
  const config = loadConfig({
    telegram: {
      solverChatId: -1002,
      adminUserIds: [777],
      masterAdminUserIds: [777],
    },
  });
  const solver = new SolverService(db, config, botClient);

  const res = await solver.handleSolverMessage({
    message_id: 999,
    chat: { id: -1002, type: 'supergroup' },
    from: { id: 777, is_bot: false, first_name: 'Admin' },
    date: Math.floor(Date.now() / 1000),
    text: '/inspect #JOB-deadbeef',
  });

  assert.equal(res.success, false);
  assert.deepEqual(calls, [
    { chatId: -1002, replyToMessageId: 999 },
    { chatId: -1002, replyToMessageId: undefined },
  ]);
});

test('Solver Governance Regression: colon-containing checkpointId round-trip, CAS conflict on /confirm_submitted & %3A token scrubbing', async () => {
  // 1. scrubCardSecrets must redact URL-encoded (%3A / %3a) bot tokens outside /bot.../ paths
  const upperScrubbed = scrubCardSecrets(
    'Error calling https://api.telegram.org?t=987654321%3AAAFakeSecretTokenForRedactionTest12345'
  );
  const lowerScrubbed = scrubCardSecrets(
    'Error calling https://api.telegram.org?t=987654321%3aaafakesecrettokenforredactiontest12345'
  );
  assert.equal(upperScrubbed.includes('AAFakeSecretTokenForRedactionTest12345'), false);
  assert.equal(lowerScrubbed.includes('aafakesecrettokenforredactiontest12345'), false);
  assert.ok(upperScrubbed.includes('[REDACTED_SECRET]'));
  assert.ok(lowerScrubbed.includes('[REDACTED_SECRET]'));

  // 2. Colon-containing checkpointId round-trips through formatSolverCard -> handleCallbackQuery
  const db = new DatabaseSync(':memory:');
  runMigrations(db);
  const repo = new QueueRepository(db);
  const mockTransport = new MockSolverTransport();
  const botClient = new TelegramBotClient('mock_token', mockTransport);
  const config = loadConfig({
    telegram: {
      solverChatId: -1002,
      adminUserIds: [777],
      masterAdminUserIds: [777],
    },
  });
  const solver = new SolverService(db, config, botClient);

  const jobId = 'b14bed84-0000-0000-0000-000000000009';
  repo.enqueue({
    jobUuid: jobId,
    telegramChatId: -1001,
    telegramMessageId: 40,
    telegramUserId: 501,
    dedupHash: 'h-colon-cp',
    companyName: 'Colon CP Corp',
    roleTitle: 'Engineer',
    channelType: 'GOOGLE_FORM',
    canonicalPayloadJson: '{}',
  });
  repo.dequeueNext('w1', 300);
  repo.transition(jobId, CanonicalState.RUNNING, 'WORKER');
  repo.setCheckpoint({
    jobUuid: jobId,
    checkpointId: 'cp:2026:1',
    solverChatId: -1002,
    solverMessageId: 6010,
  });

  const card = formatSolverCard(jobId, 'Colon CP Corp', 'Engineer', 'GOOGLE_FORM', undefined, {}, 'cp:2026:1');
  const approveCbData = card.keyboard.inline_keyboard[0][0].callback_data!;
  assert.equal(approveCbData, 'approve:b14bed84:cp:2026:1');

  const cbRes = await solver.handleCallbackQuery({
    id: 'cb-colon-approve',
    from: { id: 777, is_bot: false, first_name: 'Admin' },
    message: { message_id: 6010, chat: { id: -1002, type: 'group' }, date: 1 },
    data: approveCbData,
  });
  assert.equal(cbRes.success, true);
  assert.equal(repo.getByUuid(jobId)?.status, CanonicalState.SUBMITTING);

  // 3. Concurrent CAS conflict on /confirm_submitted and /confirm_not_submitted returns { success: false } cleanly
  const db2 = new DatabaseSync(':memory:');
  runMigrations(db2);
  const repo2 = new QueueRepository(db2);
  const solver2 = new SolverService(db2, config, botClient);

  const raceJobId = 'd1d2d3d4-0000-0000-0000-000000000010';
  repo2.enqueue({
    jobUuid: raceJobId,
    telegramChatId: -1001,
    telegramMessageId: 41,
    telegramUserId: 501,
    dedupHash: 'h-race-uncertain',
    companyName: 'Race Corp',
    roleTitle: 'SRE',
    channelType: 'GOOGLE_FORM',
    canonicalPayloadJson: '{}',
  });
  repo2.dequeueNext('w1', 300);
  repo2.transition(raceJobId, CanonicalState.RUNNING, 'WORKER');
  repo2.setCheckpoint({ jobUuid: raceJobId, checkpointId: 'cp-race', solverChatId: -1002 });
  repo2.authorizeAndStartSubmission({ jobUuid: raceJobId, checkpointId: 'cp-race', approvedBy: 777 });
  repo2.markSubmissionUncertain({ jobUuid: raceJobId, reason: 'Timeout' });

  // Simulate another caller resolving the uncertain job right after resolveTargetJob read the snapshot
  const originalResolveUncertain = QueueRepository.prototype.resolveUncertainOutcome;
  const origFn = (solver2 as any).queueRepo.resolveUncertainOutcome;
  (solver2 as any).queueRepo.resolveUncertainOutcome = function (params: any) {
    repo2.resolveUncertainOutcome({
      jobUuid: raceJobId,
      outcome: 'confirmed_not_submitted',
      adminId: 777,
      notes: 'Concurrent winner',
    });
    return originalResolveUncertain.call(this, params);
  };
  try {
    const raceRes = await solver2.handleSolverMessage({
      message_id: 980,
      chat: { id: -1002, type: 'group' },
      from: { id: 777, is_bot: false, first_name: 'Admin' },
      date: Math.floor(Date.now() / 1000),
      text: `/confirm_submitted #JOB-${raceJobId.slice(0, 8)}`,
    });
    assert.equal(raceRes.success, false);
    assert.equal(raceRes.command, '/confirm_submitted');
  } finally {
    (solver2 as any).queueRepo.resolveUncertainOutcome = origFn;
  }

  // Also verify /confirm_not_submitted handles CAS conflict gracefully
  const raceJob2Id = 'e1e2e3e4-0000-0000-0000-000000000011';
  repo2.enqueue({
    jobUuid: raceJob2Id,
    telegramChatId: -1001,
    telegramMessageId: 42,
    telegramUserId: 501,
    dedupHash: 'h-race-uncertain-2',
    companyName: 'Race2 Corp',
    roleTitle: 'SRE',
    channelType: 'GOOGLE_FORM',
    canonicalPayloadJson: '{}',
  });
  repo2.dequeueNext('w1', 300);
  repo2.transition(raceJob2Id, CanonicalState.RUNNING, 'WORKER');
  repo2.setCheckpoint({ jobUuid: raceJob2Id, checkpointId: 'cp-race-2', solverChatId: -1002 });
  repo2.authorizeAndStartSubmission({ jobUuid: raceJob2Id, checkpointId: 'cp-race-2', approvedBy: 777 });
  repo2.markSubmissionUncertain({ jobUuid: raceJob2Id, reason: 'Timeout' });

  (solver2 as any).queueRepo.resolveUncertainOutcome = function (params: any) {
    repo2.resolveUncertainOutcome({
      jobUuid: raceJob2Id,
      outcome: 'confirmed_submitted',
      adminId: 777,
      notes: 'Concurrent winner 2',
      candidateFingerprint: 'default_candidate',
    });
    return originalResolveUncertain.call(this, params);
  };
  try {
    const raceRes2 = await solver2.handleSolverMessage({
      message_id: 981,
      chat: { id: -1002, type: 'group' },
      from: { id: 777, is_bot: false, first_name: 'Admin' },
      date: Math.floor(Date.now() / 1000),
      text: `/confirm_not_submitted #JOB-${raceJob2Id.slice(0, 8)}`,
    });
    assert.equal(raceRes2.success, false);
    assert.equal(raceRes2.command, '/confirm_not_submitted');
  } finally {
    (solver2 as any).queueRepo.resolveUncertainOutcome = origFn;
  }
});

test('SolverGovernance: 2-digit #01 UX, zero-command plain-text reply to INPUT REQUIRED card, skip_opt, /list, /reset_ids & /remember', async () => {
  const db = new DatabaseSync(':memory:');
  runMigrations(db);

  const sent: Array<{ chatId: number; text: string; replyMarkup?: any }> = [];
  const cbAnswers: string[] = [];
  const mockTransport = {
    async sendMessage(chatId: number, text: string, _replyTo?: number, replyMarkup?: any) {
      sent.push({ chatId, text, replyMarkup });
      return { message_id: 7000 + sent.length, chat: { id: chatId, type: 'group' }, date: Math.floor(Date.now() / 1000), text };
    },
    async editMessageText() {
      return true;
    },
    async sendPhoto(chatId: number, _photo: Buffer, caption: string, _replyTo?: number, replyMarkup?: any) {
      sent.push({ chatId, text: caption, replyMarkup });
      return { message_id: 7500 + sent.length, chat: { id: chatId, type: 'group' }, date: Math.floor(Date.now() / 1000), caption };
    },
    async downloadFile() {
      return Buffer.from('');
    },
    async answerCallbackQuery(_id: string, text?: string) {
      if (text) cbAnswers.push(String(text));
      return true;
    },
  };
  const botClient = new TelegramBotClient('mock_token', mockTransport as any);

  const tmpCfgDir = fs.mkdtempSync('/tmp/jobautom-solver-ux-');
  try {
    const config = loadConfig({
      paths: { configDir: tmpCfgDir },
      telegram: {
        solverChatId: -1002,
        adminUserIds: [777],
        masterAdminUserIds: [777],
      },
    });
    const repo = new QueueRepository(db);
    const receivedGuidance: string[] = [];
    const solver = new SolverService(db, config, botClient, {
      async forwardResolveGuidance(_jobUuid, instructions) {
        receivedGuidance.push(instructions);
        return true;
      },
    });

    const jobUuid = '99aa00bb-1111-4222-8333-444455556666';
    repo.enqueue({
      jobUuid,
      telegramChatId: -1001,
      telegramMessageId: 101,
      telegramUserId: 777,
      dedupHash: 'ux-short-code-hash',
      companyName: 'UxTestCo',
      roleTitle: 'Backend Eng',
      channelType: 'GOOGLE_FORM',
      canonicalPayloadJson: '{}',
    });
    repo.dequeueNext('w-ux', 300);
    repo.transition(jobUuid, CanonicalState.RUNNING, 'WORKER');
    repo.transition(jobUuid, CanonicalState.AWAITING_INPUT, 'WORKER', null, 'Need Drive link');

    // Non-reply plain chatter must STILL be ignored
    const chatterRes = await solver.handleSolverMessage({
      message_id: 9001,
      chat: { id: -1002, type: 'group' },
      from: { id: 777, is_bot: false, first_name: 'Admin' },
      date: Math.floor(Date.now() / 1000),
      text: 'hey just checking status',
    });
    assert.equal(chatterRes.handled, false);

    // Direct plain-text reply to bot card referencing #01 resolves WITHOUT /resolve prefix!
    const directReplyRes = await solver.handleSolverMessage({
      message_id: 9002,
      chat: { id: -1002, type: 'group' },
      from: { id: 777, is_bot: false, first_name: 'Admin' },
      date: Math.floor(Date.now() / 1000),
      text: 'Graduated 2026, Drive link https://drive.google.com/file/d/xyz/view',
      reply_to_message: {
        message_id: 7001,
        chat: { id: -1002, type: 'group' },
        date: Math.floor(Date.now() / 1000),
        text: '⏸️ INPUT REQUIRED: #01 (#JOB-99aa00bb)\nQuestion: Need Drive link',
      },
    });
    assert.equal(directReplyRes.success, true);
    assert.equal(directReplyRes.jobUuid, jobUuid);
    assert.match(receivedGuidance[0], /Graduated 2026/);
    assert.ok(sent.some((m) => m.replyMarkup?.inline_keyboard?.[0]?.[0]?.callback_data === 'save_ans:99aa00bb'));

    // Tap Save Answers button -> saves into learned_answers.json cleanly
    const saveCbRes = await solver.handleCallbackQuery({
      id: 'cb-save-1',
      from: { id: 777, is_bot: false, first_name: 'Admin' },
      data: 'save_ans:99aa00bb',
      message: { message_id: 7002, chat: { id: -1002, type: 'group' }, date: Math.floor(Date.now() / 1000) },
    });
    assert.equal(saveCbRes.success, true);
    assert.ok(cbAnswers.some((a) => /Saved/i.test(a)));

    // Utility commands: /list, /learned, /remember, /forget, /status, /reset_ids
    assert.equal((await solver.handleSolverMessage({ message_id: 9003, chat: { id: -1002, type: 'group' }, from: { id: 777, is_bot: false, first_name: 'Admin' }, date: 1, text: '/list' })).success, true);
    assert.equal((await solver.handleSolverMessage({ message_id: 9004, chat: { id: -1002, type: 'group' }, from: { id: 777, is_bot: false, first_name: 'Admin' }, date: 1, text: '/learned' })).success, true);
    assert.equal((await solver.handleSolverMessage({ message_id: 9005, chat: { id: -1002, type: 'group' }, from: { id: 777, is_bot: false, first_name: 'Admin' }, date: 1, text: '/status' })).success, true);
    assert.equal((await solver.handleSolverMessage({ message_id: 9006, chat: { id: -1002, type: 'group' }, from: { id: 777, is_bot: false, first_name: 'Admin' }, date: 1, text: '/reset_ids' })).success, true);

    // /inspect 01 using 2-digit ID
    const inspect01 = await solver.handleSolverMessage({
      message_id: 9007,
      chat: { id: -1002, type: 'group' },
      from: { id: 777, is_bot: false, first_name: 'Admin' },
      date: 1,
      text: '/inspect 01',
    });
    assert.equal(inspect01.success, true);
    assert.equal(inspect01.jobUuid, jobUuid);

    // skip_opt callback works on AWAITING_INPUT job
    repo.transition(jobUuid, CanonicalState.AWAITING_INPUT, 'WORKER', null, 'Optional Q');
    const skipRes = await solver.handleCallbackQuery({
      id: 'cb-skip-1',
      from: { id: 777, is_bot: false, first_name: 'Admin' },
      data: 'skip_opt:99aa00bb',
      message: { message_id: 7003, chat: { id: -1002, type: 'group' }, date: 1 },
    });
    assert.equal(skipRes.success, true);
    assert.match(receivedGuidance[1], /Skip any unanswered optional fields/i);
  } finally {
    fs.rmSync(tmpCfgDir, { recursive: true, force: true });
  }
});

test('Solver Governance: SUBMISSION_UNCERTAIN retries first via /confirm_not_submitted & /resolve, and aborts on --abort or retry exhaustion', async () => {
  const db = new DatabaseSync(':memory:');
  runMigrations(db);
  const repo = new QueueRepository(db);
  const mockTransport = new MockSolverTransport();
  const botClient = new TelegramBotClient('mock_token', mockTransport);

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'jobautom-unc-retry-'));
  try {
    const config = loadConfig({
      paths: { jobautomRoot: tmpRoot, workspaceRoot: path.join(tmpRoot, 'ws'), archiveDir: path.join(tmpRoot, 'arch') },
      telegram: {
        solverChatId: -1002,
        adminUserIds: [777],
        masterAdminUserIds: [777],
      },
    });
    const solver = new SolverService(db, config, botClient);

    const jobId = '44f11542-b1c0-4285-93e6-e5410770f66d';
    repo.enqueue({
      jobUuid: jobId,
      telegramChatId: -1001,
      telegramMessageId: 501,
      telegramUserId: 777,
      dedupHash: 'h-enterpret-retry',
      companyName: 'Enterpret',
      roleTitle: 'Software Engineering Intern',
      channelType: 'ATS_GREENHOUSE',
      canonicalPayloadJson: '{}',
      maxRetries: 2,
    });

    // Cycle 1: SUBMISSION_UNCERTAIN -> /confirm_not_submitted -> QUEUED retry (NOT ABORTED!)
    repo.dequeueNext('w1', 300);
    repo.transition(jobId, CanonicalState.RUNNING, 'WORKER');
    repo.setCheckpoint({ jobUuid: jobId, checkpointId: 'cp-ent-1', solverChatId: -1002 });
    repo.authorizeAndStartSubmission({ jobUuid: jobId, checkpointId: 'cp-ent-1', approvedBy: 777 });
    repo.markSubmissionUncertain({ jobUuid: jobId, reason: 'Submit timeout exceeded' });

    const confirmRetryRes = await solver.handleSolverMessage({
      message_id: 8001,
      chat: { id: -1002, type: 'group' },
      from: { id: 777, is_bot: false, first_name: 'Admin' },
      date: Math.floor(Date.now() / 1000),
      text: `/confirm_not_submitted #JOB-${jobId.slice(0, 8)}`,
    });
    assert.equal(confirmRetryRes.success, true);
    const afterConfirm = repo.getByUuid(jobId)!;
    assert.equal(afterConfirm.status, CanonicalState.QUEUED, '/confirm_not_submitted must re-queue when retries remain');
    assert.equal(afterConfirm.retry_count, 1);
    assert.equal(afterConfirm.submission_intent_at, null);

    // Cycle 2: Worker picks up retry -> hits SUBMISSION_UNCERTAIN again -> admin replies plain-text guidance directly to card -> QUEUED + sticky guidance preserved
    const dequeued2 = repo.dequeueNext('w1', 300);
    assert.equal(dequeued2?.job_uuid, jobId);
    repo.transition(jobId, CanonicalState.RUNNING, 'WORKER');
    repo.setCheckpoint({ jobUuid: jobId, checkpointId: 'cp-ent-2', solverChatId: -1002 });
    repo.authorizeAndStartSubmission({ jobUuid: jobId, checkpointId: 'cp-ent-2', approvedBy: 777 });
    repo.markSubmissionUncertain({ jobUuid: jobId, reason: 'Greenhouse security code needed' });

    const plainReplyRes = await solver.handleSolverMessage({
      message_id: 8002,
      chat: { id: -1002, type: 'group' },
      from: { id: 777, is_bot: false, first_name: 'Admin' },
      date: Math.floor(Date.now() / 1000),
      text: 'Code is XK92LM81',
      reply_to_message: {
        message_id: 8000,
        chat: { id: -1002, type: 'group' },
        date: Math.floor(Date.now() / 1000),
        text: `🚨 SUBMISSION OUTCOME UNCERTAIN: #JOB-${jobId.slice(0, 8)}`,
      },
    });
    assert.equal(plainReplyRes.success, true);
    const afterResolve = repo.getByUuid(jobId)!;
    assert.equal(afterResolve.status, CanonicalState.QUEUED);
    assert.deepEqual(repo.getResolveGuidanceHistory(jobId), ['Code is XK92LM81']);

    // Cycle 3: Explicit /confirm_not_submitted --abort transitions directly to ABORTED
    repo.dequeueNext('w1', 300);
    repo.transition(jobId, CanonicalState.RUNNING, 'WORKER');
    repo.setCheckpoint({ jobUuid: jobId, checkpointId: 'cp-ent-3', solverChatId: -1002 });
    repo.authorizeAndStartSubmission({ jobUuid: jobId, checkpointId: 'cp-ent-3', approvedBy: 777 });
    repo.markSubmissionUncertain({ jobUuid: jobId, reason: 'Closed portal' });

    const abortFlagRes = await solver.handleSolverMessage({
      message_id: 8003,
      chat: { id: -1002, type: 'group' },
      from: { id: 777, is_bot: false, first_name: 'Admin' },
      date: Math.floor(Date.now() / 1000),
      text: `/confirm_not_submitted --abort #JOB-${jobId.slice(0, 8)}`,
    });
    assert.equal(abortFlagRes.success, true);
    assert.equal(repo.getByUuid(jobId)?.status, CanonicalState.ABORTED);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});
