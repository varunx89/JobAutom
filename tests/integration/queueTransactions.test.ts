import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { getDatabaseConnection, closeDatabaseConnection, getTrackedConnectionCounts } from '../../src/db/connection.ts';
import { runMigrations } from '../../src/db/migrations.ts';
import { QueueRepository, ConflictError, StaleLeaseError } from '../../src/db/queueRepo.ts';
import { getAuditEventsForJob } from '../../src/db/auditRepo.ts';
import { cacheMessage, getCachedMessage, pruneAgedMessages } from '../../src/db/messageCacheRepo.ts';
import { DisambiguationRepo } from '../../src/db/disambiguationRepo.ts';
import { SubmissionLedgerRepo } from '../../src/db/submissionLedgerRepo.ts';
import { CanonicalState } from '../../src/domain/states.ts';
import { computeDedupHash } from '../../src/domain/payload.ts';

function createInMemoryDb(): DatabaseSync {
  const db = getDatabaseConnection(':memory:');
  runMigrations(db);
  return db;
}

test('DB Connection: Isolated :memory: Instances, Path-Keyed File Connections, Pragma Order & Selective Close', () => {
  const mem1 = getDatabaseConnection(':memory:');
  const mem2 = getDatabaseConnection(':memory:');
  assert.notEqual(mem1, mem2, ':memory: must return distinct isolated DB connections');

  runMigrations(mem1);
  const tablesInMem2 = mem2
    .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='queue_jobs'")
    .all();
  assert.equal(tablesInMem2.length, 0, 'Isolated :memory: connections must not share state');

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jobautom-conn-'));
  try {
    const dbPathA = path.join(tmpDir, 'nested', 'a.db');
    const dbPathB = path.join(tmpDir, 'b.db');

    const dbA1 = getDatabaseConnection(dbPathA);
    const dbA2 = getDatabaseConnection(dbPathA);
    const dbB = getDatabaseConnection(dbPathB);

    assert.equal(dbA1, dbA2, 'Same resolved file path must reuse open connection');
    assert.notEqual(dbA1, dbB, 'Different file paths must NOT return the same singleton connection');

    // Verify parent directory mode 0700 (masked by umask check)
    const dirMode = fs.statSync(path.dirname(dbPathA)).mode & 0o777;
    assert.equal(dirMode & 0o077, 0, 'Parent directory must restrict group/other access');

    // Verify pragmas
    const busyTimeout = dbA1.prepare('PRAGMA busy_timeout;').get() as { timeout: number };
    const journalMode = dbA1.prepare('PRAGMA journal_mode;').get() as { journal_mode: string };
    const foreignKeys = dbA1.prepare('PRAGMA foreign_keys;').get() as { foreign_keys: number };
    assert.equal(busyTimeout.timeout, 5000);
    assert.equal(journalMode.journal_mode.toLowerCase(), 'wal');
    assert.equal(foreignKeys.foreign_keys, 1);

    // Selective close closes only dbPathA
    closeDatabaseConnection(dbPathA);
    assert.equal(dbA1.isOpen, false);
    assert.equal(dbB.isOpen, true);

    closeDatabaseConnection();
    assert.equal(dbB.isOpen, false);
  } finally {
    closeDatabaseConnection();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Queue Engine: Strict FIFO Ordering (created_at_ms, queue_id Tie-Break) & Concurrency = 1 Across All 7 Locking States', () => {
  const db = createInMemoryDb();
  const repo = new QueueRepository(db);
  const sameMs = 1700000000000;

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
    createdAtMs: sameMs,
  });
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
    createdAtMs: sameMs,
  });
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
    createdAtMs: sameMs,
  });

  assert.equal(res1.ok, true);
  assert.equal(res1.success, true);
  assert.equal(res1.queuePosition, 1);
  assert.equal(res2.queuePosition, 2);
  assert.equal(res3.queuePosition, 3);

  // Dequeue job 1 -> PREPARING
  const leased1 = repo.dequeueNext('worker-primary', 300, 12345);
  assert.ok(leased1);
  assert.equal(leased1.job_uuid, 'uuid-1');
  assert.equal(leased1.status, CanonicalState.PREPARING);
  assert.equal(leased1.lease_epoch, 1);
  assert.equal(leased1.worker_pid, 12345);
  assert.ok(leased1.started_at);
  assert.equal(repo.dequeueNext('worker-primary', 300), null, 'Locked in PREPARING');

  // Verify DB-level partial unique index idx_queue_single_active blocks forced second active row
  assert.throws(() => {
    db.exec(`UPDATE queue_jobs SET status = 'RUNNING' WHERE job_uuid = 'uuid-2'`);
  }, /UNIQUE constraint failed/);

  // Advance job 1 -> RUNNING -> PAUSED_WAITING_VERIFICATION -> SUBMITTING -> COMPLETING -> DONE
  repo.transition({
    jobUuid: 'uuid-1',
    fromStatus: CanonicalState.PREPARING,
    toStatus: CanonicalState.RUNNING,
    actor: 'WORKER',
    expectedLeaseEpoch: 1,
    expectedWorkerId: 'worker-primary',
  });
  assert.equal(repo.dequeueNext('worker-primary', 300), null, 'Locked in RUNNING');

  repo.setCheckpoint({
    jobUuid: 'uuid-1',
    checkpointId: 'cp-1',
    approvalNonceHash: 'nonce-hash-1',
    approvalExpiresAt: new Date(Date.now() + 60_000).toISOString(),
    solverChatId: -1002,
    solverMessageId: 555,
    expectedLeaseEpoch: 1,
    expectedWorkerId: 'worker-primary',
  });
  assert.equal(repo.dequeueNext('worker-primary', 300), null, 'Locked in PAUSED_WAITING_VERIFICATION');

  const submitting = repo.authorizeAndStartSubmission({
    jobUuid: 'uuid-1',
    checkpointId: 'cp-1',
    approvalNonceHash: 'nonce-hash-1',
    approvedBy: 999,
    adminUsername: 'lead_admin',
    submissionBoundaryMode: 'enforced_token',
  });
  assert.equal(submitting.status, CanonicalState.SUBMITTING);
  assert.equal(submitting.approval_nonce_hash, null, 'One-time nonce must be consumed');
  assert.ok(submitting.submission_intent_at);
  assert.equal(repo.dequeueNext('worker-primary', 300), null, 'Locked in SUBMITTING');

  // Heartbeat works during SUBMITTING when epoch matches
  assert.equal(repo.heartbeat('uuid-1', 'worker-primary', 300, 1), true);
  assert.equal(repo.heartbeat('uuid-1', 'worker-primary', 300, 99), false, 'Wrong epoch rejected');

  const completing = repo.confirmSubmissionResult({
    jobUuid: 'uuid-1',
    confirmedBy: 999,
    expectedLeaseEpoch: 1,
    expectedWorkerId: 'worker-primary',
  });
  assert.equal(completing.status, CanonicalState.COMPLETING);
  assert.ok(completing.submission_confirmed_at);
  assert.equal(repo.dequeueNext('worker-primary', 300), null, 'Locked in COMPLETING');

  repo.transition('uuid-1', CanonicalState.DONE, 'WORKER', null, {
    archivePath: '/appliedData/job-1.zip',
    archiveSha256: 'sha256-hash-1',
  });

  // Ledger must have entry recorded atomically on confirmSubmissionResult
  const ledger = new SubmissionLedgerRepo(db);
  const ledgerRow = ledger.getByJobUuid('uuid-1');
  assert.ok(ledgerRow);
  assert.equal(ledgerRow.dedup_hash, 'hash-1');

  // Now job 2 dequeues next in FIFO order
  const leased2 = repo.dequeueNext('worker-primary', 300);
  assert.ok(leased2);
  assert.equal(leased2.job_uuid, 'uuid-2');

  repo.transition('uuid-2', CanonicalState.RUNNING, 'WORKER');
  repo.transition('uuid-2', CanonicalState.PAUSED_WAITING_VERIFICATION, 'WORKER');
  repo.transition('uuid-2', CanonicalState.REJECTED, 'ADMIN', 999, {
    notes: 'Rejected due to salary mismatch',
  });

  const leased3 = repo.dequeueNext('worker-primary', 300);
  assert.ok(leased3);
  assert.equal(leased3.job_uuid, 'uuid-3');
});

test('Queue Engine: Partial Unique Deduplication, Reapply After Terminal ABORTED/REJECTED, and --force Audit', () => {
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
  assert.equal(first.ok, true);
  assert.equal(first.success, true);

  // Duplicate while QUEUED -> clean collision object (never throws)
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
  assert.equal(second.ok, false);
  assert.equal(second.success, false);
  assert.equal(second.duplicateOf?.job_uuid, 'uuid-first');

  // --force overrides active duplicate and logs force_reapply_event
  const forced = repo.enqueue({
    jobUuid: 'uuid-forced',
    telegramChatId: -1001,
    telegramMessageId: 103,
    telegramUserId: 501,
    dedupHash: hash,
    forceReapply: true,
    companyName: 'Acme',
    roleTitle: 'Dev',
    channelType: 'GOOGLE_FORM',
    canonicalPayloadJson: '{}',
  });
  assert.equal(forced.ok, true);
  assert.equal(forced.job?.force_reapply, true);
  const forcedEvents = getAuditEventsForJob(db, 'uuid-forced');
  assert.ok(forcedEvents.some((e) => (e.event_data_json || '').includes('force_reapply_event')));

  // Cancel first job -> ABORTED; partial unique index now allows non-forced re-enqueue!
  assert.equal(repo.cancelQueued('uuid-first', 'User cancelled'), true);
  const reapplied = repo.enqueue({
    jobUuid: 'uuid-reapply',
    telegramChatId: -1001,
    telegramMessageId: 104,
    telegramUserId: 501,
    dedupHash: hash,
    companyName: 'Acme',
    roleTitle: 'Dev',
    channelType: 'GOOGLE_FORM',
    canonicalPayloadJson: '{}',
  });
  assert.equal(reapplied.ok, true);
  assert.equal(reapplied.job?.job_uuid, 'uuid-reapply');
});

test('Queue Engine: CAS ConflictError, StaleLeaseError Fencing, and Atomic Audit Rollback', () => {
  const db = createInMemoryDb();
  const repo = new QueueRepository(db);

  repo.enqueue({
    jobUuid: 'uuid-cas',
    telegramChatId: -1001,
    telegramMessageId: 101,
    telegramUserId: 501,
    dedupHash: 'hash-cas',
    companyName: 'CasCorp',
    roleTitle: 'SDE',
    channelType: 'GOOGLE_FORM',
    canonicalPayloadJson: '{}',
  });
  const leased = repo.dequeueNext('worker-a', 300)!;
  assert.equal(leased.lease_epoch, 1);

  // Wrong worker ID -> StaleLeaseError
  assert.throws(
    () =>
      repo.transition({
        jobUuid: 'uuid-cas',
        fromStatus: CanonicalState.PREPARING,
        toStatus: CanonicalState.RUNNING,
        actor: 'WORKER',
        expectedWorkerId: 'worker-b',
        expectedLeaseEpoch: 1,
      }),
    StaleLeaseError
  );

  // Wrong lease epoch -> StaleLeaseError
  assert.throws(
    () =>
      repo.transition({
        jobUuid: 'uuid-cas',
        fromStatus: CanonicalState.PREPARING,
        toStatus: CanonicalState.RUNNING,
        actor: 'WORKER',
        expectedWorkerId: 'worker-a',
        expectedLeaseEpoch: 99,
      }),
    StaleLeaseError
  );

  // Wrong expected fromStatus -> ConflictError
  assert.throws(
    () =>
      repo.transition({
        jobUuid: 'uuid-cas',
        fromStatus: CanonicalState.RUNNING,
        toStatus: CanonicalState.PAUSED_WAITING_VERIFICATION,
        actor: 'WORKER',
      }),
    ConflictError
  );

  // Atomic rollback check: if audit insert fails via trigger, queue_jobs status must remain PREPARING
  db.exec(`
    CREATE TRIGGER fail_audit_insert BEFORE INSERT ON audit_events
    WHEN NEW.to_state = 'RUNNING'
    BEGIN
      SELECT RAISE(ABORT, 'simulated audit failure');
    END;
  `);

  assert.throws(() => {
    repo.transition({
      jobUuid: 'uuid-cas',
      fromStatus: CanonicalState.PREPARING,
      toStatus: CanonicalState.RUNNING,
      actor: 'WORKER',
      expectedWorkerId: 'worker-a',
      expectedLeaseEpoch: 1,
    });
  }, /simulated audit failure/);

  assert.equal(repo.getByUuid('uuid-cas')?.status, CanonicalState.PREPARING, 'Rollback must preserve PREPARING');
});

test('HITL Approval Safety: Nonce Replay Prevention, Expiry, Mismatch, and Uncertain Resolution Paths', () => {
  const db = createInMemoryDb();
  const repo = new QueueRepository(db);

  repo.enqueue({
    jobUuid: 'uuid-hitl',
    telegramChatId: -1001,
    telegramMessageId: 101,
    telegramUserId: 501,
    dedupHash: 'hash-hitl',
    companyName: 'SafetyCorp',
    roleTitle: 'Engineer',
    channelType: 'GOOGLE_FORM',
    canonicalPayloadJson: '{}',
  });
  repo.dequeueNext('worker-1', 300);
  repo.transition('uuid-hitl', CanonicalState.RUNNING, 'WORKER');
  repo.setCheckpoint({
    jobUuid: 'uuid-hitl',
    checkpointId: 'cp-valid',
    approvalNonceHash: 'secret-nonce-hash',
    approvalExpiresAt: new Date(Date.now() + 300_000).toISOString(),
  });

  // Wrong checkpoint ID rejected
  assert.throws(
    () =>
      repo.authorizeAndStartSubmission({
        jobUuid: 'uuid-hitl',
        checkpointId: 'cp-wrong',
        approvalNonceHash: 'secret-nonce-hash',
        approvedBy: 777,
      }),
    ConflictError
  );

  // Wrong nonce rejected
  assert.throws(
    () =>
      repo.authorizeAndStartSubmission({
        jobUuid: 'uuid-hitl',
        checkpointId: 'cp-valid',
        approvalNonceHash: 'wrong-nonce-hash!',
        approvedBy: 777,
      }),
    ConflictError
  );

  // Expired checkpoint rejected
  assert.throws(
    () =>
      repo.authorizeAndStartSubmission({
        jobUuid: 'uuid-hitl',
        checkpointId: 'cp-valid',
        approvalNonceHash: 'secret-nonce-hash',
        approvedBy: 777,
        nowIso: new Date(Date.now() + 900_000).toISOString(),
      }),
    ConflictError
  );

  // Valid approval succeeds and consumes nonce
  const submitting = repo.authorizeAndStartSubmission({
    jobUuid: 'uuid-hitl',
    checkpointId: 'cp-valid',
    approvalNonceHash: 'secret-nonce-hash',
    approvedBy: 777,
  });
  assert.equal(submitting.status, CanonicalState.SUBMITTING);
  assert.equal(submitting.approval_nonce_hash, null);

  // Replay attempt fails with ConflictError
  assert.throws(
    () =>
      repo.authorizeAndStartSubmission({
        jobUuid: 'uuid-hitl',
        checkpointId: 'cp-valid',
        approvalNonceHash: 'secret-nonce-hash',
        approvedBy: 777,
      }),
    ConflictError
  );

  // Mark uncertain -> resolve as confirmed_not_submitted -> ABORTED
  const uncertain = repo.markSubmissionUncertain({
    jobUuid: 'uuid-hitl',
    reason: 'Network timeout during submit POST',
  });
  assert.equal(uncertain.status, CanonicalState.SUBMISSION_UNCERTAIN);

  const aborted = repo.resolveUncertainOutcome({
    jobUuid: 'uuid-hitl',
    outcome: 'confirmed_not_submitted',
    adminId: 777,
    notes: 'Portal shows draft only',
  });
  assert.equal(aborted.status, CanonicalState.ABORTED);
  assert.equal(new SubmissionLedgerRepo(db).getByJobUuid('uuid-hitl'), null);
});

test('Repositories: DisambiguationRepo, SubmissionLedgerRepo, MessageCacheRepo, Escalation & Lookup Helpers', () => {
  const db = createInMemoryDb();
  const repo = new QueueRepository(db);
  const disambig = new DisambiguationRepo(db);
  const ledger = new SubmissionLedgerRepo(db);

  // DisambiguationRepo 10m TTL + atomic CAS resolution
  const baseMs = 1700000000000;
  const session = disambig.createSession({
    chatId: -1001,
    userId: 501,
    messageId: 201,
    parentMessageId: 200,
    rawPostText: '1) A\n2) B',
    candidatesJson: JSON.stringify([
      { index: 1, company: 'A', role: 'R1' },
      { index: 2, company: 'B', role: 'R2' },
    ]),
    nowMs: baseMs,
  });
  assert.equal(session.expires_at_ms - session.created_at_ms, 600_000);
  assert.equal(disambig.findActiveForUser(-1001, 501, baseMs + 1000)?.token, session.token);

  assert.equal(disambig.resolveSession(session.token, 99, null, baseMs + 1000).status, 'INVALID_INDEX');
  const resolved = disambig.resolveSession(session.token, 2, 'job-uuid-2', baseMs + 2000);
  assert.equal(resolved.ok, true);
  assert.equal(resolved.status, 'RESOLVED');
  assert.equal(resolved.session?.selected_index, 2);
  assert.equal(disambig.resolveSession(session.token, 2, 'job-uuid-2', baseMs + 3000).status, 'ALREADY_RESOLVED');

  // Expired session transitions cleanly
  const expSession = disambig.createSession({
    chatId: -1001,
    userId: 502,
    messageId: 202,
    parentMessageId: 200,
    rawPostText: '1) A\n2) B',
    candidatesJson: JSON.stringify([{ index: 1 }, { index: 2 }]),
    nowMs: baseMs,
  });
  const expRes = disambig.resolveSession(expSession.token, 1, null, baseMs + 600_001);
  assert.equal(expRes.ok, false);
  assert.equal(expRes.status, 'EXPIRED');
  assert.equal(disambig.pruneExpiredSessions(1000, baseMs + 700_000), 2);

  // SubmissionLedgerRepo append-only & duplicate lookups
  const rec1 = ledger.recordSubmission({
    jobUuid: 'hist-uuid-1',
    dedupHash: 'hist-hash-1',
    canonicalUrl: 'https://example.com/jobs/1',
    companyName: 'LedgerCorp',
    roleTitle: 'Backend Engineer',
    candidateFingerprint: 'fp-user-1',
    confirmedBy: 777,
  });
  assert.equal(rec1.inserted, true);
  const recDup = ledger.recordSubmission({
    jobUuid: 'hist-uuid-1',
    dedupHash: 'hist-hash-1',
    companyName: 'LedgerCorp',
    roleTitle: 'Backend Engineer',
  });
  assert.equal(recDup.inserted, false);
  assert.ok(ledger.findDuplicate({ dedupHash: 'hist-hash-1' }));
  assert.ok(ledger.findDuplicate({ canonicalUrl: 'https://example.com/jobs/1', candidateFingerprint: 'fp-user-1' }));
  assert.ok(ledger.findDuplicate({ companyName: ' ledgercorp ', roleTitle: 'BACKEND ENGINEER', candidateFingerprint: 'fp-user-1' }));

  // MessageCacheRepo edit preservation & pruning validation
  cacheMessage(db, -1001, 300, 501, 'alice', 'Original Job Post');
  cacheMessage(db, -1001, 300, 501, 'alice', 'Edited Job Post', null, null, { isEdit: true });
  const cached = getCachedMessage(db, -1001, 300);
  assert.equal(cached?.message_text, 'Edited Job Post');
  assert.equal(cached?.original_message_text, 'Original Job Post');
  assert.ok(cached?.edited_at);

  assert.throws(() => pruneAgedMessages(db, -1), RangeError);
  db.exec(`UPDATE message_history_cache SET captured_at = datetime('now', '-10 days') WHERE message_id = 300`);
  assert.equal(pruneAgedMessages(db, 7), 1);

  // cancelJob & escalation helpers
  repo.enqueue({
    jobUuid: 'abcdef12-0000-0000-0000-000000000000',
    telegramChatId: -1001,
    telegramMessageId: 401,
    telegramUserId: 501,
    dedupHash: 'hash-esc',
    companyName: 'EscCorp',
    roleTitle: 'SRE',
    channelType: 'GOOGLE_FORM',
    canonicalPayloadJson: '{}',
  });
  assert.equal(repo.getByShortUuid('#JOB-abcdef12')?.company_name, 'EscCorp');
  repo.dequeueNext('worker-1', 300, 9876);
  repo.transition('abcdef12-0000-0000-0000-000000000000', CanonicalState.RUNNING, 'WORKER');
  repo.setCheckpoint({ jobUuid: 'abcdef12-0000-0000-0000-000000000000', checkpointId: 'cp-esc' });

  db.exec(`UPDATE queue_jobs SET status_updated_at = datetime('now', '-3 hours') WHERE job_uuid = 'abcdef12-0000-0000-0000-000000000000'`);
  const esc2h = repo.getPendingHumanWaitEscalations();
  assert.equal(esc2h.length, 1);
  assert.equal(esc2h[0].dueTier, '2h');
  assert.equal(repo.markReminderSent('abcdef12-0000-0000-0000-000000000000', '2h'), true);
  assert.equal(repo.getPendingHumanWaitEscalations().length, 0);

  const cancelRes = repo.cancelJob({
    jobUuid: 'abcdef12-0000-0000-0000-000000000000',
    reason: 'Admin aborted',
    operatorId: 777,
    actor: 'ADMIN',
    allowActive: true,
  });
  assert.equal(cancelRes.cancelled, true);
  assert.equal(cancelRes.orphanPid, 9876);
  assert.equal(cancelRes.job?.status, CanonicalState.ABORTED);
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
  assert.equal(repo.dequeueNext('worker-1'), null);

  repo.setQueuePaused(false);
  assert.equal(repo.isQueuePaused(), false);
  const leased = repo.dequeueNext('worker-1');
  assert.ok(leased);
  assert.equal(leased.job_uuid, 'uuid-p1');
});

test('Iteration 2 Regression: Fail-Closed Expiry Timestamps, QUEUED expectedLeaseEpoch Fencing, ShortUUID Escaping, Disambiguation Boundary & Escalation Edge Cases', () => {
  const db = createInMemoryDb();
  const repo = new QueueRepository(db);
  const disambig = new DisambiguationRepo(db);

  // 1. Connection closed-handle cleanup (!db.isOpen)
  const memExtra = getDatabaseConnection(':memory:');
  const beforeCloseCounts = getTrackedConnectionCounts();
  assert.ok(beforeCloseCounts.memory >= 2);
  memExtra.close();
  const afterCloseCounts = getTrackedConnectionCounts();
  assert.equal(afterCloseCounts.memory, beforeCloseCounts.memory - 1, 'Closed :memory: handle must be pruned');

  // 2. authorizeAndStartSubmission fails closed on unparseable approval_expires_at and invalid nowIso
  repo.enqueue({
    jobUuid: 'abcdef01-1111-2222-3333-444444444444',
    telegramChatId: -1001,
    telegramMessageId: 501,
    telegramUserId: 501,
    dedupHash: 'hash-reg-1',
    companyName: 'RegCorp',
    roleTitle: 'Engineer',
    channelType: 'GOOGLE_FORM',
    canonicalPayloadJson: '{}',
  });
  const leased = repo.dequeueNext('worker-1', 300, 1234)!;
  assert.equal(leased.lease_epoch, 1);
  repo.transition('abcdef01-1111-2222-3333-444444444444', CanonicalState.RUNNING, 'WORKER');
  repo.setCheckpoint({
    jobUuid: 'abcdef01-1111-2222-3333-444444444444',
    checkpointId: 'cp-bad-exp',
    approvalNonceHash: 'nonce-reg',
    approvalExpiresAt: 'not-a-valid-date',
  });

  assert.throws(
    () =>
      repo.authorizeAndStartSubmission({
        jobUuid: 'abcdef01-1111-2222-3333-444444444444',
        checkpointId: 'cp-bad-exp',
        approvalNonceHash: 'nonce-reg',
        approvedBy: 777,
      }),
    ConflictError,
    'Unparseable approval_expires_at must fail closed with ConflictError'
  );

  // Fix approval_expires_at to valid future ISO, then pass invalid/empty nowIso -> must still fail closed
  db.exec(
    `UPDATE queue_jobs SET approval_expires_at = '${new Date(Date.now() + 300_000).toISOString()}' WHERE job_uuid = 'abcdef01-1111-2222-3333-444444444444'`
  );
  assert.throws(
    () =>
      repo.authorizeAndStartSubmission({
        jobUuid: 'abcdef01-1111-2222-3333-444444444444',
        checkpointId: 'cp-bad-exp',
        approvalNonceHash: 'nonce-reg',
        approvedBy: 777,
        nowIso: 'not-a-valid-now',
      }),
    ConflictError,
    'Unparseable nowIso must fail closed with ConflictError'
  );
  assert.throws(
    () =>
      repo.authorizeAndStartSubmission({
        jobUuid: 'abcdef01-1111-2222-3333-444444444444',
        checkpointId: 'cp-bad-exp',
        approvalNonceHash: 'nonce-reg',
        approvedBy: 777,
        nowIso: '',
      }),
    ConflictError,
    'Empty nowIso must fail closed with ConflictError'
  );

  // 3. getByShortUuid rejects LIKE wildcards & non-hex prefixes
  assert.equal(repo.getByShortUuid('#JOB-%'), null);
  assert.equal(repo.getByShortUuid('#JOB-____'), null);
  assert.equal(repo.getByShortUuid('#JOB-abcdef01%'), null);
  assert.equal(repo.getByShortUuid('#JOB-abcdef01')?.job_uuid, 'abcdef01-1111-2222-3333-444444444444');

  // 4. getPendingHumanWaitEscalations boundary & malformed status_updated_at handling
  const baseWaitMs = Date.parse('2026-11-28T10:00:00.000Z');
  const H2 = 2 * 60 * 60 * 1000;
  const H6 = 6 * 60 * 60 * 1000;
  const H12 = 12 * 60 * 60 * 1000;
  const H24 = 24 * 60 * 60 * 1000;
  db.exec(
    `UPDATE queue_jobs SET status_updated_at = '2026-11-28T10:00:00.000Z' WHERE job_uuid = 'abcdef01-1111-2222-3333-444444444444'`
  );
  assert.equal(repo.getPendingHumanWaitEscalations(baseWaitMs + H2 - 1).length, 0);
  assert.equal(repo.getPendingHumanWaitEscalations(baseWaitMs + H2)[0].dueTier, '2h');
  assert.equal(repo.getPendingHumanWaitEscalations(baseWaitMs + H6)[0].dueTier, '6h');
  assert.equal(repo.getPendingHumanWaitEscalations(baseWaitMs + H12)[0].dueTier, '12h');
  assert.equal(repo.getPendingHumanWaitEscalations(baseWaitMs + H24)[0].dueTier, '24h');
  assert.throws(() => repo.getPendingHumanWaitEscalations(Number.NaN), RangeError);

  // Malformed status_updated_at falls back to valid updated_at instead of silently skipping
  db.exec(
    `UPDATE queue_jobs SET status_updated_at = 'corrupted-date', updated_at = '2026-11-28T10:00:00.000Z' WHERE job_uuid = 'abcdef01-1111-2222-3333-444444444444'`
  );
  const fallbackEsc = repo.getPendingHumanWaitEscalations(baseWaitMs + H2);
  assert.equal(fallbackEsc.length, 1);
  assert.equal(fallbackEsc[0].dueTier, '2h');

  // All timestamps corrupted -> fail-safe surfaces as 24h escalation (never silently bypassed)
  db.exec(
    `UPDATE queue_jobs SET status_updated_at = 'bad', updated_at = 'bad', created_at_ms = 0, created_at = 'bad' WHERE job_uuid = 'abcdef01-1111-2222-3333-444444444444'`
  );
  const corruptEsc = repo.getPendingHumanWaitEscalations(baseWaitMs);
  assert.equal(corruptEsc.length, 1);
  assert.equal(corruptEsc[0].dueTier, '24h');

  // 5. expectedLeaseEpoch fencing when job is released back to QUEUED
  repo.enqueue({
    jobUuid: 'fencing-queued-uuid',
    telegramChatId: -1001,
    telegramMessageId: 502,
    telegramUserId: 502,
    dedupHash: 'hash-reg-2',
    companyName: 'FenceCorp',
    roleTitle: 'Engineer',
    channelType: 'GOOGLE_FORM',
    canonicalPayloadJson: '{}',
  });
  repo.cancelJob({
    jobUuid: 'abcdef01-1111-2222-3333-444444444444',
    allowActive: true,
    reason: 'Clear lock for fencing test',
  });
  const fencedLease = repo.dequeueNext('worker-stale', 300, 2222)!;
  assert.equal(fencedLease.lease_epoch, 1);
  const returnedToQueue = repo.recordFailureAndScheduleRetry({
    jobUuid: 'fencing-queued-uuid',
    actor: 'WORKER',
    reason: 'Transient crash',
    expectedWorkerId: 'worker-stale',
    expectedLeaseEpoch: 1,
  });
  assert.equal(returnedToQueue.status, CanonicalState.QUEUED);
  assert.equal(returnedToQueue.leased_by_worker, null);

  assert.throws(
    () =>
      repo.transition({
        jobUuid: 'fencing-queued-uuid',
        toStatus: CanonicalState.ABORTED,
        actor: 'WORKER',
        expectedLeaseEpoch: 1,
      }),
    StaleLeaseError,
    'Stale worker omitting expectedWorkerId/fromStatus must not mutate QUEUED job using old lease_epoch'
  );
  assert.equal(repo.getByUuid('fencing-queued-uuid')?.status, CanonicalState.QUEUED);

  // 6. DisambiguationRepo exact-boundary expiry (nowMs === expires_at_ms)
  const boundaryBase = 1700000000000;
  const session = disambig.createSession({
    chatId: -1001,
    userId: 901,
    messageId: 701,
    parentMessageId: 700,
    rawPostText: '1) A\n2) B',
    candidatesJson: JSON.stringify([{ index: 1 }, { index: 2 }]),
    nowMs: boundaryBase,
  });
  assert.equal(disambig.findActiveForUser(-1001, 901, session.expires_at_ms), null);
  const exactBoundaryRes = disambig.resolveSession(session.token, 1, null, session.expires_at_ms);
  assert.equal(exactBoundaryRes.ok, false);
  assert.equal(exactBoundaryRes.status, 'EXPIRED');
});

test('QueueRepository: 2-digit short_code assignment, /reset_ids counter, sticky resolve history & lease refresh on resume', () => {
  const db = new DatabaseSync(':memory:');
  runMigrations(db);
  const repo = new QueueRepository(db);

  const j1 = repo.enqueue({
    jobUuid: '11111111-1111-4111-8111-111111111111',
    telegramChatId: -1001,
    telegramMessageId: 101,
    telegramUserId: 777,
    dedupHash: 'short-code-1',
    companyName: 'Alpha',
    roleTitle: 'SDE',
    channelType: 'GOOGLE_FORM',
    canonicalPayloadJson: '{}',
  });
  const j2 = repo.enqueue({
    jobUuid: '22222222-2222-4222-8222-222222222222',
    telegramChatId: -1001,
    telegramMessageId: 102,
    telegramUserId: 777,
    dedupHash: 'short-code-2',
    companyName: 'Beta',
    roleTitle: 'SWE',
    channelType: 'GOOGLE_FORM',
    canonicalPayloadJson: '{}',
  });

  assert.equal(j1.job?.short_code, '01');
  assert.equal(j2.job?.short_code, '02');
  assert.equal(repo.getByShortUuid('01')?.job_uuid, j1.job?.job_uuid);
  assert.equal(repo.getByShortUuid('#02')?.job_uuid, j2.job?.job_uuid);

  // Dequeue #01, pause in AWAITING_INPUT, expire lease_expires_at in the past, then resume via /resolve
  repo.dequeueNext('w-lease', 60);
  repo.transition(j1.job!.job_uuid, CanonicalState.RUNNING, 'WORKER');
  repo.transition(j1.job!.job_uuid, CanonicalState.AWAITING_INPUT, 'WORKER', null, 'Need Drive URL');
  db.exec(`UPDATE queue_jobs SET lease_expires_at = datetime('now', '-600 seconds') WHERE job_uuid = '${j1.job!.job_uuid}'`);

  const resumed = repo.transition({
    jobUuid: j1.job!.job_uuid,
    fromStatus: CanonicalState.AWAITING_INPUT,
    toStatus: CanonicalState.RUNNING,
    actor: 'ADMIN',
    operatorId: 777,
    reason: 'Drive URL: https://drive.google.com/abc',
    patch: { command: '/resolve', notes: 'Drive URL: https://drive.google.com/abc' },
  });
  assert.equal(resumed.status, CanonicalState.RUNNING);
  // Lease MUST have been refreshed into the future -> reclaimStaleLeases must NOT kill it!
  assert.equal(repo.reclaimStaleLeases().length, 0);

  // Sticky resolve history survives transient failure overwrite
  repo.recordFailureAndScheduleRetry({
    jobUuid: j1.job!.job_uuid,
    actor: 'SYSTEM',
    reason: 'Transient failure',
  });
  const history = repo.getResolveGuidanceHistory(j1.job!.job_uuid);
  assert.deepEqual(history, ['Drive URL: https://drive.google.com/abc']);

  // Reset IDs skips still-active 01/02 safely when allocating
  assert.equal(repo.resetShortCodeSequence(1), 1);
  const j3 = repo.enqueue({
    jobUuid: '33333333-3333-4333-8333-333333333333',
    telegramChatId: -1001,
    telegramMessageId: 103,
    telegramUserId: 777,
    dedupHash: 'short-code-3',
    companyName: 'Gamma',
    roleTitle: 'MLE',
    channelType: 'GOOGLE_FORM',
    canonicalPayloadJson: '{}',
  });
  assert.equal(j3.job?.short_code, '03');

  // Once active jobs are terminal, reset assigns #01 again
  repo.cancelJob({ jobUuid: j1.job!.job_uuid, allowActive: true });
  repo.cancelJob({ jobUuid: j2.job!.job_uuid, allowActive: true });
  repo.cancelJob({ jobUuid: j3.job!.job_uuid, allowActive: true });
  repo.resetShortCodeSequence(1);
  const j4 = repo.enqueue({
    jobUuid: '44444444-4444-4444-8444-444444444444',
    telegramChatId: -1001,
    telegramMessageId: 104,
    telegramUserId: 777,
    dedupHash: 'short-code-4',
    companyName: 'Delta',
    roleTitle: 'BE',
    channelType: 'GOOGLE_FORM',
    canonicalPayloadJson: '{}',
  });
  assert.equal(j4.job?.short_code, '01');
});
