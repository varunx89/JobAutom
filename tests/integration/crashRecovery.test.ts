import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { runMigrations } from '../../src/db/migrations.ts';
import { QueueRepository } from '../../src/db/queueRepo.ts';
import { CanonicalState } from '../../src/domain/states.ts';

function createInMemoryDb(): DatabaseSync {
  const db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys = ON;');
  runMigrations(db);
  return db;
}

test('Crash Recovery: Stale Lease Reclamation and Exponential Backoff', () => {
  const db = createInMemoryDb();
  const repo = new QueueRepository(db);

  repo.enqueue({
    jobUuid: 'uuid-crash-1',
    telegramChatId: -1001,
    telegramMessageId: 101,
    telegramUserId: 501,
    dedupHash: 'hash-crash-1',
    companyName: 'Test Corp',
    roleTitle: 'Software Engineer',
    channelType: 'GOOGLE_FORM',
    canonicalPayloadJson: '{}',
  });

  // Dequeue with a very short lease in the past
  const leased = repo.dequeueNext('worker-crashed', 1);
  assert.ok(leased);

  // Manually expire the lease in the past
  db.exec(`
    UPDATE queue_jobs
    SET lease_expires_at = datetime('now', '-5 minutes'),
        status = 'RUNNING'
    WHERE job_uuid = 'uuid-crash-1'
  `);

  // Run lease reclamation
  const reclaimed = repo.reclaimStaleLeases();
  assert.equal(reclaimed.length, 1);
  assert.equal(reclaimed[0].job_uuid, 'uuid-crash-1');
  assert.equal(reclaimed[0].status, CanonicalState.QUEUED);
  assert.equal(reclaimed[0].retry_count, 1);

  // Expire it again (attempt 2)
  db.exec(`
    UPDATE queue_jobs
    SET lease_expires_at = datetime('now', '-5 minutes'),
        status = 'RUNNING'
    WHERE job_uuid = 'uuid-crash-1'
  `);

  const reclaimed2 = repo.reclaimStaleLeases();
  assert.equal(reclaimed2.length, 1);
  assert.equal(reclaimed2[0].retry_count, 2);

  // Expire it third time: max retries exceeded, must ABORT!
  db.exec(`
    UPDATE queue_jobs
    SET lease_expires_at = datetime('now', '-5 minutes'),
        status = 'RUNNING'
    WHERE job_uuid = 'uuid-crash-1'
  `);

  const reclaimed3 = repo.reclaimStaleLeases();
  assert.equal(reclaimed3.length, 1);
  assert.equal(reclaimed3[0].status, CanonicalState.ABORTED, 'Max retries exhausted must transition to ABORTED');
});

test('Crash Recovery: Uncertain Submission Protocol (SUBMISSION_UNCERTAIN)', () => {
  const db = createInMemoryDb();
  const repo = new QueueRepository(db);

  repo.enqueue({
    jobUuid: 'uuid-uncertain',
    telegramChatId: -1001,
    telegramMessageId: 102,
    telegramUserId: 502,
    dedupHash: 'hash-uncertain',
    companyName: 'Blinkit',
    roleTitle: 'Data Analyst',
    channelType: 'GOOGLE_FORM',
    canonicalPayloadJson: '{}',
  });

  repo.dequeueNext('worker-1', 300);
  repo.transition('uuid-uncertain', CanonicalState.RUNNING, 'WORKER');
  repo.transition('uuid-uncertain', CanonicalState.PAUSED_WAITING_VERIFICATION, 'WORKER');

  // Admin authorizes /done, worker attempts submission but network drops or browser crashes:
  repo.transition('uuid-uncertain', CanonicalState.SUBMISSION_UNCERTAIN, 'SYSTEM', null, {
    notes: 'CDP socket disconnect during form submit click',
  });

  // Verify queue is locked while SUBMISSION_UNCERTAIN
  assert.equal(repo.dequeueNext('worker-1', 300), null, 'Queue MUST remain locked during SUBMISSION_UNCERTAIN');

  // Admin checks portal manually and confirms submission was recorded: issues /done
  repo.transition('uuid-uncertain', CanonicalState.COMPLETING, 'ADMIN', 999, {
    command: '/done',
    notes: 'Admin verified submission succeeded manually on portal',
    submissionConfirmed: true,
  });

  // Archive completes -> DONE
  repo.transition('uuid-uncertain', CanonicalState.DONE, 'WORKER', null, {
    archivePath: '/appliedData/blinkit.zip',
    archiveSha256: 'sha256-verified',
  });

  assert.equal(repo.getByUuid('uuid-uncertain')?.status, CanonicalState.DONE);
});

test('Emergency Controls: Force Unlock', () => {
  const db = createInMemoryDb();
  const repo = new QueueRepository(db);

  repo.enqueue({
    jobUuid: 'uuid-stuck',
    telegramChatId: -1001,
    telegramMessageId: 103,
    telegramUserId: 503,
    dedupHash: 'hash-stuck',
    companyName: 'Stuck Corp',
    roleTitle: 'Developer',
    channelType: 'GOOGLE_FORM',
    canonicalPayloadJson: '{}',
  });

  repo.dequeueNext('worker-1', 300);
  assert.equal(repo.getActiveJob()?.job_uuid, 'uuid-stuck');

  // Emergency force unlock by admin
  const unlocked = repo.forceUnlock('uuid-stuck', 999, 'Session hung on CAPTCHA');
  assert.equal(unlocked.status, CanonicalState.ABORTED);
  assert.equal(repo.getActiveJob(), null, 'Queue lock released after force unlock');
});
