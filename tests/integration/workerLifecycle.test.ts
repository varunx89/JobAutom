import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { runMigrations } from '../../src/db/migrations.ts';
import { QueueRepository } from '../../src/db/queueRepo.ts';
import { WorkerDaemon } from '../../src/worker/workerDaemon.ts';
import { FakeAgyAdapter } from '../../src/adapters/cli/fakeAgyAdapter.ts';
import { CanonicalState } from '../../src/domain/states.ts';
import { loadConfig } from '../../src/config/env.ts';

test('WorkerDaemon: Lifecycle from Dequeue to Checkpoint and Approval', async () => {
  const db = new DatabaseSync(':memory:');
  runMigrations(db);

  const tmpWorkspace = path.join(os.tmpdir(), `jobautom-worker-test-${Date.now()}`);
  const config = loadConfig({
    paths: {
      workspaceRoot: tmpWorkspace,
    } as any,
    agy: {
      sessionTimeoutSec: 10,
    } as any,
  });

  const repo = new QueueRepository(db);
  const fakeCli = new FakeAgyAdapter();
  const worker = new WorkerDaemon(db, config, fakeCli);

  // Enqueue job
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

  // Execute worker step
  await worker.step();

  // Wait for fake agent to emit progress and reach checkpoint
  await new Promise((r) => setTimeout(r, 150));

  // Check state is now PAUSED_WAITING_VERIFICATION
  const pausedJob = repo.getByUuid('uuid-worker-1');
  assert.equal(pausedJob?.status, CanonicalState.PAUSED_WAITING_VERIFICATION);

  // Verify workspace files were staged
  const wsPaths = path.join(tmpWorkspace, 'uuid-worker-1');
  assert.ok(fs.existsSync(path.join(wsPaths, 'input', 'job_metadata.json')));
  assert.ok(fs.existsSync(path.join(wsPaths, 'artifacts', 'verification_fullpage.png')));
  assert.ok(fs.existsSync(path.join(wsPaths, 'artifacts', 'pre_submission_summary.json')));

  // Admin approves via /done
  await worker.approveSubmission('uuid-worker-1', 999);

  // Wait for agent to process approval input and emit completion
  await new Promise((r) => setTimeout(r, 50));

  const completingJob = repo.getByUuid('uuid-worker-1');
  assert.equal(completingJob?.status, CanonicalState.COMPLETING);

  // Verify submission receipt screenshot was written
  assert.ok(fs.existsSync(path.join(wsPaths, 'artifacts', 'submission_receipt.png')));

  // Cleanup
  await worker.stop();
  fs.rmSync(tmpWorkspace, { recursive: true, force: true });
});

test('WorkerDaemon: Session Timeout Watchdog', async () => {
  const db = new DatabaseSync(':memory:');
  runMigrations(db);

  const tmpWorkspace = path.join(os.tmpdir(), `jobautom-timeout-test-${Date.now()}`);
  const config = loadConfig({
    paths: {
      workspaceRoot: tmpWorkspace,
    } as any,
    agy: {
      sessionTimeoutSec: 0.1, // 100ms timeout
    } as any,
  });

  const repo = new QueueRepository(db);
  const fakeCli = new FakeAgyAdapter();
  fakeCli.scenario = 'TIMEOUT_HANG'; // Session hangs

  const worker = new WorkerDaemon(db, config, fakeCli);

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
  });

  await worker.step();

  // Wait past 100ms timeout
  await new Promise((r) => setTimeout(r, 200));

  // Next step triggers watchdog kill
  await worker.step();

  const timedOutJob = repo.getByUuid('uuid-hang');
  assert.equal(timedOutJob?.status, CanonicalState.FAILED_RETRYABLE);
  assert.equal(timedOutJob?.retry_count, 1);

  await worker.stop();
  fs.rmSync(tmpWorkspace, { recursive: true, force: true });
});
