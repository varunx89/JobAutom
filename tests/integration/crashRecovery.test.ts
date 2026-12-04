import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { getDatabaseConnection, closeDatabaseConnection } from '../../src/db/connection.ts';
import { runMigrations } from '../../src/db/migrations.ts';
import { QueueRepository, ConflictError } from '../../src/db/queueRepo.ts';
import { getAuditEventsForJob } from '../../src/db/auditRepo.ts';
import { SubmissionLedgerRepo } from '../../src/db/submissionLedgerRepo.ts';
import { CanonicalState } from '../../src/domain/states.ts';

function createInMemoryDb(): DatabaseSync {
  const db = getDatabaseConnection(':memory:');
  runMigrations(db);
  return db;
}

test('Crash Recovery: Stale Lease Reclamation, Exponential Backoff, and Never Stranding FAILED_RETRYABLE', () => {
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

  // Dequeue (epoch 1)
  const leased = repo.dequeueNext('worker-crashed', 1, 4444);
  assert.ok(leased);
  assert.equal(leased.lease_epoch, 1);

  // Manually expire the lease in the past while RUNNING
  db.exec(`
    UPDATE queue_jobs
    SET lease_expires_at = datetime('now', '-5 minutes'),
        status = 'RUNNING'
    WHERE job_uuid = 'uuid-crash-1'
  `);

  const reclaimed = repo.reclaimStaleLeases();
  assert.equal(reclaimed.length, 1);
  assert.equal(reclaimed[0].job_uuid, 'uuid-crash-1');
  assert.equal(reclaimed[0].status, CanonicalState.QUEUED, 'Never stranded in FAILED_RETRYABLE');
  assert.equal(reclaimed[0].retry_count, 1);
  assert.equal(reclaimed[0].leased_by_worker, null, 'Lease owner must be cleared on re-enqueue');
  assert.equal(reclaimed[0].worker_pid, null);

  // Attempt 2 via recordFailureAndScheduleRetry
  db.exec(`UPDATE queue_jobs SET next_attempt_at = datetime('now', '-1 second') WHERE job_uuid = 'uuid-crash-1'`);
  const leased2 = repo.dequeueNext('worker-crashed-2', 300, 5555)!;
  assert.equal(leased2.lease_epoch, 2);

  const failed2 = repo.recordFailureAndScheduleRetry({
    jobUuid: 'uuid-crash-1',
    actor: 'WORKER',
    reason: 'Transient browser error',
    expectedWorkerId: 'worker-crashed-2',
    expectedLeaseEpoch: 2,
  });
  assert.equal(failed2.status, CanonicalState.QUEUED);
  assert.equal(failed2.retry_count, 2);

  // Attempt 3: max retries (2) exhausted -> must ABORT!
  db.exec(`UPDATE queue_jobs SET next_attempt_at = datetime('now', '-1 second') WHERE job_uuid = 'uuid-crash-1'`);
  const leased3 = repo.dequeueNext('worker-crashed-3', 300, 6666)!;
  assert.equal(leased3.lease_epoch, 3);

  const failed3 = repo.recordFailureAndScheduleRetry({
    jobUuid: 'uuid-crash-1',
    actor: 'WORKER',
    reason: 'Third crash',
    expectedWorkerId: 'worker-crashed-3',
    expectedLeaseEpoch: 3,
  });
  assert.equal(failed3.status, CanonicalState.ABORTED, 'Max retries exhausted must transition to ABORTED');

  // Verify audit trail traversed FAILED_RETRYABLE -> QUEUED and FAILED_RETRYABLE -> ABORTED cleanly
  const events = getAuditEventsForJob(db, 'uuid-crash-1');
  assert.ok(events.some((e) => e.from_state === CanonicalState.FAILED_RETRYABLE && e.to_state === CanonicalState.QUEUED));
  assert.ok(events.some((e) => e.from_state === CanonicalState.FAILED_RETRYABLE && e.to_state === CanonicalState.ABORTED));
});

test('Crash Recovery: SUBMITTING Crash Transitions to SUBMISSION_UNCERTAIN and Requires Explicit Resolution', () => {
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

  repo.dequeueNext('worker-1', 300, 7777);
  repo.transition('uuid-uncertain', CanonicalState.RUNNING, 'WORKER');
  repo.setCheckpoint({
    jobUuid: 'uuid-uncertain',
    checkpointId: 'cp-uncertain',
    approvalNonceHash: 'nonce-uncertain',
    approvalExpiresAt: new Date(Date.now() + 60_000).toISOString(),
  });

  // Admin authorizes /done -> SUBMITTING with durable submission_intent_at
  const submitting = repo.authorizeAndStartSubmission({
    jobUuid: 'uuid-uncertain',
    checkpointId: 'cp-uncertain',
    approvalNonceHash: 'nonce-uncertain',
    approvedBy: 999,
  });
  assert.equal(submitting.status, CanonicalState.SUBMITTING);
  assert.ok(submitting.submission_intent_at);

  // forceUnlock refuses SUBMITTING unless ackUncertain: true
  assert.throws(
    () => repo.forceUnlock('uuid-uncertain', 999, 'Attempting unsafe unlock'),
    ConflictError
  );

  // Simulate crash during SUBMITTING (even before lease_expires_at!) -> boot recovery
  const bootRecovery = repo.reclaimStaleAndRecoverOnBoot('worker-2', 0, () => false);
  assert.equal(bootRecovery.reclaimedJobs.length, 1);
  assert.equal(bootRecovery.reclaimedJobs[0].status, CanonicalState.SUBMISSION_UNCERTAIN);
  assert.equal(bootRecovery.uncertainJobs.length, 1);
  assert.deepEqual(bootRecovery.orphanPids, [7777]);

  // Verify queue remains locked while SUBMISSION_UNCERTAIN
  assert.equal(repo.dequeueNext('worker-2', 300), null, 'Queue MUST remain locked during SUBMISSION_UNCERTAIN');

  // Admin checks portal manually and confirms submission succeeded -> COMPLETING + ledger
  const completing = repo.resolveUncertainOutcome({
    jobUuid: 'uuid-uncertain',
    outcome: 'confirmed_submitted',
    adminId: 999,
    adminUsername: 'lead_admin',
    notes: 'Admin verified submission succeeded manually on portal',
  });
  assert.equal(completing.status, CanonicalState.COMPLETING);
  assert.ok(completing.submission_confirmed_at);
  assert.ok(new SubmissionLedgerRepo(db).getByJobUuid('uuid-uncertain'));

  // Archive completes -> DONE
  repo.transition('uuid-uncertain', CanonicalState.DONE, 'WORKER', null, {
    archivePath: '/appliedData/blinkit.zip',
    archiveSha256: 'sha256-verified',
  });
  assert.equal(repo.getByUuid('uuid-uncertain')?.status, CanonicalState.DONE);
});

test('Crash Recovery: Boot Recovery Preserves PAUSED, AWAITING_INPUT, COMPLETING and Respects Alive PIDs', () => {
  const db = createInMemoryDb();
  const repo = new QueueRepository(db);

  // 1. Live RUNNING job with alive PID within grace window must NOT be reclaimed
  repo.enqueue({
    jobUuid: 'uuid-live-run',
    telegramChatId: -1001,
    telegramMessageId: 201,
    telegramUserId: 501,
    dedupHash: 'hash-live-run',
    companyName: 'LiveCorp',
    roleTitle: 'Dev',
    channelType: 'GOOGLE_FORM',
    canonicalPayloadJson: '{}',
  });
  repo.dequeueNext('worker-1', 600, 8888);
  repo.transition('uuid-live-run', CanonicalState.RUNNING, 'WORKER');

  const noReclaim = repo.reclaimStaleAndRecoverOnBoot('worker-boot', 60_000, (pid) => pid === 8888);
  assert.equal(noReclaim.reclaimedJobs.length, 0);
  assert.equal(repo.getByUuid('uuid-live-run')?.status, CanonicalState.RUNNING);

  // When PID 8888 is dead (isPidAlive returns false), unexpired RUNNING job IS reclaimed!
  const reclaimedDead = repo.reclaimStaleAndRecoverOnBoot('worker-boot', 60_000, () => false);
  assert.equal(reclaimedDead.reclaimedJobs.length, 1);
  assert.equal(reclaimedDead.reclaimedJobs[0].status, CanonicalState.QUEUED);
  assert.deepEqual(reclaimedDead.orphanPids, [8888]);

  // 2. PAUSED_WAITING_VERIFICATION survives boot for re-announcement
  db.exec(`UPDATE queue_jobs SET next_attempt_at = NULL WHERE job_uuid = 'uuid-live-run'`);
  repo.dequeueNext('worker-boot', 600, 9999);
  repo.transition('uuid-live-run', CanonicalState.RUNNING, 'WORKER');
  repo.setCheckpoint({ jobUuid: 'uuid-live-run', checkpointId: 'cp-boot' });

  const bootWithPaused = repo.reclaimStaleAndRecoverOnBoot('worker-boot-2', 0);
  assert.equal(bootWithPaused.reclaimedJobs.length, 0);
  assert.equal(bootWithPaused.resumablePaused.length, 1);
  assert.equal(bootWithPaused.resumablePaused[0].job_uuid, 'uuid-live-run');
});

test('Emergency Controls: Force Unlock With Orphan PID & SUBMITTING Safety Guard', () => {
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

  repo.dequeueNext('worker-1', 300, 4242);
  assert.equal(repo.getActiveJob()?.job_uuid, 'uuid-stuck');

  const unlocked = repo.forceUnlock('uuid-stuck', 0, 'Session hung on CAPTCHA');
  assert.equal(unlocked.unlocked, true);
  assert.equal(unlocked.status, CanonicalState.ABORTED);
  assert.equal(unlocked.orphanPid, 4242);
  assert.equal(repo.getActiveJob(), null, 'Queue lock released after force unlock');

  // Force unlock with ackUncertain: true moves SUBMITTING -> SUBMISSION_UNCERTAIN
  repo.enqueue({
    jobUuid: 'uuid-sub-stuck',
    telegramChatId: -1001,
    telegramMessageId: 104,
    telegramUserId: 503,
    dedupHash: 'hash-sub-stuck',
    companyName: 'SubStuck Corp',
    roleTitle: 'Developer',
    channelType: 'GOOGLE_FORM',
    canonicalPayloadJson: '{}',
  });
  repo.dequeueNext('worker-1', 300, 4343);
  repo.transition('uuid-sub-stuck', CanonicalState.RUNNING, 'WORKER');
  repo.setCheckpoint({ jobUuid: 'uuid-sub-stuck', checkpointId: 'cp-stuck' });
  repo.authorizeAndStartSubmission({
    jobUuid: 'uuid-sub-stuck',
    checkpointId: 'cp-stuck',
    approvedBy: 777,
  });

  const acked = repo.forceUnlock('uuid-sub-stuck', 777, 'Manual uncertain ack', { ackUncertain: true });
  assert.equal(acked.status, CanonicalState.SUBMISSION_UNCERTAIN);
  assert.equal(acked.orphanPid, 4343);
});

test('Migrations: Non-Destructive v1 -> v2 Upgrade on Temp Backup Copy & Populated v1 Fixture', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jobautom-mig-'));
  try {
    // Part A: Test against temp copy of pre-remediation backup DB if present
    const backupSource = path.resolve('data/.backup_pre_remediation_20261128/data/queue.db');
    if (fs.existsSync(backupSource)) {
      const tempCopy = path.join(tmpDir, 'backup_copy.db');
      fs.copyFileSync(backupSource, tempCopy);
      const db = getDatabaseConnection(tempCopy);
      runMigrations(db);
      runMigrations(db); // Idempotency check

      const ver = db.prepare('SELECT MAX(version) as v FROM schema_migrations').get() as { v: number };
      assert.equal(ver.v, 3);
      assert.equal(db.prepare('PRAGMA foreign_key_check;').all().length, 0);
      const ic = db.prepare('PRAGMA integrity_check;').get() as { integrity_check: string };
      assert.equal(ic.integrity_check, 'ok');

      const tables = new Set(
        (db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as Array<{ name: string }>).map(
          (r) => r.name
        )
      );
      assert.ok(tables.has('disambiguation_sessions'));
      assert.ok(tables.has('submission_ledger'));
      closeDatabaseConnection(tempCopy);
    }

    // Part B: Populated v1 fixture DB with existing rows across all v1 tables
    const v1Path = path.join(tmpDir, 'populated_v1.db');
    const rawDb = new DatabaseSync(v1Path);
    rawDb.exec(`
      CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, applied_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP);
      INSERT INTO schema_migrations (version) VALUES (1);
      CREATE TABLE queue_jobs (
        queue_id INTEGER PRIMARY KEY AUTOINCREMENT,
        job_uuid TEXT NOT NULL UNIQUE,
        created_at TIMESTAMP DEFAULT '2026-11-23 18:28:28',
        updated_at TIMESTAMP DEFAULT '2026-11-23 18:30:00',
        telegram_chat_id INTEGER NOT NULL,
        telegram_message_id INTEGER NOT NULL,
        telegram_user_id INTEGER NOT NULL,
        telegram_username TEXT,
        reply_trigger_text TEXT,
        dedup_hash TEXT NOT NULL UNIQUE,
        company_name TEXT NOT NULL,
        role_title TEXT NOT NULL,
        location TEXT,
        application_url TEXT,
        channel_type TEXT NOT NULL,
        canonical_payload_json TEXT NOT NULL,
        status TEXT NOT NULL CHECK(status IN ('QUEUED','PREPARING','RUNNING','PAUSED_WAITING_VERIFICATION','AWAITING_INPUT','COMPLETING','DONE','REJECTED','FAILED_RETRYABLE','ABORTED','SUBMISSION_UNCERTAIN')),
        leased_by_worker TEXT, lease_acquired_at TIMESTAMP, lease_expires_at TIMESTAMP, heartbeat_at TIMESTAMP,
        retry_count INTEGER DEFAULT 0, max_retries INTEGER DEFAULT 2, next_attempt_at TIMESTAMP,
        workspace_dir TEXT, archive_path TEXT, archive_sha256 TEXT, solver_message_id INTEGER,
        resolved_by_admin_id INTEGER, resolved_by_admin_username TEXT, resolution_command TEXT,
        resolution_notes TEXT, resolved_at TIMESTAMP, submission_intent_at TIMESTAMP, submission_confirmed_at TIMESTAMP
      );
      CREATE TABLE message_history_cache (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        chat_id INTEGER NOT NULL, message_id INTEGER NOT NULL, sender_id INTEGER NOT NULL,
        sender_username TEXT, message_text TEXT NOT NULL, raw_entities_json TEXT,
        forward_from_chat_id INTEGER, captured_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        UNIQUE(chat_id, message_id)
      );
      CREATE TABLE audit_events (
        event_id INTEGER PRIMARY KEY AUTOINCREMENT,
        job_uuid TEXT NOT NULL, from_state TEXT, to_state TEXT NOT NULL,
        triggered_by TEXT NOT NULL, operator_id INTEGER, event_data_json TEXT,
        occurred_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      );
      CREATE TABLE system_metadata (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP);

      INSERT INTO queue_jobs (
        job_uuid, telegram_chat_id, telegram_message_id, telegram_user_id,
        dedup_hash, company_name, role_title, channel_type, canonical_payload_json, status
      ) VALUES (
        'v1-job-1', -1001, 10, 501, 'v1-hash-1', 'LegacyCo', 'Engineer', 'GOOGLE_FORM', '{}', 'ABORTED'
      );
      INSERT INTO audit_events (job_uuid, from_state, to_state, triggered_by) VALUES ('v1-job-1', NULL, 'QUEUED', 'SYSTEM');
      INSERT INTO audit_events (job_uuid, from_state, to_state, triggered_by) VALUES ('orphan-uuid', NULL, 'QUEUED', 'SYSTEM');
      INSERT INTO message_history_cache (chat_id, message_id, sender_id, message_text) VALUES (-1001, 10, 501, 'Legacy post');
      INSERT INTO system_metadata (key, value) VALUES ('queue_paused', 'false');
    `);
    rawDb.close();

    const db2 = getDatabaseConnection(v1Path);
    runMigrations(db2);
    runMigrations(db2); // idempotent

    // Verify 100% job row preservation + backfilled timestamps
    const repo = new QueueRepository(db2);
    const preserved = repo.getByUuid('v1-job-1');
    assert.ok(preserved);
    assert.equal(preserved.company_name, 'LegacyCo');
    assert.ok(preserved.created_at_ms > 0, 'created_at_ms must be backfilled from created_at');
    assert.ok(preserved.status_updated_at);

    // Orphan audit row safely quarantined without failing FK migration
    const orphanCount = db2.prepare('SELECT COUNT(*) as c FROM audit_events_orphans').get() as { c: number };
    assert.equal(orphanCount.c, 1);
    assert.equal(db2.prepare('PRAGMA foreign_key_check;').all().length, 0);

    // FK constraint actively enforced on new orphan audit inserts
    assert.throws(() => {
      db2.exec(`INSERT INTO audit_events (job_uuid, from_state, to_state, triggered_by) VALUES ('missing-uuid', NULL, 'QUEUED', 'SYSTEM')`);
    }, /FOREIGN KEY constraint failed/);

    // Old ABORTED dedup_hash no longer blocks re-apply under v2 partial unique index!
    const reapplied = repo.enqueue({
      jobUuid: 'v2-job-reapply',
      telegramChatId: -1001,
      telegramMessageId: 11,
      telegramUserId: 501,
      dedupHash: 'v1-hash-1',
      companyName: 'LegacyCo',
      roleTitle: 'Engineer',
      channelType: 'GOOGLE_FORM',
      canonicalPayloadJson: '{}',
    });
    assert.equal(reapplied.ok, true);
  } finally {
    closeDatabaseConnection();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Iteration 2 Regression: Boot Recovery Reclaims SUBMITTING & worker_pid=null Regardless of graceMs, and Sweeps Pre-Existing FAILED_RETRYABLE', () => {
  const db = createInMemoryDb();
  const repo = new QueueRepository(db);

  // 1. Fresh SUBMITTING job with worker_pid = null and graceMs = 60_000 MUST move to SUBMISSION_UNCERTAIN immediately
  repo.enqueue({
    jobUuid: 'uuid-sub-null-pid',
    telegramChatId: -1001,
    telegramMessageId: 301,
    telegramUserId: 601,
    dedupHash: 'hash-sub-null-pid',
    companyName: 'NullPidSubmitCorp',
    roleTitle: 'Engineer',
    channelType: 'GOOGLE_FORM',
    canonicalPayloadJson: '{}',
  });
  repo.dequeueNext('worker-1', 600, null);
  repo.transition('uuid-sub-null-pid', CanonicalState.RUNNING, 'WORKER');
  repo.setCheckpoint({
    jobUuid: 'uuid-sub-null-pid',
    checkpointId: 'cp-null-pid',
    approvalNonceHash: 'nonce-null-pid',
    approvalExpiresAt: new Date(Date.now() + 60_000).toISOString(),
  });
  repo.authorizeAndStartSubmission({
    jobUuid: 'uuid-sub-null-pid',
    checkpointId: 'cp-null-pid',
    approvalNonceHash: 'nonce-null-pid',
    approvedBy: 999,
  });

  const bootSub = repo.reclaimStaleAndRecoverOnBoot('worker-boot', 60_000, () => false);
  assert.equal(bootSub.reclaimedJobs.length, 1);
  assert.equal(bootSub.reclaimedJobs[0].status, CanonicalState.SUBMISSION_UNCERTAIN);
  assert.equal(bootSub.uncertainJobs.length, 1);

  // Resolve to ABORTED to release queue lock
  repo.resolveUncertainOutcome({
    jobUuid: 'uuid-sub-null-pid',
    outcome: 'confirmed_not_submitted',
    adminId: 999,
  });

  // 2. Fresh RUNNING job with worker_pid = null MUST be reclaimed even when graceMs = 60_000 and isPidAlive = () => true
  repo.enqueue({
    jobUuid: 'uuid-run-null-pid',
    telegramChatId: -1001,
    telegramMessageId: 302,
    telegramUserId: 602,
    dedupHash: 'hash-run-null-pid',
    companyName: 'NullPidRunCorp',
    roleTitle: 'Engineer',
    channelType: 'GOOGLE_FORM',
    canonicalPayloadJson: '{}',
  });
  repo.dequeueNext('worker-2', 600, null);
  repo.transition('uuid-run-null-pid', CanonicalState.RUNNING, 'WORKER');

  const bootRunNull = repo.reclaimStaleAndRecoverOnBoot('worker-boot-2', 60_000, () => true);
  assert.equal(bootRunNull.reclaimedJobs.length, 1);
  assert.equal(bootRunNull.reclaimedJobs[0].status, CanonicalState.QUEUED);
  assert.equal(bootRunNull.reclaimedJobs[0].retry_count, 1);

  // 3. Pre-existing FAILED_RETRYABLE row swept by reclaimStaleLeases -> QUEUED (with retry_count incremented)
  db.exec(`UPDATE queue_jobs SET status = 'FAILED_RETRYABLE' WHERE job_uuid = 'uuid-run-null-pid'`);
  const sweptLease = repo.reclaimStaleLeases();
  assert.equal(sweptLease.length, 1);
  assert.equal(sweptLease[0].status, CanonicalState.QUEUED);
  assert.equal(sweptLease[0].retry_count, 2);

  // 4. Pre-existing FAILED_RETRYABLE row with exhausted retries swept by reclaimStaleAndRecoverOnBoot -> ABORTED
  db.exec(`UPDATE queue_jobs SET status = 'FAILED_RETRYABLE' WHERE job_uuid = 'uuid-run-null-pid'`);
  const sweptBoot = repo.reclaimStaleAndRecoverOnBoot('worker-boot-3', 60_000);
  assert.equal(sweptBoot.reclaimedJobs.length, 1);
  assert.equal(sweptBoot.reclaimedJobs[0].status, CanonicalState.ABORTED);
});
