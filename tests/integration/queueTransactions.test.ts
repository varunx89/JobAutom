import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { runMigrations } from '../../src/db/migrations.ts';
import { QueueRepository } from '../../src/db/queueRepo.ts';
import { CanonicalState } from '../../src/domain/states.ts';
import { computeDedupHash } from '../../src/domain/payload.ts';

function createInMemoryDb(): DatabaseSync {
  const db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys = ON;');
  runMigrations(db);
  return db;
}

test('Queue Engine: Strict FIFO Ordering and Concurrency = 1 Invariant', () => {
  const db = createInMemoryDb();
  const repo = new QueueRepository(db);

  // Enqueue 3 items
  const res1 = repo.enqueue({
    jobUuid: 'uuid-1',
    telegramChatId: -1001,
    telegramMessageId: 101,
    telegramUserId: 501,
    dedupHash: 'hash-1',
    companyName: 'Company A',
    roleTitle: 'Engineer',
    channelType: 'GOOGLE_FORM',
    canonicalPayloadJson: '{}',
  });
  assert.equal(res1.success, true);
  assert.equal(res1.queuePosition, 1);

  const res2 = repo.enqueue({
    jobUuid: 'uuid-2',
    telegramChatId: -1001,
    telegramMessageId: 102,
    telegramUserId: 502,
    dedupHash: 'hash-2',
    companyName: 'Company B',
    roleTitle: 'Analyst',
    channelType: 'GOOGLE_FORM',
    canonicalPayloadJson: '{}',
  });
  assert.equal(res2.success, true);
  assert.equal(res2.queuePosition, 2);

  const res3 = repo.enqueue({
    jobUuid: 'uuid-3',
    telegramChatId: -1001,
    telegramMessageId: 103,
    telegramUserId: 503,
    dedupHash: 'hash-3',
    companyName: 'Company C',
    roleTitle: 'Product Manager',
    channelType: 'DIRECT_EMAIL',
    canonicalPayloadJson: '{}',
  });
  assert.equal(res3.success, true);
  assert.equal(res3.queuePosition, 3);

  // Worker 1 attempts to dequeue: must get item 1 (FIFO order)
  const leased1 = repo.dequeueNext('worker-primary', 300);
  assert.ok(leased1);
  assert.equal(leased1.job_uuid, 'uuid-1');
  assert.equal(leased1.status, CanonicalState.PREPARING);

  // CRITICAL INVARIANT: While item 1 is PREPARING, no other job can be dequeued!
  const blockedLease = repo.dequeueNext('worker-primary', 300);
  assert.equal(blockedLease, null, 'Dequeue must return null while another job is active (Concurrency = 1)');

  // Advance item 1 to RUNNING
  repo.transition('uuid-1', CanonicalState.RUNNING, 'WORKER');
  assert.equal(repo.dequeueNext('worker-primary', 300), null, 'Queue locked while RUNNING');

  // Advance item 1 to PAUSED_WAITING_VERIFICATION (human gate)
  repo.transition('uuid-1', CanonicalState.PAUSED_WAITING_VERIFICATION, 'WORKER');
  assert.equal(repo.dequeueNext('worker-primary', 300), null, 'Queue locked while PAUSED_WAITING_VERIFICATION');

  // Admin approves (/done): transition to COMPLETING
  repo.transition('uuid-1', CanonicalState.COMPLETING, 'WORKER', 999, {
    submissionConfirmed: true,
  });
  assert.equal(repo.dequeueNext('worker-primary', 300), null, 'Queue locked while COMPLETING');

  // Archiving completes: transition to terminal state DONE
  repo.transition('uuid-1', CanonicalState.DONE, 'WORKER', null, {
    archivePath: '/appliedData/job-1.zip',
    archiveSha256: 'sha256-hash-1',
  });

  // Now that item 1 is DONE, item 2 must be dequeued next in FIFO order!
  const leased2 = repo.dequeueNext('worker-primary', 300);
  assert.ok(leased2);
  assert.equal(leased2.job_uuid, 'uuid-2');
  assert.equal(leased2.status, CanonicalState.PREPARING);

  // If item 2 is REJECTED by human admin, item 3 advances
  repo.transition('uuid-2', CanonicalState.RUNNING, 'WORKER');
  repo.transition('uuid-2', CanonicalState.PAUSED_WAITING_VERIFICATION, 'WORKER');
  repo.transition('uuid-2', CanonicalState.REJECTED, 'ADMIN', 999, {
    notes: 'Rejected due to salary mismatch',
  });

  const leased3 = repo.dequeueNext('worker-primary', 300);
  assert.ok(leased3);
  assert.equal(leased3.job_uuid, 'uuid-3');
});

test('Queue Engine: Deduplication Collision Defense', () => {
  const db = createInMemoryDb();
  const repo = new QueueRepository(db);

  const hash = computeDedupHash(501, 'https://docs.google.com/forms/d/e/123/viewform', 'Acme', 'Dev');

  const first = repo.enqueue({
    jobUuid: 'uuid-first',
    telegramChatId: -1001,
    telegramMessageId: 101,
    telegramUserId: 501,
    dedupHash: hash,
    companyName: 'Acme',
    roleTitle: 'Dev',
    channelType: 'GOOGLE_FORM',
    canonicalPayloadJson: '{}',
  });
  assert.equal(first.success, true);

  // Second submission with identical applicant, url, company, role
  const second = repo.enqueue({
    jobUuid: 'uuid-second',
    telegramChatId: -1001,
    telegramMessageId: 102,
    telegramUserId: 501,
    dedupHash: hash,
    companyName: 'Acme',
    roleTitle: 'Dev',
    channelType: 'GOOGLE_FORM',
    canonicalPayloadJson: '{}',
  });

  assert.equal(second.success, false);
  assert.ok(second.duplicateOf);
  assert.equal(second.duplicateOf.job_uuid, 'uuid-first');
});

test('Queue Engine: Pause and Resume Controls', () => {
  const db = createInMemoryDb();
  const repo = new QueueRepository(db);

  repo.enqueue({
    jobUuid: 'uuid-p1',
    telegramChatId: -1001,
    telegramMessageId: 101,
    telegramUserId: 501,
    dedupHash: 'hash-p1',
    companyName: 'Acme',
    roleTitle: 'Dev',
    channelType: 'GOOGLE_FORM',
    canonicalPayloadJson: '{}',
  });

  assert.equal(repo.isQueuePaused(), false);
  repo.setQueuePaused(true);
  assert.equal(repo.isQueuePaused(), true);

  // While paused, dequeue must return null
  assert.equal(repo.dequeueNext('worker-1'), null);

  repo.setQueuePaused(false);
  assert.equal(repo.isQueuePaused(), false);
  const leased = repo.dequeueNext('worker-1');
  assert.ok(leased);
  assert.equal(leased.job_uuid, 'uuid-p1');
});
