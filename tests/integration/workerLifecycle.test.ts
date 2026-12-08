import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import http from 'node:http';
import { DatabaseSync } from 'node:sqlite';
import { runMigrations } from '../../src/db/migrations.ts';
import { QueueRepository } from '../../src/db/queueRepo.ts';
import { WorkerDaemon } from '../../src/worker/workerDaemon.ts';
import { WorkspaceManager } from '../../src/worker/workspaceManager.ts';
import { FakeAgyAdapter } from '../../src/adapters/cli/fakeAgyAdapter.ts';
import { CanonicalState } from '../../src/domain/states.ts';
import { loadConfig } from '../../src/config/env.ts';
import type { CandidateMasterProfile } from '../../src/config/schemas.ts';
import { TelegramBotClient, type TelegramClientTransport } from '../../src/telegram/client.ts';
import type { InlineKeyboardMarkup, TelegramMessage } from '../../src/telegram/types.ts';

function writeTempCandidateProfile(configDir: string): CandidateMasterProfile {
  fs.mkdirSync(configDir, { recursive: true });
  const profile: CandidateMasterProfile = {
    factual_identity: {
      full_legal_name: 'Aarav Kulkarni',
      first_name: 'Aarav',
      last_name: 'Kulkarni',
      citizenship: 'Indian',
    },
    contact: {
      primary_email: 'aarav.test@example.invalid',
      phone_number: '+919000000001',
      current_city: 'Pune',
      country: 'India',
    },
    factual_education: [
      {
        institution: 'Pune Institute of Technology',
        degree: 'B.Tech',
        field_of_study: 'Computer Science',
        graduation_year: 2025,
      },
    ],
    factual_experience: [
      {
        company: 'Kaveri Cloud Systems Pvt Ltd',
        role: 'Backend Intern',
        start_date: '2024-05',
        end_date: '2024-08',
        is_current: false,
        verified_bullets: ['Built SQL reporting jobs'],
      },
    ],
    skills: { primary_technical: ['TypeScript', 'SQL'] },
  };
  fs.writeFileSync(path.join(configDir, 'candidate_profile.json'), JSON.stringify(profile, null, 2));
  return profile;
}

function createNoopBotClient(): TelegramBotClient {
  const transport: TelegramClientTransport = {
    async sendMessage(chatId: number, text: string, _reply?: number, _kb?: InlineKeyboardMarkup): Promise<TelegramMessage> {
      return { message_id: 1, chat: { id: chatId, type: 'group' }, date: 1, text };
    },
    async editMessageText(): Promise<boolean> {
      return true;
    },
    async sendPhoto(chatId: number, _photo: Buffer, caption: string): Promise<TelegramMessage> {
      return { message_id: 2, chat: { id: chatId, type: 'group' }, date: 1, caption };
    },
    async downloadFile(): Promise<Buffer> {
      return Buffer.alloc(0);
    },
  };
  return new TelegramBotClient('mock_token', transport);
}

test('WorkerDaemon: Lifecycle from Dequeue to Checkpoint, Approval, Archive & Cleanup', async () => {
  const db = new DatabaseSync(':memory:');
  runMigrations(db);

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'jobautom-worker-test-'));
  const tmpWorkspace = path.join(tmpRoot, 'workspaces');
  const tmpArchive = path.join(tmpRoot, 'archives');
  const tmpConfig = path.join(tmpRoot, 'config');
  writeTempCandidateProfile(tmpConfig);

  const config = loadConfig({
    paths: {
      workspaceRoot: tmpWorkspace,
      archiveDir: tmpArchive,
      configDir: tmpConfig,
    } as any,
    agy: {
      launchAdapter: 'fake',
      sessionTimeoutSec: 10,
      strictSubmissionBoundary: false,
    } as any,
  });

  const repo = new QueueRepository(db);
  const fakeCli = new FakeAgyAdapter();
  const bot = createNoopBotClient();
  const worker = new WorkerDaemon(db, config, fakeCli, bot, bot);

  repo.enqueue({
    jobUuid: 'uuid-worker-1',
    telegramChatId: -1001,
    telegramMessageId: 101,
    telegramUserId: 501,
    dedupHash: 'hash-worker-1',
    companyName: 'Blinkit',
    roleTitle: 'Data Analyst',
    channelType: 'GOOGLE_FORM',
    canonicalPayloadJson: JSON.stringify({
      job_uuid: 'uuid-worker-1',
      company_name: 'Blinkit',
      role_title: 'Data Analyst',
      channel_type: 'GOOGLE_FORM',
      application_target: { web_url: 'https://docs.google.com/forms/d/e/123/viewform' },
      provenance: { telegram_chat_id: -1001, telegram_message_id: 101, captured_at: new Date().toISOString() },
    }),
  });

  await worker.step();
  await new Promise((r) => setTimeout(r, 150));

  const pausedJob = repo.getByUuid('uuid-worker-1');
  assert.equal(pausedJob?.status, CanonicalState.PAUSED_WAITING_VERIFICATION);
  assert.ok(pausedJob?.checkpoint_id);
  assert.ok(pausedJob?.approval_nonce_hash);

  // Human-wait state must NOT be killed by active sessionTimeoutSec
  await worker.step();
  assert.equal(repo.getByUuid('uuid-worker-1')?.status, CanonicalState.PAUSED_WAITING_VERIFICATION);

  const wsPaths = path.join(tmpWorkspace, 'uuid-worker-1');
  assert.ok(fs.existsSync(path.join(wsPaths, 'input', 'job_metadata.json')));
  assert.ok(fs.existsSync(path.join(wsPaths, 'artifacts', 'verification_fullpage.png')));
  assert.ok(fs.existsSync(path.join(wsPaths, 'artifacts', 'pre_submission_summary.json')));

  await worker.approveSubmission('uuid-worker-1', 999, { checkpointId: pausedJob!.checkpoint_id! });
  await new Promise((r) => setTimeout(r, 100));

  const doneJob = repo.getByUuid('uuid-worker-1');
  assert.equal(doneJob?.status, CanonicalState.DONE);
  assert.ok(doneJob?.archive_path && fs.existsSync(doneJob.archive_path));
  assert.equal(fs.existsSync(wsPaths), false);

  await worker.stop();
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

test('WorkerDaemon: strictSubmissionBoundary=true Fails Closed on Unrestricted Adapter', async () => {
  const db = new DatabaseSync(':memory:');
  runMigrations(db);

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'jobautom-strict-test-'));
  const tmpConfig = path.join(tmpRoot, 'config');
  writeTempCandidateProfile(tmpConfig);

  const config = loadConfig({
    paths: {
      workspaceRoot: path.join(tmpRoot, 'workspaces'),
      archiveDir: path.join(tmpRoot, 'archives'),
      configDir: tmpConfig,
    } as any,
    agy: {
      launchAdapter: 'fake',
      strictSubmissionBoundary: true,
    } as any,
  });

  const repo = new QueueRepository(db);
  const bot = createNoopBotClient();
  const worker = new WorkerDaemon(db, config, new FakeAgyAdapter(), bot, bot);

  // Prime boot recovery so this test exercises the runtime step() sweep
  await worker.step();

  repo.enqueue({
    jobUuid: 'uuid-strict-1',
    telegramChatId: -1001,
    telegramMessageId: 105,
    telegramUserId: 501,
    dedupHash: 'hash-strict-1',
    companyName: 'StrictCo',
    roleTitle: 'Eng',
    channelType: 'GOOGLE_FORM',
    canonicalPayloadJson: JSON.stringify({
      job_uuid: 'uuid-strict-1',
      company_name: 'StrictCo',
      role_title: 'Eng',
      channel_type: 'GOOGLE_FORM',
      application_target: { web_url: 'https://docs.google.com/forms/d/e/123/viewform' },
      provenance: { telegram_chat_id: -1001, telegram_message_id: 105, captured_at: new Date().toISOString() },
    }),
  });

  await worker.step();

  const row = repo.getByUuid('uuid-strict-1');
  assert.equal(row?.status, CanonicalState.ABORTED);
  assert.match(row?.error_reason ?? '', /SUBMISSION_BOUNDARY_UNENFORCED/);

  await worker.stop();
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

test('WorkerDaemon: Session Timeout Watchdog Schedules QUEUED Retry (Never Strands in FAILED_RETRYABLE)', async () => {
  const db = new DatabaseSync(':memory:');
  runMigrations(db);

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'jobautom-timeout-test-'));
  const tmpWorkspace = path.join(tmpRoot, 'workspaces');
  const tmpConfig = path.join(tmpRoot, 'config');
  writeTempCandidateProfile(tmpConfig);

  const config = loadConfig({
    paths: {
      workspaceRoot: tmpWorkspace,
      archiveDir: path.join(tmpRoot, 'archives'),
      configDir: tmpConfig,
    } as any,
    agy: {
      launchAdapter: 'fake',
      sessionTimeoutSec: 0.1,
      strictSubmissionBoundary: false,
    } as any,
  });

  const repo = new QueueRepository(db);
  const fakeCli = new FakeAgyAdapter();
  fakeCli.scenario = 'TIMEOUT_HANG';
  const bot = createNoopBotClient();

  const worker = new WorkerDaemon(db, config, fakeCli, bot, bot);

  repo.enqueue({
    jobUuid: 'uuid-hang',
    telegramChatId: -1001,
    telegramMessageId: 102,
    telegramUserId: 501,
    dedupHash: 'hash-hang',
    companyName: 'Hang Corp',
    roleTitle: 'Slow Worker',
    channelType: 'GOOGLE_FORM',
    canonicalPayloadJson: JSON.stringify({
      job_uuid: 'uuid-hang',
      company_name: 'Hang Corp',
      role_title: 'Slow Worker',
      channel_type: 'GOOGLE_FORM',
      application_target: { web_url: 'https://hang.example.com' },
      provenance: { telegram_chat_id: -1001, telegram_message_id: 102, captured_at: new Date().toISOString() },
    }),
    maxRetries: 2,
  });

  await worker.step();
  await new Promise((r) => setTimeout(r, 200));
  await worker.step();

  const timedOutJob = repo.getByUuid('uuid-hang');
  assert.equal(timedOutJob?.status, CanonicalState.QUEUED);
  assert.equal(timedOutJob?.retry_count, 1);
  assert.ok(timedOutJob?.next_attempt_at);

  const failedAudit = db
    .prepare("SELECT COUNT(*) as c FROM audit_events WHERE job_uuid = ? AND to_state = 'FAILED_RETRYABLE'")
    .get('uuid-hang') as { c: number };
  assert.equal(failedAudit.c, 1);

  await worker.stop();
  new WorkspaceManager(tmpWorkspace).cleanupWorkspace('uuid-hang');
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

test('WorkerDaemon: Auto-finalizes COMPLETING job after /confirm_submitted to DONE and cleans workspace', async () => {
  const db = new DatabaseSync(':memory:');
  runMigrations(db);

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'jobautom-completing-test-'));
  const tmpWorkspace = path.join(tmpRoot, 'workspaces');
  const tmpArchive = path.join(tmpRoot, 'archives');
  const tmpConfig = path.join(tmpRoot, 'config');
  fs.mkdirSync(tmpArchive, { recursive: true });
  writeTempCandidateProfile(tmpConfig);

  const config = loadConfig({
    paths: {
      workspaceRoot: tmpWorkspace,
      archiveDir: tmpArchive,
      configDir: tmpConfig,
    } as any,
    agy: {
      launchAdapter: 'fake',
      strictSubmissionBoundary: false,
    } as any,
    telemetry: {
      provider: 'disabled',
    } as any,
  });

  const repo = new QueueRepository(db);
  const fakeCli = new FakeAgyAdapter();
  const bot = createNoopBotClient();
  const worker = new WorkerDaemon(db, config, fakeCli, bot, bot);

  repo.enqueue({
    jobUuid: 'uuid-comp-1',
    telegramChatId: -1001,
    telegramMessageId: 201,
    telegramUserId: 501,
    dedupHash: 'hash-comp-1',
    companyName: 'Supabase',
    roleTitle: 'Software Engineer',
    channelType: 'ASHBY',
    canonicalPayloadJson: JSON.stringify({
      job_uuid: 'uuid-comp-1',
      company_name: 'Supabase',
      role_title: 'Software Engineer',
      channel_type: 'ASHBY',
      application_target: { web_url: 'https://jobs.ashbyhq.com/supabase/1' },
      provenance: { telegram_chat_id: -1001, telegram_message_id: 201, captured_at: new Date().toISOString() },
    }),
  });

  repo.dequeueNext('worker-1', 300);
  repo.transition('uuid-comp-1', CanonicalState.RUNNING, 'WORKER', null);
  repo.transition('uuid-comp-1', CanonicalState.PAUSED_WAITING_VERIFICATION, 'WORKER', null, {
    checkpointId: 'cp-comp-1',
    approvalNonceHash: 'nonce-hash-1',
    approvalExpiresAt: new Date(Date.now() + 60_000).toISOString(),
  });
  repo.transition('uuid-comp-1', CanonicalState.SUBMITTING, 'ADMIN', 501);
  repo.markSubmissionUncertain({
    jobUuid: 'uuid-comp-1',
    actor: 'SYSTEM',
    reason: 'Submit timeout exceeded (122s > 120s)',
  });
  repo.resolveUncertainOutcome({
    jobUuid: 'uuid-comp-1',
    outcome: 'confirmed_submitted',
    adminId: 501,
    adminUsername: 'admin',
    candidateFingerprint: 'fp-1',
  });

  const wm = new WorkspaceManager(tmpWorkspace);
  const wsPaths = wm.getWorkspacePaths('uuid-comp-1');
  fs.mkdirSync(wsPaths.artifactsDir, { recursive: true });
  fs.writeFileSync(wsPaths.submissionReceiptPath, Buffer.from('fake-png-receipt'));

  assert.equal(repo.getByUuid('uuid-comp-1')?.status, CanonicalState.COMPLETING);

  await worker.step();

  const finalJob = repo.getByUuid('uuid-comp-1');
  assert.equal(finalJob?.status, CanonicalState.DONE);
  assert.ok(finalJob?.archive_path && fs.existsSync(finalJob.archive_path));
  assert.equal(fs.existsSync(wsPaths.workspaceDir), false);

  await worker.stop();
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

test('WorkerDaemon.step() recovers orphaned SUBMITTING job with dead PID to SUBMISSION_UNCERTAIN without waiting for lease expiry', async () => {
  const db = new DatabaseSync(':memory:');
  runMigrations(db);

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'jobautom-sub-orphan-'));
  const tmpWorkspace = path.join(tmpRoot, 'workspaces');
  const tmpArchive = path.join(tmpRoot, 'archives');
  const tmpConfig = path.join(tmpRoot, 'config');
  writeTempCandidateProfile(tmpConfig);

  const config = loadConfig({
    paths: {
      workspaceRoot: tmpWorkspace,
      archiveDir: tmpArchive,
      configDir: tmpConfig,
    } as any,
    agy: {
      launchAdapter: 'fake',
      strictSubmissionBoundary: false,
    } as any,
    telemetry: {
      provider: 'disabled',
    } as any,
  });

  const repo = new QueueRepository(db);
  const bot = createNoopBotClient();
  const worker = new WorkerDaemon(db, config, new FakeAgyAdapter(), bot, bot);

  // Prime boot recovery so this test exercises the runtime step() sweep
  await worker.step();

  repo.enqueue({
    jobUuid: 'uuid-sub-orphan-1',
    telegramChatId: -1001,
    telegramMessageId: 77,
    telegramUserId: 9001,
    dedupHash: 'dedup-sub-orphan-1',
    companyName: 'Juspay',
    roleTitle: 'SDE Intern',
    channelType: 'URL_DIRECT',
    canonicalPayloadJson: JSON.stringify({
      job_uuid: 'uuid-sub-orphan-1',
      company_name: 'Juspay',
      role_title: 'SDE Intern',
      channel_type: 'URL_DIRECT',
      application_target: { web_url: 'https://joinus.juspay.in/?jobId=DEV-BE02' },
    }),
  });

  // Lease far in the future (900s), dead worker_pid (999999)
  repo.dequeueNext(config.queue.workerInstanceId, 900, 999999);
  repo.transition('uuid-sub-orphan-1', CanonicalState.RUNNING, 'WORKER', null);
  repo.transition('uuid-sub-orphan-1', CanonicalState.PAUSED_WAITING_VERIFICATION, 'WORKER', null, {
    checkpointId: 'cp-sub-orphan-1',
    approvalNonceHash: 'nonce-hash-orphan-1',
    approvalExpiresAt: new Date(Date.now() + 60_000).toISOString(),
  });
  repo.authorizeAndStartSubmission({
    jobUuid: 'uuid-sub-orphan-1',
    checkpointId: 'cp-sub-orphan-1',
    approvalNonceHash: 'nonce-hash-orphan-1',
    approvedBy: 501,
    submissionBoundaryMode: 'enforced_token',
  });

  assert.equal(repo.getByUuid('uuid-sub-orphan-1')?.status, CanonicalState.SUBMITTING);

  await worker.step();

  const recovered = repo.getByUuid('uuid-sub-orphan-1');
  assert.equal(recovered?.status, CanonicalState.SUBMISSION_UNCERTAIN);
  assert.match(recovered?.error_reason || '', /exited without completion signal/);

  await worker.stop();
  db.close();
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

test('WorkerDaemon.handleAwaitingInput() during SUBMITTING transitions cleanly to AWAITING_INPUT (OTP/security-code gate) while COMPLETING escalates to SUBMISSION_UNCERTAIN', async () => {
  const db = new DatabaseSync(':memory:');
  runMigrations(db);

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'jobautom-sub-await-'));
  const tmpWorkspace = path.join(tmpRoot, 'workspaces');
  const tmpArchive = path.join(tmpRoot, 'archives');
  const tmpConfig = path.join(tmpRoot, 'config');
  writeTempCandidateProfile(tmpConfig);

  const config = loadConfig({
    paths: {
      workspaceRoot: tmpWorkspace,
      archiveDir: tmpArchive,
      configDir: tmpConfig,
    } as any,
    agy: {
      launchAdapter: 'fake',
      strictSubmissionBoundary: false,
    } as any,
    telemetry: {
      provider: 'disabled',
    } as any,
  });

  const repo = new QueueRepository(db);
  const bot = createNoopBotClient();
  const worker = new WorkerDaemon(db, config, new FakeAgyAdapter(), bot, bot);

  // Prime boot recovery so this test exercises the runtime step() sweep
  await worker.step();

  repo.enqueue({
    jobUuid: 'uuid-sub-await-1',
    telegramChatId: -1001,
    telegramMessageId: 88,
    telegramUserId: 9001,
    dedupHash: 'dedup-sub-await-1',
    companyName: 'Enterpret',
    roleTitle: 'Software Engineering Intern',
    channelType: 'ATS_GREENHOUSE',
    canonicalPayloadJson: '{}',
  });

  repo.dequeueNext(config.queue.workerInstanceId, 900);
  repo.transition('uuid-sub-await-1', CanonicalState.RUNNING, 'WORKER', null);
  repo.transition('uuid-sub-await-1', CanonicalState.PAUSED_WAITING_VERIFICATION, 'WORKER', null, {
    checkpointId: 'cp-sub-await-1',
    approvalNonceHash: 'nonce-hash-await-1',
    approvalExpiresAt: new Date(Date.now() + 60_000).toISOString(),
  });
  repo.authorizeAndStartSubmission({
    jobUuid: 'uuid-sub-await-1',
    checkpointId: 'cp-sub-await-1',
    approvalNonceHash: 'nonce-hash-await-1',
    approvedBy: 501,
    submissionBoundaryMode: 'enforced_token',
  });

  const job = repo.getByUuid('uuid-sub-await-1')!;
  const fakeSession: any = {
    job,
    paths: { logsDir: tmpRoot },
    instance: { pid: null, isAlive: true },
    leaseEpoch: job.lease_epoch,
    submitting: true,
    submitStartTime: Date.now(),
    resuming: false,
  };

  await (worker as any).handleAwaitingInput(
    fakeSession,
    'Enter 8-character Greenhouse email verification code sent to varunchopra2003@gmail.com'
  );

  const updated = repo.getByUuid('uuid-sub-await-1');
  assert.equal(updated?.status, CanonicalState.AWAITING_INPUT);
  assert.equal(updated?.submission_intent_at, null);
  assert.equal(updated?.checkpoint_id, null);
  assert.match(updated?.resolution_notes || '', /8-character Greenhouse email verification code/);
  assert.equal(fakeSession.submitting, false);
  assert.equal(fakeSession.submitStartTime, null);

  // Confirm COMPLETING still escalates fail-closed to SUBMISSION_UNCERTAIN
  repo.enqueue({
    jobUuid: 'uuid-comp-await-2',
    telegramChatId: -1001,
    telegramMessageId: 89,
    telegramUserId: 9001,
    dedupHash: 'dedup-comp-await-2',
    companyName: 'CompCorp',
    roleTitle: 'Backend Intern',
    channelType: 'ATS_GREENHOUSE',
    canonicalPayloadJson: '{}',
  });
  // Abort first job so we can test second job in COMPLETING
  repo.transition('uuid-sub-await-1', CanonicalState.ABORTED, 'ADMIN', 501, 'Done with part 1');
  repo.dequeueNext(config.queue.workerInstanceId, 900);
  repo.transition('uuid-comp-await-2', CanonicalState.RUNNING, 'WORKER', null);
  repo.transition('uuid-comp-await-2', CanonicalState.PAUSED_WAITING_VERIFICATION, 'WORKER', null, {
    checkpointId: 'cp-comp-2',
    approvalNonceHash: 'nonce-comp-2',
    approvalExpiresAt: new Date(Date.now() + 60_000).toISOString(),
  });
  repo.authorizeAndStartSubmission({
    jobUuid: 'uuid-comp-await-2',
    checkpointId: 'cp-comp-2',
    approvalNonceHash: 'nonce-comp-2',
    approvedBy: 501,
    submissionBoundaryMode: 'enforced_token',
  });
  repo.confirmSubmissionResult({ jobUuid: 'uuid-comp-await-2', candidateFingerprint: 'fp-1' });
  const compJob = repo.getByUuid('uuid-comp-await-2')!;
  await (worker as any).handleAwaitingInput(
    { job: compJob, paths: { logsDir: tmpRoot }, instance: { pid: null, isAlive: false }, leaseEpoch: compJob.lease_epoch },
    'Unexpected late prompt during COMPLETING'
  );
  assert.equal(repo.getByUuid('uuid-comp-await-2')?.status, CanonicalState.SUBMISSION_UNCERTAIN);

  await worker.stop();
  db.close();
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

test('WorkerDaemon.approveSubmission() writes artifacts/submission_receipt.png guidance cleanly without screenshots/ mismatch', async () => {
  const db = new DatabaseSync(':memory:');
  runMigrations(db);

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'jobautom-resume-submit-'));
  const tmpWorkspace = path.join(tmpRoot, 'workspaces');
  const tmpArchive = path.join(tmpRoot, 'archives');
  const tmpConfig = path.join(tmpRoot, 'config');
  writeTempCandidateProfile(tmpConfig);

  const config = loadConfig({
    paths: {
      workspaceRoot: tmpWorkspace,
      archiveDir: tmpArchive,
      configDir: tmpConfig,
    } as any,
    agy: {
      launchAdapter: 'fake',
      strictSubmissionBoundary: false,
    } as any,
    telemetry: {
      provider: 'disabled',
    } as any,
  });

  const repo = new QueueRepository(db);
  const bot = createNoopBotClient();
  const worker = new WorkerDaemon(db, config, new FakeAgyAdapter(), bot, bot);

  repo.enqueue({
    jobUuid: 'uuid-resume-submit-1',
    telegramChatId: -1001,
    telegramMessageId: 89,
    telegramUserId: 9001,
    dedupHash: 'dedup-resume-submit-1',
    companyName: 'Mphasis',
    roleTitle: 'SE Trainee',
    channelType: 'GOOGLE_FORM',
    canonicalPayloadJson: JSON.stringify({
      job_uuid: 'uuid-resume-submit-1',
      company_name: 'Mphasis',
      role_title: 'SE Trainee',
      channel_type: 'GOOGLE_FORM',
      application_target: { web_url: 'https://docs.google.com/forms/d/e/123/viewform' },
      provenance: { telegram_chat_id: -1001, telegram_message_id: 89, captured_at: new Date().toISOString() },
    }),
  });

  const job = repo.dequeueNext(config.queue.workerInstanceId, 900)!;
  const wsManager = (worker as any).workspaceManager;
  const paths = wsManager.provisionWorkspace(
    job.job_uuid,
    JSON.parse(job.canonical_payload_json),
    'Simple JD',
    config.paths ? JSON.parse(fs.readFileSync(path.join(tmpConfig, 'candidate_profile.json'), 'utf8')) : {},
    { job_uuid: job.job_uuid }
  );
  repo.transition(job.job_uuid, CanonicalState.RUNNING, 'WORKER', null);
  repo.transition(job.job_uuid, CanonicalState.PAUSED_WAITING_VERIFICATION, 'WORKER', null, {
    checkpointId: 'cp-rs-1',
    approvalNonceHash: 'nonce-hash-rs-1',
    approvalExpiresAt: new Date(Date.now() + 60_000).toISOString(),
  });

  // Force resumeAgyTurn path by spying on resumeAgyTurn and keeping activeSession non-alive
  let capturedPrompt = '';
  (worker as any).resumeAgyTurn = async (_s: any, filename: string, promptContent: string) => {
    assert.equal(filename, 'resume_submit.md');
    capturedPrompt = promptContent;
  };

  await worker.approveSubmission(job.job_uuid, 501, 'cp-rs-1');
  assert.ok(capturedPrompt.includes('artifacts/submission_receipt.png'));
  assert.equal(capturedPrompt.includes('screenshots/submission_receipt.png'), false);
  assert.ok(capturedPrompt.includes('browser_cdp.py close <TAB_ID>'));

  await worker.stop();
  db.close();
  wsManager.cleanupWorkspace(job.job_uuid);
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

test('WorkerDaemon: Full 2-phase lifecycle via desktop_server adapter persists conversation_id across restart and archives DONE', async (t) => {
  const cascades = new Map<string, { status: string; steps: any[] }>();
  const seenRpcs: string[] = [];
  let cidSeq = 0;

  const mockServer = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const method = req.url?.split('/').pop() ?? '';
      seenRpcs.push(method);
      const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};

      if (method === 'GetStatus') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end('{}');
        return;
      }
      if (method === 'HasAuthToken') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ hasToken: true }));
        return;
      }
      if (method === 'GetUserStatus') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            userStatus: {
              cascadeModelConfigData: {
                defaultOverrideModelConfig: { modelOrAlias: { model: 'MODEL_PLACEHOLDER_M525' } },
              },
            },
          })
        );
        return;
      }
      if (method === 'StartCascade') {
        cidSeq++;
        const cascadeId = `desktop-conv-${cidSeq}`;
        const wsUri: string = body.workspaceUris?.[0] ?? '';
        const wsDir = wsUri.replace(/^file:\/\//, '');
        cascades.set(cascadeId, { status: 'CASCADE_RUN_STATUS_IDLE', steps: [] });
        (cascades.get(cascadeId) as any).wsDir = wsDir;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ cascadeId }));
        return;
      }
      if (method === 'GetCascadeTrajectory') {
        const st = cascades.get(body.cascadeId);
        res.writeHead(st ? 200 : 404, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify(
            st
              ? { status: st.status, numTotalSteps: st.steps.length }
              : { code: 'not_found', message: 'not found' }
          )
        );
        return;
      }
      if (method === 'GetCascadeTrajectorySteps') {
        const st = cascades.get(body.cascadeId);
        const offset = body.stepOffset ?? 0;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ steps: st ? st.steps.slice(offset) : [] }));
        return;
      }
      if (method === 'SendUserCascadeMessage') {
        const st = cascades.get(body.cascadeId) as any;
        st.status = 'CASCADE_RUN_STATUS_RUNNING';
        const prompt = String(body.items?.[0]?.text ?? '');
        st.steps.push({ type: 'CORTEX_STEP_TYPE_USER_INPUT', status: 'CORTEX_STEP_STATUS_DONE' });
        const m = prompt.match(/\[JOB_EVENT:([A-Za-z0-9_-]+)\]/);
        const nonce = m ? m[1] : 'UNKNOWN';

        if (!prompt.includes('[AUTHORIZATION GRANTED]')) {
          const artifactsDir = path.join(st.wsDir, 'artifacts');
          const workingDir = path.join(st.wsDir, 'working');
          fs.mkdirSync(artifactsDir, { recursive: true });
          fs.mkdirSync(workingDir, { recursive: true });
          fs.writeFileSync(path.join(artifactsDir, 'JD.md'), '# JD\nBackend Intern\n');
          fs.writeFileSync(
            path.join(artifactsDir, 'pre_submission_summary.json'),
            JSON.stringify({
              full_legal_name: 'Aarav Kulkarni',
              email: 'aarav.test@example.invalid',
            })
          );
          fs.writeFileSync(
            path.join(artifactsDir, 'verification_fullpage.png'),
            Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00])
          );
          fs.writeFileSync(
            path.join(workingDir, 'resume.pdf'),
            Buffer.from('%PDF-1.4\n%%EOF\n')
          );
          setTimeout(() => {
            st.steps.push({
              type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE',
              status: 'CORTEX_STEP_STATUS_DONE',
              plannerResponse: {
                response: `[JOB_EVENT:${nonce}] [[JOB_CHECKPOINT_VERIFICATION_REQUIRED]]\n`,
              },
            });
            st.status = 'CASCADE_RUN_STATUS_IDLE';
          }, 40);
        } else {
          const artifactsDir = path.join(st.wsDir, 'artifacts');
          fs.writeFileSync(
            path.join(artifactsDir, 'submission_receipt.png'),
            Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x01])
          );
          setTimeout(() => {
            st.steps.push({
              type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE',
              status: 'CORTEX_STEP_STATUS_DONE',
              plannerResponse: {
                response: `[JOB_EVENT:${nonce}] [[JOB_COMPLETED_SUCCESSFULLY]]\n`,
              },
            });
            st.status = 'CASCADE_RUN_STATUS_IDLE';
          }, 40);
        }

        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end('{}');
        return;
      }
      res.writeHead(404);
      res.end('Not found');
    });
  });

  await new Promise<void>((resolve) => mockServer.listen(0, '127.0.0.1', resolve));
  const port = (mockServer.address() as any).port;

  const db = new DatabaseSync(':memory:');
  runMigrations(db);
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'jobautom-desktop-e2e-'));
  const tmpDaemonDir = path.join(tmpRoot, 'daemon');
  const tmpWorkspace = path.join(tmpRoot, 'workspaces');
  const tmpArchive = path.join(tmpRoot, 'archives');
  const tmpConfig = path.join(tmpRoot, 'config');
  fs.mkdirSync(tmpDaemonDir, { recursive: true });
  fs.writeFileSync(
    path.join(tmpDaemonDir, 'ls_test.json'),
    JSON.stringify({ pid: process.pid, httpPort: port, csrfToken: 'tok-e2e' })
  );
  writeTempCandidateProfile(tmpConfig);

  t.after(async () => {
    await new Promise<void>((resolve) => mockServer.close(() => resolve()));
    db.close();
    new WorkspaceManager(tmpWorkspace).cleanupWorkspace('uuid-desktop-e2e-1');
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  const config = loadConfig({
    paths: {
      workspaceRoot: tmpWorkspace,
      archiveDir: tmpArchive,
      configDir: tmpConfig,
    } as any,
    agy: {
      launchAdapter: 'desktop_server',
      daemonDir: tmpDaemonDir,
      pollIntervalMs: 40,
      strictSubmissionBoundary: true,
      sessionTimeoutSec: 15,
      submitTimeoutSec: 15,
    } as any,
    telemetry: { provider: 'disabled' } as any,
  });

  const repo = new QueueRepository(db);
  const bot = createNoopBotClient();
  const worker1 = new WorkerDaemon(db, config, undefined, bot, bot);
  await worker1.loadProfile();

  repo.enqueue({
    jobUuid: 'uuid-desktop-e2e-1',
    telegramChatId: -1001,
    telegramMessageId: 101,
    telegramUserId: 9001,
    dedupHash: 'dedup-desktop-e2e-1',
    companyName: 'DesktopCorp',
    roleTitle: 'Systems Intern',
    channelType: 'GREENHOUSE',
    canonicalPayloadJson: JSON.stringify({
      job_uuid: 'uuid-desktop-e2e-1',
      company_name: 'DesktopCorp',
      role_title: 'Systems Intern',
      channel_type: 'GREENHOUSE',
      application_target: { web_url: 'https://boards.greenhouse.io/desktopcorp/jobs/1' },
      provenance: { telegram_chat_id: -1001, telegram_message_id: 101, captured_at: new Date().toISOString() },
    }),
  });

  await worker1.step();

  // Wait until checkpoint pauses the job
  for (let i = 0; i < 40; i++) {
    const row = repo.getByUuid('uuid-desktop-e2e-1');
    if (row?.status === CanonicalState.PAUSED_WAITING_VERIFICATION) break;
    await new Promise((r) => setTimeout(r, 35));
  }
  const pausedRow = repo.getByUuid('uuid-desktop-e2e-1')!;
  assert.equal(pausedRow.status, CanonicalState.PAUSED_WAITING_VERIFICATION);
  assert.equal(pausedRow.worker_pid, null);

  const convFile = path.join(tmpWorkspace, 'uuid-desktop-e2e-1', '.agy', 'conversation_id');
  assert.equal(fs.readFileSync(convFile, 'utf8').trim(), 'desktop-conv-1');

  await worker1.stop();

  // Simulate process restart with a brand new WorkerDaemon instance reusing same DB & workspace
  const worker2 = new WorkerDaemon(db, config, undefined, bot, bot);
  await worker2.loadProfile();
  await worker2.approveSubmission('uuid-desktop-e2e-1', 501, pausedRow.checkpoint_id!);

  for (let i = 0; i < 40; i++) {
    const row = repo.getByUuid('uuid-desktop-e2e-1');
    if (row?.status === CanonicalState.DONE) break;
    await new Promise((r) => setTimeout(r, 35));
  }

  const doneRow = repo.getByUuid('uuid-desktop-e2e-1')!;
  assert.equal(doneRow.status, CanonicalState.DONE);
  assert.equal(seenRpcs.filter((m) => m === 'StartCascade').length, 1);
  assert.equal(seenRpcs.filter((m) => m === 'SendUserCascadeMessage').length, 2);

  await worker2.stop();
});
