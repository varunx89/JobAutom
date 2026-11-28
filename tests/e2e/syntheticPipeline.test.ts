import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { runMigrations } from '../../src/db/migrations.ts';
import { IngestionService } from '../../src/telegram/ingestionService.ts';
import { SolverService } from '../../src/telegram/solverService.ts';
import { WorkerDaemon } from '../../src/worker/workerDaemon.ts';
import { FakeAgyAdapter } from '../../src/adapters/cli/fakeAgyAdapter.ts';
import { TelegramBotClient, type TelegramClientTransport } from '../../src/telegram/client.ts';
import type { TelegramMessage, InlineKeyboardMarkup } from '../../src/telegram/types.ts';
import { ZipPackager } from '../../src/archiver/zipPackager.ts';
import { loadConfig } from '../../src/config/env.ts';
import { CanonicalState } from '../../src/domain/states.ts';
import { QueueRepository } from '../../src/db/queueRepo.ts';

class SyntheticPipelineTransport implements TelegramClientTransport {
  public sentMessages: Array<{ chatId: number; text: string; replyMarkup?: InlineKeyboardMarkup }> = [];

  async sendMessage(chatId: number, text: string, replyToMessageId?: number, replyMarkup?: InlineKeyboardMarkup): Promise<TelegramMessage> {
    this.sentMessages.push({ chatId, text, replyMarkup });
    return {
      message_id: 2000 + this.sentMessages.length,
      chat: { id: chatId, type: 'group' },
      date: Math.floor(Date.now() / 1000),
      text,
    };
  }

  async editMessageText(): Promise<boolean> {
    return true;
  }

  async sendPhoto(chatId: number, photo: Buffer, caption: string): Promise<TelegramMessage> {
    this.sentMessages.push({ chatId, text: caption });
    return {
      message_id: 3000 + this.sentMessages.length,
      chat: { id: chatId, type: 'group' },
      date: Math.floor(Date.now() / 1000),
      caption,
    };
  }

  async downloadFile(): Promise<Buffer> {
    return Buffer.from('%PDF-1.4 Synthetic Candidate Resume');
  }
}

test('End-to-End Synthetic Application Pipeline (Ingestion -> Queue -> Worker -> Checkpoint -> Solver /done -> Archive -> DONE)', async () => {
  const db = new DatabaseSync(':memory:');
  runMigrations(db);

  const tmpRoot = path.join(os.tmpdir(), `jobautom-e2e-test-${Date.now()}`);
  const wsRoot = path.join(tmpRoot, 'workspaces');
  const archiveDir = path.join(tmpRoot, 'appliedData');
  fs.mkdirSync(wsRoot, { recursive: true });
  fs.mkdirSync(archiveDir, { recursive: true });

  const transport = new SyntheticPipelineTransport();
  const botClient = new TelegramBotClient('mock_token', transport);

  const config = loadConfig({
    paths: {
      workspaceRoot: wsRoot,
      archiveDir,
    } as any,
    telegram: {
      primaryChatId: -1001,
      solverChatId: -1002,
      adminUserIds: [777],
    } as any,
  });

  const repo = new QueueRepository(db);
  const fakeCli = new FakeAgyAdapter();
  const worker = new WorkerDaemon(db, config, fakeCli, botClient);
  const ingestion = new IngestionService(db, config, botClient);
  const solver = new SolverService(db, config, botClient, worker);
  solver.setWorkerDaemon(worker);
  const packager = new ZipPackager(db, archiveDir);

  // 1. Post a referral job alert in the primary group
  const parentJobMsg: TelegramMessage = {
    message_id: 501,
    chat: { id: -1001, type: 'group' },
    date: Math.floor(Date.now() / 1000),
    text: `
🚨 Referral Alert 🚨
Company - Blinkit (Eternal)
Role - Data Analyst
Batch - 2024/2025/2026
Stipend - 50,000 - 80,000/month
Location - Gurgaon
Apply Link: https://docs.google.com/forms/d/e/1FAIpQLSdY6Nk6y9g1z5JZpO-275Nos0kcpvJ6aigrxk25j9z4YG9BvA/viewform
`,
  };
  await ingestion.handleIncomingMessage(parentJobMsg);

  // 2. Authorized applicant replies /applyit
  const applyReplyMsg: TelegramMessage = {
    message_id: 502,
    chat: { id: -1001, type: 'group' },
    from: { id: 777, is_bot: false, first_name: 'Varun', username: 'varun_candidate' },
    date: Math.floor(Date.now() / 1000),
    text: '/applyit -- Emphasize SQL cohort analysis and retention',
    reply_to_message: parentJobMsg,
  };
  const ingestResult = await ingestion.handleIncomingMessage(applyReplyMsg);
  assert.equal(ingestResult.status, 'ENQUEUED');
  assert.ok(ingestResult.jobUuid);
  const jobUuid = ingestResult.jobUuid!;

  // Verify job is enqueued in database
  const enqueuedJob = repo.getByUuid(jobUuid);
  assert.equal(enqueuedJob?.status, CanonicalState.QUEUED);

  // 3. Worker daemon executes step
  await worker.step();

  // Wait for fake agent to process and reach checkpoint
  await new Promise((r) => setTimeout(r, 150));

  // Verify job is now PAUSED_WAITING_VERIFICATION and queue is locked
  const checkpointJob = repo.getByUuid(jobUuid);
  assert.equal(checkpointJob?.status, CanonicalState.PAUSED_WAITING_VERIFICATION);
  assert.equal(repo.getActiveJob()?.job_uuid, jobUuid);

  // 4. Admin issues /done in Solver Group
  const solverDoneMsg: TelegramMessage = {
    message_id: 901,
    chat: { id: -1002, type: 'group' },
    from: { id: 777, is_bot: false, first_name: 'LeadAdmin', username: 'lead_admin' },
    date: Math.floor(Date.now() / 1000),
    text: `/done #JOB-${jobUuid.slice(0, 8)}`,
  };
  const solverRes = await solver.handleSolverMessage(solverDoneMsg);
  assert.equal(solverRes.success, true);

  // Wait for submit click and completion
  await new Promise((r) => setTimeout(r, 50));

  const completingJob = repo.getByUuid(jobUuid);
  assert.equal(completingJob?.status, CanonicalState.COMPLETING);

  // 5. Finalize archival
  const paths = (worker as any).workspaceManager.getWorkspacePaths(jobUuid);
  const canonicalPayload = JSON.parse(completingJob!.canonical_payload_json);
  const archiveResult = await packager.packageAndVerifyArchive(completingJob!, paths, canonicalPayload);
  assert.equal(archiveResult.success, true);

  // 6. Final state MUST be DONE, and queue must be unlocked!
  const finalJob = repo.getByUuid(jobUuid);
  assert.equal(finalJob?.status, CanonicalState.DONE);
  assert.ok(finalJob?.archive_path);
  assert.ok(fs.existsSync(finalJob!.archive_path!));
  assert.equal(repo.getActiveJob(), null, 'Queue lock must be released once terminal state DONE is reached');

  // Cleanup
  await worker.stop();
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});
