import { DatabaseSync } from 'node:sqlite';
import { CanonicalState, type QueueState, QUEUE_LOCKING_STATES } from '../domain/states.ts';
import { assertValidTransition } from '../domain/transitions.ts';
import { recordAuditEvent } from './auditRepo.ts';

export interface EnqueueJobParams {
  jobUuid: string;
  telegramChatId: number;
  telegramMessageId: number;
  telegramUserId: number;
  telegramUsername?: string;
  replyTriggerText?: string;
  dedupHash: string;
  companyName: string;
  roleTitle: string;
  location?: string;
  applicationUrl?: string;
  channelType: string;
  canonicalPayloadJson: string;
}

export interface QueueJobRecord {
  queue_id: number;
  job_uuid: string;
  created_at: string;
  updated_at: string;
  telegram_chat_id: number;
  telegram_message_id: number;
  telegram_user_id: number;
  telegram_username: string | null;
  reply_trigger_text: string | null;
  dedup_hash: string;
  company_name: string;
  role_title: string;
  location: string | null;
  application_url: string | null;
  channel_type: string;
  canonical_payload_json: string;
  status: QueueState;
  leased_by_worker: string | null;
  lease_acquired_at: string | null;
  lease_expires_at: string | null;
  heartbeat_at: string | null;
  retry_count: number;
  max_retries: number;
  next_attempt_at: string | null;
  workspace_dir: string | null;
  archive_path: string | null;
  archive_sha256: string | null;
  solver_message_id: number | null;
  resolved_by_admin_id: number | null;
  resolved_by_admin_username: string | null;
  resolution_command: string | null;
  resolution_notes: string | null;
  resolved_at: string | null;
  submission_intent_at: string | null;
  submission_confirmed_at: string | null;
}

export class QueueRepository {
  private db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.db = db;
  }

  /**
   * Enqueues a validated job payload.
   * Returns { success: true, job: QueueJobRecord, queuePosition: number }
   * Or { success: false, duplicateOf: QueueJobRecord } if duplicate collision occurs.
   */
  enqueue(params: EnqueueJobParams): { success: boolean; job?: QueueJobRecord; duplicateOf?: QueueJobRecord; queuePosition?: number } {
    // Check for existing record with dedup hash
    const checkStmt = this.db.prepare('SELECT * FROM queue_jobs WHERE dedup_hash = ?');
    const existing = checkStmt.get(params.dedupHash) as unknown as QueueJobRecord | undefined;
    if (existing) {
      return { success: false, duplicateOf: existing };
    }

    const insertStmt = this.db.prepare(`
      INSERT INTO queue_jobs (
        job_uuid, telegram_chat_id, telegram_message_id, telegram_user_id, telegram_username,
        reply_trigger_text, dedup_hash, company_name, role_title, location, application_url,
        channel_type, canonical_payload_json, status
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'QUEUED')
    `);

    insertStmt.run(
      params.jobUuid,
      params.telegramChatId,
      params.telegramMessageId,
      params.telegramUserId,
      params.telegramUsername || null,
      params.replyTriggerText || null,
      params.dedupHash,
      params.companyName,
      params.roleTitle,
      params.location || null,
      params.applicationUrl || null,
      params.channelType,
      params.canonicalPayloadJson
    );

    recordAuditEvent(this.db, params.jobUuid, null, CanonicalState.QUEUED, 'SYSTEM', params.telegramUserId, {
      origin: 'telegram_applyit',
      company: params.companyName,
      role: params.roleTitle,
    });

    const job = this.getByUuid(params.jobUuid)!;
    const position = this.getQueuePosition(job.job_uuid);

    return { success: true, job, queuePosition: position };
  }

  /**
   * Calculates position in FIFO queue among currently QUEUED items.
   */
  getQueuePosition(jobUuid: string): number {
    const job = this.getByUuid(jobUuid);
    if (!job || job.status !== CanonicalState.QUEUED) return 0;

    const countStmt = this.db.prepare(`
      SELECT COUNT(*) as pos FROM queue_jobs
      WHERE status = 'QUEUED' AND created_at <= ?
    `);
    const res = countStmt.get(job.created_at) as { pos: number };
    return res.pos;
  }

  /**
   * Atomic FIFO Dequeue with strict Concurrency = 1.
   * If any job is currently in PREPARING, RUNNING, PAUSED_WAITING_VERIFICATION,
   * AWAITING_INPUT, SUBMISSION_UNCERTAIN, or COMPLETING, NO job is dequeued.
   */
  dequeueNext(workerInstanceId: string, leaseDurationSec: number = 900): QueueJobRecord | null {
    if (this.isQueuePaused()) {
      return null;
    }

    // Check if any job is currently holding execution resources
    const lockingStmt = this.db.prepare(`
      SELECT COUNT(*) as count FROM queue_jobs
      WHERE status IN (
        'PREPARING', 'RUNNING', 'PAUSED_WAITING_VERIFICATION',
        'AWAITING_INPUT', 'SUBMISSION_UNCERTAIN', 'COMPLETING'
      )
    `);
    const lockingRow = lockingStmt.get() as { count: number };
    if (lockingRow.count > 0) {
      // Exclusive single-worker mutex: another job is active!
      return null;
    }

    // Select oldest QUEUED job eligible for attempt
    const selectStmt = this.db.prepare(`
      SELECT * FROM queue_jobs
      WHERE status = 'QUEUED'
        AND (next_attempt_at IS NULL OR next_attempt_at <= datetime('now'))
      ORDER BY created_at ASC
      LIMIT 1
    `);
    const candidate = selectStmt.get() as unknown as QueueJobRecord | undefined;
    if (!candidate) {
      return null;
    }

    // Atomically claim lease and transition to PREPARING
    const updateStmt = this.db.prepare(`
      UPDATE queue_jobs
      SET status = 'PREPARING',
          leased_by_worker = ?,
          lease_acquired_at = CURRENT_TIMESTAMP,
          lease_expires_at = datetime(CURRENT_TIMESTAMP, '+' || ? || ' seconds'),
          heartbeat_at = CURRENT_TIMESTAMP,
          updated_at = CURRENT_TIMESTAMP
      WHERE job_uuid = ? AND status = 'QUEUED'
    `);
    const res = updateStmt.run(workerInstanceId, leaseDurationSec, candidate.job_uuid);
    if (res.changes === 0) {
      return null; // Raced with another process
    }

    recordAuditEvent(this.db, candidate.job_uuid, CanonicalState.QUEUED, CanonicalState.PREPARING, 'WORKER', null, {
      leased_by: workerInstanceId,
      lease_duration_sec: leaseDurationSec,
    });

    return this.getByUuid(candidate.job_uuid);
  }

  /**
   * Refreshes worker heartbeat and extends lease expiry.
   */
  heartbeat(jobUuid: string, workerInstanceId: string, extendSec: number = 900): boolean {
    const stmt = this.db.prepare(`
      UPDATE queue_jobs
      SET heartbeat_at = CURRENT_TIMESTAMP,
          lease_expires_at = datetime(CURRENT_TIMESTAMP, '+' || ? || ' seconds'),
          updated_at = CURRENT_TIMESTAMP
      WHERE job_uuid = ? AND leased_by_worker = ? AND status IN ('PREPARING', 'RUNNING', 'COMPLETING')
    `);
    const res = stmt.run(extendSec, jobUuid, workerInstanceId);
    return res.changes > 0;
  }

  /**
   * Transitions job to a new state with strict validation and audit recording.
   */
  transition(
    jobUuid: string,
    toState: QueueState,
    triggeredBy: 'SYSTEM' | 'WORKER' | 'ADMIN' | 'TIMEOUT',
    operatorId: number | null = null,
    metadata: {
      notes?: string;
      command?: string;
      adminUsername?: string;
      workspaceDir?: string;
      archivePath?: string;
      archiveSha256?: string;
      solverMessageId?: number;
      submissionIntent?: boolean;
      submissionConfirmed?: boolean;
      retryCountIncrement?: boolean;
      nextAttemptAt?: string;
    } = {}
  ): QueueJobRecord {
    const job = this.getByUuid(jobUuid);
    if (!job) {
      throw new Error(`Cannot transition non-existent job: ${jobUuid}`);
    }

    assertValidTransition(job.status, toState, jobUuid);

    let query = `
      UPDATE queue_jobs
      SET status = ?,
          updated_at = CURRENT_TIMESTAMP
    `;
    const params: (string | number | null)[] = [toState];

    if (metadata.workspaceDir) {
      query += `, workspace_dir = ?`;
      params.push(metadata.workspaceDir);
    }
    if (metadata.archivePath) {
      query += `, archive_path = ?`;
      params.push(metadata.archivePath);
    }
    if (metadata.archiveSha256) {
      query += `, archive_sha256 = ?`;
      params.push(metadata.archiveSha256);
    }
    if (metadata.solverMessageId) {
      query += `, solver_message_id = ?`;
      params.push(metadata.solverMessageId);
    }
    if (metadata.command) {
      query += `, resolution_command = ?`;
      params.push(metadata.command);
    }
    if (metadata.notes) {
      query += `, resolution_notes = ?`;
      params.push(metadata.notes);
    }
    if (operatorId) {
      query += `, resolved_by_admin_id = ?, resolved_at = CURRENT_TIMESTAMP`;
      params.push(operatorId);
    }
    if (metadata.adminUsername) {
      query += `, resolved_by_admin_username = ?`;
      params.push(metadata.adminUsername);
    }
    if (metadata.submissionIntent) {
      query += `, submission_intent_at = CURRENT_TIMESTAMP`;
    }
    if (metadata.submissionConfirmed) {
      query += `, submission_confirmed_at = CURRENT_TIMESTAMP`;
    }
    if (metadata.retryCountIncrement) {
      query += `, retry_count = retry_count + 1`;
    }
    if (metadata.nextAttemptAt) {
      query += `, next_attempt_at = ?`;
      params.push(metadata.nextAttemptAt);
    }

    // If entering terminal state, clear leases
    if (toState === CanonicalState.DONE || toState === CanonicalState.REJECTED || toState === CanonicalState.ABORTED) {
      query += `, leased_by_worker = NULL, lease_expires_at = NULL`;
    }

    query += ` WHERE job_uuid = ?`;
    params.push(jobUuid);

    const stmt = this.db.prepare(query);
    stmt.run(...params);

    recordAuditEvent(this.db, jobUuid, job.status, toState, triggeredBy, operatorId, metadata);

    return this.getByUuid(jobUuid)!;
  }

  /**
   * Reclaims zombie leases where worker hung or crashed without updating heartbeat.
   */
  reclaimStaleLeases(): QueueJobRecord[] {
    const selectStmt = this.db.prepare(`
      SELECT * FROM queue_jobs
      WHERE status IN ('PREPARING', 'RUNNING')
        AND lease_expires_at < datetime('now')
    `);
    const staleJobs = selectStmt.all() as unknown as QueueJobRecord[];

    const reclaimed: QueueJobRecord[] = [];
    for (const job of staleJobs) {
      if (job.retry_count < job.max_retries) {
        // Backoff: 2^retry_count * 30 seconds
        const backoffSec = Math.pow(2, job.retry_count) * 30;
        const nextAttempt = new Date(Date.now() + backoffSec * 1000).toISOString().replace('T', ' ').slice(0, 19);

        this.transition(job.job_uuid, CanonicalState.FAILED_RETRYABLE, 'SYSTEM', null, {
          notes: `Stale lease expired (worker: ${job.leased_by_worker})`,
          retryCountIncrement: true,
          nextAttemptAt: nextAttempt,
        });

        // Re-enqueue after marking retryable
        this.transition(job.job_uuid, CanonicalState.QUEUED, 'SYSTEM', null, {
          notes: `Re-enqueued for retry ${job.retry_count + 1}/${job.max_retries}`,
        });
      } else {
        // Retries exhausted
        this.transition(job.job_uuid, CanonicalState.ABORTED, 'SYSTEM', null, {
          notes: `Lease expired and max retries (${job.max_retries}) exhausted. Aborting.`,
        });
      }
      reclaimed.push(this.getByUuid(job.job_uuid)!);
    }

    return reclaimed;
  }

  /**
   * Cancels a job currently in QUEUED status.
   */
  cancelQueued(jobUuid: string, reason: string = 'Cancelled by applicant'): boolean {
    const job = this.getByUuid(jobUuid);
    if (!job || job.status !== CanonicalState.QUEUED) {
      return false;
    }
    this.transition(jobUuid, CanonicalState.ABORTED, 'SYSTEM', null, { notes: reason });
    return true;
  }

  /**
   * Emergency force unlock: aborts active stuck job and frees queue lock.
   */
  forceUnlock(jobUuid: string, adminId: number, reason: string): QueueJobRecord {
    const job = this.getByUuid(jobUuid);
    if (!job) {
      throw new Error(`Job not found: ${jobUuid}`);
    }
    return this.transition(jobUuid, CanonicalState.ABORTED, 'ADMIN', adminId, {
      notes: `Force unlocked: ${reason}`,
      command: '/force_unlock',
    });
  }

  getByUuid(jobUuid: string): QueueJobRecord | null {
    const stmt = this.db.prepare('SELECT * FROM queue_jobs WHERE job_uuid = ?');
    const row = stmt.get(jobUuid);
    return (row as unknown as QueueJobRecord) || null;
  }

  getActiveJob(): QueueJobRecord | null {
    const stmt = this.db.prepare(`
      SELECT * FROM queue_jobs
      WHERE status IN (
        'PREPARING', 'RUNNING', 'PAUSED_WAITING_VERIFICATION',
        'AWAITING_INPUT', 'SUBMISSION_UNCERTAIN', 'COMPLETING'
      )
      LIMIT 1
    `);
    const row = stmt.get();
    return (row as unknown as QueueJobRecord) || null;
  }

  listJobs(limit: number = 20, offset: number = 0): QueueJobRecord[] {
    const stmt = this.db.prepare('SELECT * FROM queue_jobs ORDER BY queue_id DESC LIMIT ? OFFSET ?');
    return stmt.all(limit, offset) as unknown as QueueJobRecord[];
  }

  countByStatus(): Record<string, number> {
    const stmt = this.db.prepare('SELECT status, COUNT(*) as count FROM queue_jobs GROUP BY status');
    const rows = stmt.all() as unknown as Array<{ status: string; count: number }>;
    const counts: Record<string, number> = {};
    for (const r of rows) {
      counts[r.status] = r.count;
    }
    return counts;
  }

  isQueuePaused(): boolean {
    const stmt = this.db.prepare("SELECT value FROM system_metadata WHERE key = 'queue_paused'");
    const row = stmt.get() as { value: string } | undefined;
    return row?.value === 'true';
  }

  setQueuePaused(paused: boolean): void {
    const stmt = this.db.prepare(`
      INSERT INTO system_metadata (key, value, updated_at)
      VALUES ('queue_paused', ?, CURRENT_TIMESTAMP)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = CURRENT_TIMESTAMP
    `);
    stmt.run(paused ? 'true' : 'false');
  }
}
