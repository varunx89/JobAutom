import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { runMigrations } from '../../src/db/migrations.ts';
import { QueueRepository } from '../../src/db/queueRepo.ts';
import { ZipPackager, buildZipBuffer } from '../../src/archiver/zipPackager.ts';
import { rebuildCatalog } from '../../src/archiver/catalogRebuild.ts';
import { WorkspaceManager } from '../../src/worker/workspaceManager.ts';
import { inspectZipBuffer } from '../../src/telegram/attachmentVault.ts';
import type { CanonicalJobPosting } from '../../src/config/schemas.ts';

test('Archiver: ZIP Creation, Atomic Publish, and Manifest Verification', async () => {
  const db = new DatabaseSync(':memory:');
  runMigrations(db);

  const tmpRoot = path.join(os.tmpdir(), `jobautom-archive-test-${Date.now()}`);
  const archiveDir = path.join(tmpRoot, 'appliedData');
  const wsRoot = path.join(tmpRoot, 'workspaces');
  fs.mkdirSync(archiveDir, { recursive: true });
  fs.mkdirSync(wsRoot, { recursive: true });

  const repo = new QueueRepository(db);
  const packager = new ZipPackager(db, archiveDir);
  const wsManager = new WorkspaceManager(wsRoot);

  const canonicalPayload: CanonicalJobPosting = {
    job_uuid: 'uuid-arch-1',
    company_name: 'Blinkit',
    role_title: 'Data Analyst',
    channel_type: 'GOOGLE_FORM',
    application_target: { web_url: 'https://docs.google.com/forms' },
    provenance: { telegram_chat_id: -1001, telegram_message_id: 101, captured_at: new Date().toISOString() },
  };

  // Enqueue and advance job to COMPLETING
  repo.enqueue({
    jobUuid: 'uuid-arch-1',
    telegramChatId: -1001,
    telegramMessageId: 101,
    telegramUserId: 501,
    dedupHash: 'hash-arch-1',
    companyName: 'Blinkit',
    roleTitle: 'Data Analyst',
    channelType: 'GOOGLE_FORM',
    canonicalPayloadJson: JSON.stringify(canonicalPayload),
  });
  repo.dequeueNext('worker-1', 300);
  repo.transition('uuid-arch-1', 'RUNNING' as any, 'WORKER');
  repo.transition('uuid-arch-1', 'PAUSED_WAITING_VERIFICATION' as any, 'WORKER');
  // 2-phase submission: PAUSED_WAITING_VERIFICATION → SUBMITTING → COMPLETING
  repo.transition('uuid-arch-1', 'SUBMITTING' as any, 'ADMIN', 999, {
    checkpointId: 'ckpt-arch-1',
    approvalNonce: 'nonce-arch-1',
  });
  const completingJob = repo.transition('uuid-arch-1', 'COMPLETING' as any, 'WORKER', null, {
    submissionConfirmed: true,
  });

  // Provision workspace and generate mock artifacts
  const paths = wsManager.getWorkspacePaths('uuid-arch-1');
  for (const dir of [paths.inputDir, paths.workingDir, paths.artifactsDir, paths.logsDir]) {
    fs.mkdirSync(dir, { recursive: true });
  }

  fs.writeFileSync(paths.jdMarkdownPath, '# Blinkit Job Description\nData Analyst Role');
  fs.writeFileSync(paths.resumePdfPath, Buffer.from('%PDF-1.4 Tailored Resume'));
  fs.writeFileSync(paths.verificationScreenshotPath, Buffer.from('FAKE_SCREENSHOT'));
  fs.writeFileSync(paths.submissionReceiptPath, Buffer.from('FAKE_RECEIPT'));
  fs.writeFileSync(paths.stdoutLogPath, 'Session execution logs with token: secret123456789012345');

  // Package archive
  const archiveResult = await packager.packageAndVerifyArchive(completingJob, paths, canonicalPayload);
  assert.equal(archiveResult.success, true);
  assert.ok(fs.existsSync(archiveResult.archivePath));
  assert.ok(archiveResult.archiveFilename.endsWith('.zip'));

  // Verify that SQLite was updated to DONE
  const doneJob = repo.getByUuid('uuid-arch-1');
  assert.equal(doneJob?.status, 'DONE');
  assert.equal(doneJob?.archive_sha256, archiveResult.archiveSha256);

  // Read and inspect generated ZIP
  const zipBuf = fs.readFileSync(archiveResult.archivePath);
  const inspection = inspectZipBuffer(zipBuf);
  const rootPrefix = archiveResult.archiveFilename.replace(/\.zip$/, '');
  assert.equal(inspection.safe, true);
  assert.ok(inspection.fileList.includes(`${rootPrefix}/manifest.json`));
  assert.ok(inspection.fileList.includes(`${rootPrefix}/JD.md`));
  assert.ok(inspection.fileList.includes(`${rootPrefix}/resume.pdf`));
  assert.ok(inspection.fileList.includes(`${rootPrefix}/logs/session_output.log`));

  // Test catalog rebuild
  const catalogRes = rebuildCatalog(db, archiveDir);
  assert.equal(catalogRes.rebuiltCount, 1);
  assert.equal(catalogRes.entries[0].verified, true);
  assert.equal(catalogRes.entries[0].company_name, 'Blinkit');

  fs.rmSync(tmpRoot, { recursive: true, force: true });
});
