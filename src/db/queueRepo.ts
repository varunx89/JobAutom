import crypto from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import {
  CanonicalState,
  type QueueState,
  QUEUE_LOCKING_STATES,
  isTerminalState,
} from '../domain/states.ts';
import { assertValidTransition } from '../domain/transitions.ts';
import { recordAuditEvent } from './auditRepo.ts';

export type TriggerSource = 'SYSTEM' | 'WORKER' | 'ADMIN' | 'TIMEOUT';

export class ConflictError extends Error {
  readonly code = 'CONFLICT_ERROR';
  readonly jobUuid: string;
  readonly expectedStatus?: string;
  readonly actualStatus?: string;

  constructor(jobUuid: string, expectedStatus?: string, actualStatus?: string, message?: string) {
    super(
      message ||
        `State conflict for job ${jobUuid}: expected '${expectedStatus ?? 'unknown'}', actual '${actualStatus ?? 'unknown'}'`
    );
    this.name = 'ConflictError';
    this.jobUuid = jobUuid;
    this.expectedStatus = expectedStatus;
    this.actualStatus = actualStatus;
  }
}

export class StaleLeaseError extends Error {
  readonly code = 'STALE_LEASE_ERROR';
  readonly jobUuid: string;
  readonly expectedWorkerId?: string | null;
  readonly actualWorkerId?: string | null;
  readonly expectedLeaseEpoch?: number;
  readonly actualLeaseEpoch?: number;

  constructor(
    jobUuid: string,
    expectedWorkerId?: string | null,
    actualWorkerId?: string | null,
    expectedLeaseEpoch?: number,
    actualLeaseEpoch?: number,
    message?: string
  ) {
    super(
      message ||
        `Stale lease for job ${jobUuid}: expected worker=${expectedWorkerId ?? 'any'} epoch=${expectedLeaseEpoch ?? 'any'}, actual worker=${actualWorkerId ?? 'none'} epoch=${actualLeaseEpoch ?? 'none'}`
    );
    this.name = 'StaleLeaseError';
    this.jobUuid = jobUuid;
    this.expectedWorkerId = expectedWorkerId;
    this.actualWorkerId = actualWorkerId;
    this.expectedLeaseEpoch = expectedLeaseEpoch;
    this.actualLeaseEpoch = actualLeaseEpoch;
  }
}

export interface EnqueueJobParams {
  jobUuid: string;
  telegramChatId: number;
  telegramMessageId: number;
  telegramUserId: number;
  telegramUsername?: string;
  ticketChatId?: number | null;
  ticketMessageId?: number | null;
  rawJobPostText?: string;
  replyTriggerText?: string;
  forwardOriginJson?: string | null;
  userInstructionsJson?: string;
  stagedAttachmentPath?: string | null;
  stagedAttachmentType?: 'PDF' | 'LATEX_ZIP' | null;
  dedupHash: string;
  forceReapply?: boolean;
  companyName: string;
  roleTitle: string;
  location?: string;
  applicationUrl?: string;
  channelType: string;
  canonicalPayloadJson: string;
  maxRetries?: number;
  createdAtMs?: number;
}

export interface QueueJobRecord {
  queue_id: number;
  job_uuid: string;
  short_code: string | null;
  created_at: string;
  created_at_ms: number;
  updated_at: string;
  status_updated_at: string;
  started_at: string | null;
  telegram_chat_id: number;
  telegram_message_id: number;
  telegram_user_id: number;
  telegram_username: string | null;
  ticket_chat_id: number | null;
  ticket_message_id: number | null;
  raw_job_post_text: string;
  reply_trigger_text: string | null;
  forward_origin_json: string | null;
  user_instructions_json: string;
  staged_attachment_path: string | null;
  staged_attachment_type: 'PDF' | 'LATEX_ZIP' | null;
  dedup_hash: string;
  force_reapply: boolean;
  company_name: string;
  role_title: string;
  location: string | null;
  application_url: string | null;
  channel_type: string;
  canonical_payload_json: string;
  status: QueueState;
  leased_by_worker: string | null;
  lease_epoch: number;
  worker_pid: number | null;
  lease_acquired_at: string | null;
  lease_expires_at: string | null;
  heartbeat_at: string | null;
  retry_count: number;
  max_retries: number;
  next_attempt_at: string | null;
  workspace_dir: string | null;
  archive_path: string | null;
  archive_sha256: string | null;
  solver_chat_id: number | null;
  solver_message_id: number | null;
  checkpoint_id: string | null;
  approval_nonce_hash: string | null;
  approval_expires_at: string | null;
  approved_by: number | null;
  approved_at: string | null;
  resolved_by_admin_id: number | null;
  resolved_by_admin_username: string | null;
  resolution_command: string | null;
  resolution_notes: string | null;
  resolved_at: string | null;
  submission_intent_at: string | null;
  submission_confirmed_at: string | null;
  submission_boundary_mode: string | null;
  reminder_2h_sent_at: string | null;
  reminder_6h_sent_at: string | null;
  reminder_12h_sent_at: string | null;
  error_reason: string | null;
}

export interface EnqueueJobResult {
  ok: boolean;
  success: boolean;
  job?: QueueJobRecord;
  duplicateOf?: QueueJobRecord;
  queuePosition?: number;
}

export interface TransitionPatch {
  notes?: string;
  command?: string;
  adminUsername?: string;
  workspaceDir?: string;
  archivePath?: string;
  archiveSha256?: string;
  ticketChatId?: number | null;
  ticketMessageId?: number | null;
  stagedAttachmentPath?: string | null;
  stagedAttachmentType?: 'PDF' | 'LATEX_ZIP' | null;
  solverChatId?: number | null;
  solverMessageId?: number | null;
  checkpointId?: string | null;
  approvalNonceHash?: string | null;
  approvalExpiresAt?: string | null;
  approvedBy?: number | null;
  approvedAt?: string | null;
  submissionIntent?: boolean;
  submissionIntentAt?: string | null;
  submissionConfirmed?: boolean;
  submissionConfirmedAt?: string | null;
  submissionBoundaryMode?: string | null;
  retryCountIncrement?: boolean;
  nextAttemptAt?: string | null;
  errorReason?: string | null;
  reminder2hSentAt?: string | null;
  reminder6hSentAt?: string | null;
  reminder12hSentAt?: string | null;
}

export interface TransitionParams {
  jobUuid: string;
  fromStatus?: QueueState;
  toStatus: QueueState;
  actor: TriggerSource;
  operatorId?: number | null;
  reason?: string;
  expectedLeaseEpoch?: number;
  expectedWorkerId?: string;
  patch?: TransitionPatch;
}

export interface RecordFailureParams {
  jobUuid: string;
  actor?: TriggerSource;
  reason: string;
  expectedLeaseEpoch?: number;
  expectedWorkerId?: string;
  maxRetriesOverride?: number;
  backoffBaseSec?: number;
}

export interface SetCheckpointParams {
  jobUuid: string;
  checkpointId: string;
  approvalNonceHash?: string | null;
  approvalExpiresAt?: string | null;
  solverChatId?: number | null;
  solverMessageId?: number | null;
  expectedLeaseEpoch?: number;
  expectedWorkerId?: string;
  notes?: string;
}

export interface AuthorizeSubmissionParams {
  jobUuid: string;
  checkpointId: string;
  approvalNonceHash?: string | null;
  approvedBy: number;
  adminUsername?: string;
  submissionBoundaryMode?: string;
  solverMessageId?: number | null;
  nowIso?: string;
  expectedLeaseEpoch?: number;
}

export interface ConfirmSubmissionParams {
  jobUuid: string;
  actor?: TriggerSource;
  confirmedBy?: number | null;
  archiveSha256?: string | null;
  candidateFingerprint?: string;
  notes?: string;
  expectedLeaseEpoch?: number;
  expectedWorkerId?: string;
}

export interface MarkSubmissionUncertainParams {
  jobUuid: string;
  actor?: TriggerSource;
  reason: string;
  expectedLeaseEpoch?: number;
  expectedWorkerId?: string;
}

export type UncertainOutcome =
  | 'confirmed_submitted'
  | 'confirmed_not_submitted'
  | 'SUBMITTED'
  | 'NOT_SUBMITTED';

export interface ResolveUncertainParams {
  jobUuid: string;
  outcome: UncertainOutcome;
  adminId: number;
  adminUsername?: string;
  notes?: string;
  candidateFingerprint?: string;
  archiveSha256?: string | null;
  command?: string;
  retryIfPossible?: boolean;
  incrementRetry?: boolean;
  bypassRetryCap?: boolean;
}

export interface CancelJobParams {
  jobUuid: string;
  reason?: string;
  operatorId?: number | null;
  actor?: TriggerSource;
  allowActive?: boolean;
}

export interface CancelJobResult {
  cancelled: boolean;
  job: QueueJobRecord | null;
  orphanPid: number | null;
}

export type ForceUnlockResult = QueueJobRecord & {
  unlocked: boolean;
  job: QueueJobRecord;
  orphanPid: number | null;
};

export interface BootRecoveryResult {
  reclaimedJobs: QueueJobRecord[];
  uncertainJobs: QueueJobRecord[];
  resumablePaused: QueueJobRecord[];
  resumableAwaitingInput: QueueJobRecord[];
  resumableCompleting: QueueJobRecord[];
  orphanPids: number[];
}

export interface HumanWaitEscalation {
  job: QueueJobRecord;
  dueTier: '2h' | '6h' | '12h' | '24h';
  elapsedMs: number;
}

export function parseSqliteTimestampMs(ts: string): number {
  if (!ts || typeof ts !== 'string') return 0;
  const trimmed = ts.trim();
  if (!trimmed) return 0;
  let normalized = trimmed;
  if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(\.\d+)?$/.test(trimmed)) {
    normalized = `${trimmed.replace(' ', 'T')}Z`;
  } else if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:?\d{2})$/i.test(trimmed)) {
    normalized = trimmed.replace(' ', 'T');
  }
  const parsed = Date.parse(normalized);
  return Number.isNaN(parsed) ? 0 : parsed;
}

function isUniqueConstraintError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const e = err as { errcode?: number; code?: string; message?: string };
  if (e.errcode === 2067 || e.errcode === 1555) return true;
  if (typeof e.message === 'string' && e.message.includes('UNIQUE constraint failed')) return true;
  return false;
}

function mapJobRow(row: Record<string, unknown>): QueueJobRecord {
  return {
    ...(row as unknown as QueueJobRecord),
    short_code: typeof row.short_code === 'string' && row.short_code.trim() ? row.short_code.trim() : null,
    created_at_ms: Number(row.created_at_ms ?? 0),
    force_reapply: Boolean(row.force_reapply),
    lease_epoch: Number(row.lease_epoch ?? 0),
    retry_count: Number(row.retry_count ?? 0),
    max_retries: Number(row.max_retries ?? 2),
  };
}

export class QueueRepository {
  private db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.db = db;
  }

  private withImmediateTx<T>(fn: () => T): T {
    this.db.exec('BEGIN IMMEDIATE;');
    try {
      const result = fn();
      this.db.exec('COMMIT;');
      return result;
    } catch (err) {
      try {
        this.db.exec('ROLLBACK;');
      } catch {
        // ignore rollback error
      }
      throw err;
    }
  }

  private _getByUuidInTx(jobUuid: string): QueueJobRecord | null {
    const row = this.db
      .prepare('SELECT * FROM queue_jobs WHERE job_uuid = ?')
      .get(jobUuid) as Record<string, unknown> | undefined;
    return row ? mapJobRow(row) : null;
  }

  private _isQueuePausedInTx(): boolean {
    const row = this.db
      .prepare("SELECT value FROM system_metadata WHERE key = 'queue_paused'")
      .get() as { value: string } | undefined;
    return row?.value === 'true';
  }

  private _getQueuePositionInTx(jobUuid: string): number {
    const job = this._getByUuidInTx(jobUuid);
    if (!job || job.status !== CanonicalState.QUEUED) return 0;

    const res = this.db
      .prepare(`
        SELECT COUNT(*) as pos FROM queue_jobs
        WHERE status = 'QUEUED'
          AND (created_at_ms < ? OR (created_at_ms = ? AND queue_id <= ?))
      `)
      .get(job.created_at_ms, job.created_at_ms, job.queue_id) as { pos: number };
    return Number(res.pos);
  }

  private _insertSubmissionLedgerInTx(
    job: QueueJobRecord,
    confirmedBy: number | null,
    archiveSha256: string | null = null,
    candidateFingerprint: string = ''
  ): void {
    this.db
      .prepare(`
        INSERT OR IGNORE INTO submission_ledger (
          job_uuid, dedup_hash, canonical_url, company_name, role_title,
          candidate_fingerprint, submission_confirmed_at, confirmed_by, archive_sha256
        ) VALUES (?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP, ?, ?)
      `)
      .run(
        job.job_uuid,
        job.dedup_hash,
        job.application_url,
        job.company_name,
        job.role_title,
        candidateFingerprint,
        confirmedBy,
        archiveSha256 ?? job.archive_sha256
      );
  }

  private _transitionInTx(params: TransitionParams): QueueJobRecord {
    const {
      jobUuid,
      fromStatus,
      toStatus,
      actor,
      operatorId = null,
      reason,
      expectedLeaseEpoch,
      expectedWorkerId,
      patch = {},
    } = params;

    const job = this._getByUuidInTx(jobUuid);
    if (!job) {
      throw new Error(`Cannot transition non-existent job: ${jobUuid}`);
    }

    if (expectedWorkerId !== undefined && job.leased_by_worker !== expectedWorkerId) {
      throw new StaleLeaseError(
        jobUuid,
        expectedWorkerId,
        job.leased_by_worker,
        expectedLeaseEpoch,
        job.lease_epoch
      );
    }

    if (
      expectedLeaseEpoch !== undefined &&
      (job.leased_by_worker === null || job.lease_epoch !== expectedLeaseEpoch)
    ) {
      throw new StaleLeaseError(
        jobUuid,
        expectedWorkerId,
        job.leased_by_worker,
        expectedLeaseEpoch,
        job.lease_epoch
      );
    }

    if (fromStatus !== undefined && job.status !== fromStatus) {
      throw new ConflictError(jobUuid, fromStatus, job.status);
    }

    assertValidTransition(job.status, toStatus, jobUuid);

    const setClauses: string[] = [
      'status = ?',
      'updated_at = CURRENT_TIMESTAMP',
      'status_updated_at = CURRENT_TIMESTAMP',
    ];
    const values: (string | number | null)[] = [toStatus];

    if (patch.workspaceDir !== undefined) {
      setClauses.push('workspace_dir = ?');
      values.push(patch.workspaceDir);
    }
    if (patch.archivePath !== undefined) {
      setClauses.push('archive_path = ?');
      values.push(patch.archivePath);
    }
    if (patch.archiveSha256 !== undefined) {
      setClauses.push('archive_sha256 = ?');
      values.push(patch.archiveSha256);
    }
    if (patch.ticketChatId !== undefined) {
      setClauses.push('ticket_chat_id = ?');
      values.push(patch.ticketChatId);
    }
    if (patch.ticketMessageId !== undefined) {
      setClauses.push('ticket_message_id = ?');
      values.push(patch.ticketMessageId);
    }
    if (patch.stagedAttachmentPath !== undefined) {
      setClauses.push('staged_attachment_path = ?');
      values.push(patch.stagedAttachmentPath);
    }
    if (patch.stagedAttachmentType !== undefined) {
      setClauses.push('staged_attachment_type = ?');
      values.push(patch.stagedAttachmentType);
    }
    if (patch.solverChatId !== undefined) {
      setClauses.push('solver_chat_id = ?');
      values.push(patch.solverChatId);
    }
    if (patch.solverMessageId !== undefined) {
      setClauses.push('solver_message_id = ?');
      values.push(patch.solverMessageId);
    }
    if (patch.checkpointId !== undefined) {
      setClauses.push('checkpoint_id = ?');
      values.push(patch.checkpointId);
    }
    if (patch.approvalNonceHash !== undefined) {
      setClauses.push('approval_nonce_hash = ?');
      values.push(patch.approvalNonceHash);
    }
    if (patch.approvalExpiresAt !== undefined) {
      setClauses.push('approval_expires_at = ?');
      values.push(patch.approvalExpiresAt);
    }
    if (patch.approvedBy !== undefined) {
      setClauses.push('approved_by = ?');
      values.push(patch.approvedBy);
    }
    if (patch.approvedAt !== undefined) {
      setClauses.push('approved_at = ?');
      values.push(patch.approvedAt);
    }

    const commandVal = patch.resolutionCommand ?? patch.command;
    if (commandVal !== undefined) {
      setClauses.push('resolution_command = ?');
      values.push(commandVal);
    }

    const notesVal = patch.resolutionNotes ?? patch.notes ?? reason;
    if (notesVal !== undefined) {
      setClauses.push('resolution_notes = ?');
      values.push(notesVal);
    }

    if (operatorId !== null && operatorId !== undefined) {
      setClauses.push('resolved_by_admin_id = ?', 'resolved_at = CURRENT_TIMESTAMP');
      values.push(operatorId);
    }
    if (patch.adminUsername !== undefined) {
      setClauses.push('resolved_by_admin_username = ?');
      values.push(patch.adminUsername);
    }

    if (patch.submissionIntent) {
      setClauses.push('submission_intent_at = CURRENT_TIMESTAMP');
    } else if (patch.submissionIntentAt !== undefined) {
      setClauses.push('submission_intent_at = ?');
      values.push(patch.submissionIntentAt);
    }

    if (patch.submissionConfirmed) {
      setClauses.push('submission_confirmed_at = CURRENT_TIMESTAMP');
    } else if (patch.submissionConfirmedAt !== undefined) {
      setClauses.push('submission_confirmed_at = ?');
      values.push(patch.submissionConfirmedAt);
    }

    if (patch.submissionBoundaryMode !== undefined) {
      setClauses.push('submission_boundary_mode = ?');
      values.push(patch.submissionBoundaryMode);
    }

    if (patch.retryCountIncrement) {
      setClauses.push('retry_count = retry_count + 1');
    }

    if (patch.nextAttemptAt !== undefined) {
      setClauses.push('next_attempt_at = ?');
      values.push(patch.nextAttemptAt);
    }

    const errReasonVal = patch.errorReason !== undefined ? patch.errorReason : (toStatus === CanonicalState.ABORTED || toStatus === CanonicalState.FAILED_RETRYABLE || toStatus === CanonicalState.SUBMISSION_UNCERTAIN ? reason : undefined);
    if (errReasonVal !== undefined) {
      setClauses.push('error_reason = ?');
      values.push(errReasonVal);
    }

    if (patch.reminder2hSentAt !== undefined) {
      setClauses.push('reminder_2h_sent_at = ?');
      values.push(patch.reminder2hSentAt);
    }
    if (patch.reminder6hSentAt !== undefined) {
      setClauses.push('reminder_6h_sent_at = ?');
      values.push(patch.reminder6hSentAt);
    }
    if (patch.reminder12hSentAt !== undefined) {
      setClauses.push('reminder_12h_sent_at = ?');
      values.push(patch.reminder12hSentAt);
    }

    // Clear lease ownership on QUEUED, SUBMISSION_UNCERTAIN, and terminal states
    if (
      toStatus === CanonicalState.QUEUED ||
      toStatus === CanonicalState.SUBMISSION_UNCERTAIN ||
      isTerminalState(toStatus)
    ) {
      setClauses.push(
        'leased_by_worker = NULL',
        'lease_acquired_at = NULL',
        'lease_expires_at = NULL',
        'worker_pid = NULL'
      );
    } else if (
      (job.status === CanonicalState.AWAITING_INPUT ||
        job.status === CanonicalState.PAUSED_WAITING_VERIFICATION) &&
      (toStatus === CanonicalState.RUNNING ||
        toStatus === CanonicalState.PREPARING ||
        toStatus === CanonicalState.SUBMITTING)
    ) {
      // Refresh worker lease window when resuming from human-wait so reclaimStaleLeases never kills a resumed turn
      setClauses.push(
        "lease_expires_at = CASE WHEN leased_by_worker IS NOT NULL THEN datetime('now', '+900 seconds') ELSE lease_expires_at END",
        'heartbeat_at = CURRENT_TIMESTAMP'
      );
    }

    const whereClauses: string[] = ['job_uuid = ?', 'status = ?'];
    values.push(jobUuid, job.status);

    if (expectedLeaseEpoch !== undefined) {
      whereClauses.push('lease_epoch = ?');
      whereClauses.push('leased_by_worker IS NOT NULL');
      values.push(expectedLeaseEpoch);
    }
    if (expectedWorkerId !== undefined) {
      whereClauses.push('leased_by_worker = ?');
      values.push(expectedWorkerId);
    }

    const sql = `UPDATE queue_jobs SET ${setClauses.join(', ')} WHERE ${whereClauses.join(' AND ')}`;
    const updateRes = this.db.prepare(sql).run(...values);
    if (Number(updateRes.changes) === 0) {
      throw new ConflictError(jobUuid, job.status, 'concurrent_change', 'CAS transition updated 0 rows');
    }

    const auditData: Record<string, unknown> = {
      ...patch,
      ...(reason ? { reason } : {}),
    };
    recordAuditEvent(this.db, jobUuid, job.status, toStatus, actor, operatorId, auditData);

    return this._getByUuidInTx(jobUuid)!;
  }

  private _recordFailureAndScheduleRetryInTx(
    job: QueueJobRecord,
    params: {
      actor: TriggerSource;
      reason: string;
      expectedLeaseEpoch?: number;
      expectedWorkerId?: string;
      maxRetriesOverride?: number;
      backoffBaseSec?: number;
    }
  ): QueueJobRecord {
    const isAlreadyFailedRetryable = job.status === CanonicalState.FAILED_RETRYABLE;
    if (
      job.status !== CanonicalState.PREPARING &&
      job.status !== CanonicalState.RUNNING &&
      !isAlreadyFailedRetryable
    ) {
      throw new ConflictError(
        job.job_uuid,
        `${CanonicalState.PREPARING}|${CanonicalState.RUNNING}|${CanonicalState.FAILED_RETRYABLE}`,
        job.status,
        `recordFailureAndScheduleRetry only valid in PREPARING, RUNNING, or FAILED_RETRYABLE, got '${job.status}'`
      );
    }

    const priorRetryCount = job.retry_count;
    const effectiveMaxRetries = params.maxRetriesOverride ?? job.max_retries;

    // Step 1: PREPARING|RUNNING -> FAILED_RETRYABLE (skip if already in FAILED_RETRYABLE)
    const failedJob = isAlreadyFailedRetryable
      ? job
      : this._transitionInTx({
          jobUuid: job.job_uuid,
          fromStatus: job.status,
          toStatus: CanonicalState.FAILED_RETRYABLE,
          actor: params.actor,
          reason: params.reason,
          expectedLeaseEpoch: params.expectedLeaseEpoch,
          expectedWorkerId: params.expectedWorkerId,
          patch: {
            retryCountIncrement: true,
            errorReason: params.reason,
            notes: params.reason,
          },
        });

    // Step 2 (same TX): immediately resolve FAILED_RETRYABLE -> QUEUED or ABORTED so no job is stranded
    if (priorRetryCount < effectiveMaxRetries) {
      const baseSec = params.backoffBaseSec ?? 30;
      const backoffSec = Math.pow(2, priorRetryCount) * baseSec;
      const nextAttemptRow = this.db
        .prepare("SELECT datetime('now', '+' || ? || ' seconds') as ts")
        .get(backoffSec) as { ts: string };

      const retryNumber = priorRetryCount + 1;
      return this._transitionInTx({
        jobUuid: failedJob.job_uuid,
        fromStatus: CanonicalState.FAILED_RETRYABLE,
        toStatus: CanonicalState.QUEUED,
        actor: 'SYSTEM',
        reason: `Scheduled retry ${retryNumber}/${effectiveMaxRetries} after ${backoffSec}s backoff`,
        expectedLeaseEpoch: isAlreadyFailedRetryable ? params.expectedLeaseEpoch : undefined,
        expectedWorkerId: isAlreadyFailedRetryable ? params.expectedWorkerId : undefined,
        patch: {
          ...(isAlreadyFailedRetryable ? { retryCountIncrement: true, errorReason: params.reason } : {}),
          nextAttemptAt: nextAttemptRow.ts,
          notes: `Re-enqueued for retry ${retryNumber}/${effectiveMaxRetries}`,
        },
      });
    }

    return this._transitionInTx({
      jobUuid: failedJob.job_uuid,
      fromStatus: CanonicalState.FAILED_RETRYABLE,
      toStatus: CanonicalState.ABORTED,
      actor: 'SYSTEM',
      reason: `Max retries (${effectiveMaxRetries}) exhausted: ${params.reason}`,
      expectedLeaseEpoch: isAlreadyFailedRetryable ? params.expectedLeaseEpoch : undefined,
      expectedWorkerId: isAlreadyFailedRetryable ? params.expectedWorkerId : undefined,
      patch: {
        errorReason: params.reason,
        notes: `Max retries (${effectiveMaxRetries}) exhausted. Aborting.`,
      },
    });
  }

  private _markSubmissionUncertainInTx(
    job: QueueJobRecord,
    params: {
      actor: TriggerSource;
      reason: string;
      expectedLeaseEpoch?: number;
      expectedWorkerId?: string;
    }
  ): QueueJobRecord {
    return this._transitionInTx({
      jobUuid: job.job_uuid,
      fromStatus: CanonicalState.SUBMITTING,
      toStatus: CanonicalState.SUBMISSION_UNCERTAIN,
      actor: params.actor,
      reason: params.reason,
      expectedLeaseEpoch: params.expectedLeaseEpoch,
      expectedWorkerId: params.expectedWorkerId,
      patch: {
        errorReason: params.reason,
        notes: params.reason,
      },
    });
  }

  /**
   * Enqueues a validated job payload atomically.
   * Handles SQLITE_CONSTRAINT_UNIQUE cleanly without throwing raw errors.
   */
  enqueue(params: EnqueueJobParams): EnqueueJobResult {
    return this.withImmediateTx(() => {
      const createdAtMs = params.createdAtMs ?? Date.now();
      const forceReapply = Boolean(params.forceReapply);

      if (!forceReapply) {
        const existing = this.db
          .prepare(`
            SELECT * FROM queue_jobs
            WHERE dedup_hash = ?
              AND status NOT IN ('ABORTED', 'REJECTED')
              AND force_reapply = 0
            ORDER BY queue_id DESC
            LIMIT 1
          `)
          .get(params.dedupHash) as Record<string, unknown> | undefined;

        if (existing) {
          return {
            ok: false,
            success: false,
            duplicateOf: mapJobRow(existing),
          };
        }
      }

      const shortCode = this._allocateNextShortCodeInTx();

      try {
        this.db
          .prepare(`
            INSERT INTO queue_jobs (
              job_uuid, short_code, created_at_ms, telegram_chat_id, telegram_message_id, telegram_user_id,
              telegram_username, ticket_chat_id, ticket_message_id, raw_job_post_text,
              reply_trigger_text, forward_origin_json, user_instructions_json,
              staged_attachment_path, staged_attachment_type, dedup_hash, force_reapply,
              company_name, role_title, location, application_url, channel_type,
              canonical_payload_json, status, max_retries
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'QUEUED', ?)
          `)
          .run(
            params.jobUuid,
            shortCode,
            createdAtMs,
            params.telegramChatId,
            params.telegramMessageId,
            params.telegramUserId,
            params.telegramUsername ?? null,
            params.ticketChatId ?? null,
            params.ticketMessageId ?? null,
            params.rawJobPostText ?? '',
            params.replyTriggerText ?? null,
            params.forwardOriginJson ?? null,
            params.userInstructionsJson ?? '{}',
            params.stagedAttachmentPath ?? null,
            params.stagedAttachmentType ?? null,
            params.dedupHash,
            forceReapply ? 1 : 0,
            params.companyName,
            params.roleTitle,
            params.location ?? null,
            params.applicationUrl ?? null,
            params.channelType,
            params.canonicalPayloadJson,
            params.maxRetries ?? 2
          );
      } catch (err) {
        if (isUniqueConstraintError(err)) {
          const collided = this.db
            .prepare(`
              SELECT * FROM queue_jobs
              WHERE dedup_hash = ?
                AND status NOT IN ('ABORTED', 'REJECTED')
                AND force_reapply = 0
              ORDER BY queue_id DESC
              LIMIT 1
            `)
            .get(params.dedupHash) as Record<string, unknown> | undefined;

          if (collided) {
            return {
              ok: false,
              success: false,
              duplicateOf: mapJobRow(collided),
            };
          }
        }
        throw err;
      }

      recordAuditEvent(this.db, params.jobUuid, null, CanonicalState.QUEUED, 'SYSTEM', params.telegramUserId, {
        origin: 'telegram_applyit',
        company: params.companyName,
        role: params.roleTitle,
        ...(forceReapply ? { force_reapply_event: true } : {}),
      });

      const job = this._getByUuidInTx(params.jobUuid)!;
      const queuePosition = this._getQueuePositionInTx(job.job_uuid);

      return {
        ok: true,
        success: true,
        job,
        queuePosition,
      };
    });
  }

  /**
   * Calculates deterministic FIFO position among currently QUEUED items.
   */
  getQueuePosition(jobUuid: string): number {
    return this._getQueuePositionInTx(jobUuid);
  }

  /**
   * Atomic FIFO Dequeue with strict Concurrency = 1 and lease_epoch fencing.
   */
  dequeueNext(
    workerInstanceId: string,
    leaseDurationSec: number = 900,
    workerPid: number | null = null
  ): QueueJobRecord | null {
    return this.withImmediateTx(() => {
      if (this._isQueuePausedInTx()) {
        return null;
      }

      const lockingStates = Array.from(QUEUE_LOCKING_STATES);
      const placeholders = lockingStates.map(() => '?').join(', ');
      const lockingRow = this.db
        .prepare(`SELECT COUNT(*) as count FROM queue_jobs WHERE status IN (${placeholders})`)
        .get(...lockingStates) as { count: number };

      if (Number(lockingRow.count) > 0) {
        return null;
      }

      const candidateRow = this.db
        .prepare(`
          SELECT * FROM queue_jobs
          WHERE status = 'QUEUED'
            AND (next_attempt_at IS NULL OR next_attempt_at <= datetime('now'))
          ORDER BY created_at_ms ASC, queue_id ASC
          LIMIT 1
        `)
        .get() as Record<string, unknown> | undefined;

      if (!candidateRow) {
        return null;
      }

      const candidate = mapJobRow(candidateRow);
      const newEpoch = candidate.lease_epoch + 1;

      const updateRes = this.db
        .prepare(`
          UPDATE queue_jobs
          SET status = 'PREPARING',
              status_updated_at = CURRENT_TIMESTAMP,
              started_at = COALESCE(started_at, CURRENT_TIMESTAMP),
              leased_by_worker = ?,
              lease_epoch = ?,
              worker_pid = ?,
              lease_acquired_at = CURRENT_TIMESTAMP,
              lease_expires_at = datetime(CURRENT_TIMESTAMP, '+' || ? || ' seconds'),
              heartbeat_at = CURRENT_TIMESTAMP,
              updated_at = CURRENT_TIMESTAMP
          WHERE job_uuid = ? AND status = 'QUEUED'
        `)
        .run(workerInstanceId, newEpoch, workerPid, leaseDurationSec, candidate.job_uuid);

      if (Number(updateRes.changes) === 0) {
        return null;
      }

      recordAuditEvent(this.db, candidate.job_uuid, CanonicalState.QUEUED, CanonicalState.PREPARING, 'WORKER', null, {
        leased_by: workerInstanceId,
        lease_duration_sec: leaseDurationSec,
        lease_epoch: newEpoch,
        worker_pid: workerPid,
      });

      return this._getByUuidInTx(candidate.job_uuid);
    });
  }

  /**
   * Refreshes worker heartbeat and extends lease expiry with optional lease_epoch fencing.
   */
  heartbeat(
    jobUuid: string,
    workerInstanceId: string,
    extendSec: number = 900,
    expectedLeaseEpoch?: number
  ): boolean {
    let sql = `
      UPDATE queue_jobs
      SET heartbeat_at = CURRENT_TIMESTAMP,
          lease_expires_at = datetime(CURRENT_TIMESTAMP, '+' || ? || ' seconds'),
          updated_at = CURRENT_TIMESTAMP
      WHERE job_uuid = ?
        AND leased_by_worker = ?
        AND status IN ('PREPARING', 'RUNNING', 'SUBMITTING', 'COMPLETING')
    `;
    const args: (string | number)[] = [extendSec, jobUuid, workerInstanceId];

    if (expectedLeaseEpoch !== undefined) {
      sql += ' AND lease_epoch = ?';
      args.push(expectedLeaseEpoch);
    }

    const res = this.db.prepare(sql).run(...args);
    return Number(res.changes) > 0;
  }

  /**
   * Transitions job state inside an atomic BEGIN IMMEDIATE transaction with CAS and fencing.
   * Supports both object-style TransitionParams and legacy 5-argument positional signature.
   */
  transition(params: TransitionParams): QueueJobRecord;
  transition(
    jobUuid: string,
    toState: QueueState,
    triggeredBy: TriggerSource,
    operatorId?: number | null,
    metadata?: TransitionPatch
  ): QueueJobRecord;
  transition(
    jobUuidOrParams: string | TransitionParams,
    toState?: QueueState,
    triggeredBy?: TriggerSource,
    operatorId: number | null = null,
    metadata: TransitionPatch = {}
  ): QueueJobRecord {
    const params: TransitionParams =
      typeof jobUuidOrParams === 'string'
        ? {
            jobUuid: jobUuidOrParams,
            toStatus: toState!,
            actor: triggeredBy!,
            operatorId,
            patch: metadata,
          }
        : jobUuidOrParams;

    return this.withImmediateTx(() => this._transitionInTx(params));
  }

  /**
   * Atomically transitions PREPARING|RUNNING -> FAILED_RETRYABLE -> (QUEUED with backoff | ABORTED).
   * Guarantees zero jobs are ever stranded in FAILED_RETRYABLE.
   */
  recordFailureAndScheduleRetry(params: RecordFailureParams): QueueJobRecord {
    return this.withImmediateTx(() => {
      const job = this._getByUuidInTx(params.jobUuid);
      if (!job) {
        throw new Error(`Cannot record failure for non-existent job: ${params.jobUuid}`);
      }
      return this._recordFailureAndScheduleRetryInTx(job, {
        actor: params.actor ?? 'SYSTEM',
        reason: params.reason,
        expectedLeaseEpoch: params.expectedLeaseEpoch,
        expectedWorkerId: params.expectedWorkerId,
        maxRetriesOverride: params.maxRetriesOverride,
        backoffBaseSec: params.backoffBaseSec,
      });
    });
  }

  /**
   * Transitions RUNNING -> PAUSED_WAITING_VERIFICATION with checkpoint metadata & one-time nonce hash.
   */
  setCheckpoint(params: SetCheckpointParams): QueueJobRecord {
    return this.withImmediateTx(() =>
      this._transitionInTx({
        jobUuid: params.jobUuid,
        fromStatus: CanonicalState.RUNNING,
        toStatus: CanonicalState.PAUSED_WAITING_VERIFICATION,
        actor: 'WORKER',
        reason: params.notes,
        expectedLeaseEpoch: params.expectedLeaseEpoch,
        expectedWorkerId: params.expectedWorkerId,
        patch: {
          checkpointId: params.checkpointId,
          approvalNonceHash: params.approvalNonceHash ?? null,
          approvalExpiresAt: params.approvalExpiresAt ?? null,
          solverChatId: params.solverChatId ?? null,
          solverMessageId: params.solverMessageId ?? null,
          reminder2hSentAt: null,
          reminder6hSentAt: null,
          reminder12hSentAt: null,
        },
      })
    );
  }

  /**
   * Atomically verifies checkpoint, expiry, and single-use approval nonce,
   * consumes the nonce, records durable submission_intent_at, and transitions to SUBMITTING.
   */
  authorizeAndStartSubmission(params: AuthorizeSubmissionParams): QueueJobRecord {
    return this.withImmediateTx(() => {
      const job = this._getByUuidInTx(params.jobUuid);
      if (!job) {
        throw new Error(`Job not found: ${params.jobUuid}`);
      }

      if (params.expectedLeaseEpoch !== undefined && job.lease_epoch !== params.expectedLeaseEpoch) {
        throw new StaleLeaseError(
          job.job_uuid,
          undefined,
          job.leased_by_worker,
          params.expectedLeaseEpoch,
          job.lease_epoch
        );
      }

      if (job.status !== CanonicalState.PAUSED_WAITING_VERIFICATION) {
        throw new ConflictError(
          job.job_uuid,
          CanonicalState.PAUSED_WAITING_VERIFICATION,
          job.status,
          `Cannot authorize submission while job is in state '${job.status}'`
        );
      }

      if (job.approved_at !== null || job.submission_intent_at !== null) {
        throw new ConflictError(
          job.job_uuid,
          'UNAPPROVED',
          'ALREADY_APPROVED',
          `Submission already authorized for job ${job.job_uuid}`
        );
      }

      if (!params.checkpointId || job.checkpoint_id !== params.checkpointId) {
        throw new ConflictError(
          job.job_uuid,
          job.checkpoint_id ?? 'NONE',
          params.checkpointId,
          `Checkpoint mismatch for job ${job.job_uuid}`
        );
      }

      if (params.nowIso !== undefined) {
        const nowMs = parseSqliteTimestampMs(params.nowIso);
        if (nowMs <= 0) {
          throw new ConflictError(
            job.job_uuid,
            'VALID_TIMESTAMP',
            'INVALID_NOW_TIMESTAMP',
            `Invalid nowIso timestamp for job ${job.job_uuid}`
          );
        }
      }

      if (job.approval_expires_at !== null) {
        const expiresMs = parseSqliteTimestampMs(job.approval_expires_at);
        if (expiresMs <= 0) {
          throw new ConflictError(
            job.job_uuid,
            'VALID_EXPIRY',
            'INVALID_EXPIRY_TIMESTAMP',
            `Invalid approval_expires_at timestamp for job ${job.job_uuid}`
          );
        }
        const nowMs = params.nowIso !== undefined ? parseSqliteTimestampMs(params.nowIso) : Date.now();
        if (nowMs > expiresMs) {
          throw new ConflictError(
            job.job_uuid,
            'UNEXPIRED_CHECKPOINT',
            'EXPIRED',
            `Approval checkpoint expired for job ${job.job_uuid}`
          );
        }
      }

      if (job.approval_nonce_hash !== null) {
        if (!params.approvalNonceHash) {
          throw new ConflictError(
            job.job_uuid,
            'VALID_NONCE',
            'MISSING_NONCE',
            `Approval nonce required for job ${job.job_uuid}`
          );
        }
        const expectedBuf = Buffer.from(job.approval_nonce_hash, 'utf8');
        const actualBuf = Buffer.from(params.approvalNonceHash, 'utf8');
        if (expectedBuf.length !== actualBuf.length || !crypto.timingSafeEqual(expectedBuf, actualBuf)) {
          throw new ConflictError(
            job.job_uuid,
            'VALID_NONCE',
            'INVALID_NONCE',
            `Invalid approval nonce for job ${job.job_uuid}`
          );
        }
      } else if (params.approvalNonceHash) {
        throw new ConflictError(
          job.job_uuid,
          'ACTIVE_NONCE',
          'CONSUMED_OR_UNSET',
          `Approval nonce already consumed or not set for job ${job.job_uuid}`
        );
      }

      const nowSql = this.db.prepare('SELECT CURRENT_TIMESTAMP as ts').get() as { ts: string };

      return this._transitionInTx({
        jobUuid: job.job_uuid,
        fromStatus: CanonicalState.PAUSED_WAITING_VERIFICATION,
        toStatus: CanonicalState.SUBMITTING,
        actor: 'ADMIN',
        operatorId: params.approvedBy,
        reason: `Submission authorized at checkpoint ${params.checkpointId}`,
        patch: {
          approvalNonceHash: null,
          approvedBy: params.approvedBy,
          approvedAt: nowSql.ts,
          submissionIntent: true,
          submissionBoundaryMode: params.submissionBoundaryMode ?? 'enforced_token',
          solverMessageId: params.solverMessageId ?? job.solver_message_id,
          adminUsername: params.adminUsername ?? job.resolved_by_admin_username ?? undefined,
          command: '/done',
        },
      });
    });
  }

  /**
   * Transitions SUBMITTING -> COMPLETING and atomically records confirmed submission in submission_ledger.
   */
  confirmSubmissionResult(params: ConfirmSubmissionParams): QueueJobRecord {
    return this.withImmediateTx(() => {
      const updated = this._transitionInTx({
        jobUuid: params.jobUuid,
        fromStatus: CanonicalState.SUBMITTING,
        toStatus: CanonicalState.COMPLETING,
        actor: params.actor ?? 'WORKER',
        reason: params.notes,
        expectedLeaseEpoch: params.expectedLeaseEpoch,
        expectedWorkerId: params.expectedWorkerId,
        patch: {
          submissionConfirmed: true,
          notes: params.notes,
        },
      });

      this._insertSubmissionLedgerInTx(
        updated,
        params.confirmedBy ?? updated.approved_by ?? updated.resolved_by_admin_id ?? null,
        params.archiveSha256 ?? null,
        params.candidateFingerprint ?? ''
      );

      return updated;
    });
  }

  /**
   * Transitions SUBMITTING -> SUBMISSION_UNCERTAIN, clears lease, and writes audit log.
   */
  markSubmissionUncertain(params: MarkSubmissionUncertainParams): QueueJobRecord {
    return this.withImmediateTx(() => {
      const job = this._getByUuidInTx(params.jobUuid);
      if (!job) {
        throw new Error(`Job not found: ${params.jobUuid}`);
      }
      return this._markSubmissionUncertainInTx(job, {
        actor: params.actor ?? 'WORKER',
        reason: params.reason,
        expectedLeaseEpoch: params.expectedLeaseEpoch,
        expectedWorkerId: params.expectedWorkerId,
      });
    });
  }

  /**
   * Resolves a SUBMISSION_UNCERTAIN job via explicit human verification:
   * - 'confirmed_submitted' | 'SUBMITTED' -> COMPLETING + submission_confirmed_at + submission_ledger
   * - 'confirmed_not_submitted' | 'NOT_SUBMITTED' ->
   *     when retryIfPossible && (bypassRetryCap || retry_count < max_retries): FAILED_RETRYABLE -> QUEUED
   *     otherwise -> ABORTED
   */
  resolveUncertainOutcome(params: ResolveUncertainParams): QueueJobRecord {
    return this.withImmediateTx(() => {
      const isSubmitted =
        params.outcome === 'confirmed_submitted' || params.outcome === 'SUBMITTED';

      if (isSubmitted) {
        const updated = this._transitionInTx({
          jobUuid: params.jobUuid,
          fromStatus: CanonicalState.SUBMISSION_UNCERTAIN,
          toStatus: CanonicalState.COMPLETING,
          actor: 'ADMIN',
          operatorId: params.adminId,
          reason: params.notes ?? 'Admin confirmed external submission succeeded',
          patch: {
            command: params.command ?? '/confirm_submitted',
            adminUsername: params.adminUsername,
            submissionConfirmed: true,
            notes: params.notes ?? 'Admin confirmed external submission succeeded',
          },
        });

        this._insertSubmissionLedgerInTx(
          updated,
          params.adminId,
          params.archiveSha256 ?? null,
          params.candidateFingerprint ?? ''
        );

        return updated;
      }

      const currentJob = this._getByUuidInTx(params.jobUuid);
      if (!currentJob) {
        throw new Error(`Job not found: ${params.jobUuid}`);
      }

      const canRetry =
        Boolean(params.retryIfPossible) &&
        (Boolean(params.bypassRetryCap) || currentJob.retry_count < currentJob.max_retries);

      if (canRetry) {
        const diagNotes =
          params.notes?.trim() ||
          currentJob.error_reason ||
          'Admin confirmed external submission did not occur';

        const failedJob = this._transitionInTx({
          jobUuid: params.jobUuid,
          fromStatus: CanonicalState.SUBMISSION_UNCERTAIN,
          toStatus: CanonicalState.FAILED_RETRYABLE,
          actor: 'ADMIN',
          operatorId: params.adminId,
          reason: diagNotes,
          patch: {
            command: params.command ?? '/confirm_not_submitted',
            adminUsername: params.adminUsername,
            checkpointId: null,
            approvalNonceHash: null,
            approvalExpiresAt: null,
            approvedBy: null,
            approvedAt: null,
            submissionIntentAt: null,
            errorReason: diagNotes,
            notes: diagNotes,
          },
        });

        const nowRow = this.db
          .prepare("SELECT datetime('now') as ts")
          .get() as { ts: string };

        return this._transitionInTx({
          jobUuid: failedJob.job_uuid,
          fromStatus: CanonicalState.FAILED_RETRYABLE,
          toStatus: CanonicalState.QUEUED,
          actor: 'ADMIN',
          operatorId: params.adminId,
          reason: 'Re-queued after confirmed non-submission to resolve & retry first',
          patch: {
            ...(params.incrementRetry !== false ? { retryCountIncrement: true } : {}),
            nextAttemptAt: nowRow.ts,
            errorReason: diagNotes,
            notes: diagNotes,
          },
        });
      }

      return this._transitionInTx({
        jobUuid: params.jobUuid,
        fromStatus: CanonicalState.SUBMISSION_UNCERTAIN,
        toStatus: CanonicalState.ABORTED,
        actor: 'ADMIN',
        operatorId: params.adminId,
        reason: params.notes ?? 'Admin confirmed external submission did not occur',
        patch: {
          command: params.command ?? '/confirm_not_submitted',
          adminUsername: params.adminUsername,
          errorReason: params.notes ?? 'Confirmed not submitted',
          notes: params.notes ?? 'Admin confirmed external submission did not occur',
        },
      });
    });
  }

  /**
   * Cancels a job currently in QUEUED status using atomic CAS.
   */
  cancelQueued(
    jobUuid: string,
    reason: string = 'Cancelled by applicant',
    operatorId: number | null = null
  ): boolean {
    const res = this.cancelJob({
      jobUuid,
      reason,
      operatorId,
      actor: operatorId !== null ? 'ADMIN' : 'SYSTEM',
      allowActive: false,
    });
    return res.cancelled;
  }

  /**
   * Cancels a queued or active non-submitting job atomically, returning any prior worker PID.
   */
  cancelJob(params: CancelJobParams): CancelJobResult {
    return this.withImmediateTx(() => {
      const job = this._getByUuidInTx(params.jobUuid);
      if (!job) {
        return { cancelled: false, job: null, orphanPid: null };
      }

      if (
        isTerminalState(job.status) ||
        job.status === CanonicalState.SUBMITTING ||
        job.status === CanonicalState.SUBMISSION_UNCERTAIN
      ) {
        return { cancelled: false, job, orphanPid: null };
      }

      if (!params.allowActive && job.status !== CanonicalState.QUEUED) {
        return { cancelled: false, job, orphanPid: null };
      }

      const orphanPid = job.worker_pid ?? null;
      const reason = params.reason ?? 'Cancelled';
      const updated = this._transitionInTx({
        jobUuid: job.job_uuid,
        fromStatus: job.status,
        toStatus: CanonicalState.ABORTED,
        actor: params.actor ?? 'SYSTEM',
        operatorId: params.operatorId ?? null,
        reason,
        patch: {
          command: '/cancel',
          notes: reason,
          errorReason: reason,
        },
      });

      return { cancelled: true, job: updated, orphanPid };
    });
  }

  /**
   * Emergency force unlock: aborts stuck active job and frees queue lock.
   * Refuses SUBMITTING unless options.ackUncertain === true (then moves to SUBMISSION_UNCERTAIN).
   */
  forceUnlock(
    jobUuid: string,
    adminId: number,
    reason: string,
    options?: { ackUncertain?: boolean }
  ): ForceUnlockResult {
    return this.withImmediateTx(() => {
      const job = this._getByUuidInTx(jobUuid);
      if (!job) {
        throw new Error(`Job not found: ${jobUuid}`);
      }

      if (isTerminalState(job.status)) {
        throw new ConflictError(
          jobUuid,
          'NON_TERMINAL',
          job.status,
          `Cannot force-unlock terminal job in state '${job.status}'`
        );
      }

      const orphanPid = job.worker_pid ?? null;

      if (job.status === CanonicalState.SUBMITTING) {
        if (!options?.ackUncertain) {
          throw new ConflictError(
            jobUuid,
            'NON_SUBMITTING',
            job.status,
            'Cannot force-unlock a job in SUBMITTING state without ackUncertain: true; resolve submission uncertainty instead'
          );
        }

        const uncertainJob = this._transitionInTx({
          jobUuid,
          fromStatus: CanonicalState.SUBMITTING,
          toStatus: CanonicalState.SUBMISSION_UNCERTAIN,
          actor: 'ADMIN',
          operatorId: adminId,
          reason: `Force unlocked from SUBMITTING: ${reason}`,
          patch: {
            command: '/force_unlock',
            notes: `Force unlocked from SUBMITTING to SUBMISSION_UNCERTAIN: ${reason}`,
            errorReason: reason,
          },
        });

        return {
          ...uncertainJob,
          unlocked: true,
          job: uncertainJob,
          orphanPid,
        };
      }

      const abortedJob = this._transitionInTx({
        jobUuid,
        fromStatus: job.status,
        toStatus: CanonicalState.ABORTED,
        actor: 'ADMIN',
        operatorId: adminId,
        reason: `Force unlocked: ${reason}`,
        patch: {
          command: '/force_unlock',
          notes: `Force unlocked: ${reason}`,
          errorReason: reason,
        },
      });

      return {
        ...abortedJob,
        unlocked: true,
        job: abortedJob,
        orphanPid,
      };
    });
  }

  /**
   * Reclaims expired worker leases across PREPARING, RUNNING, and SUBMITTING.
   */
  reclaimStaleLeases(): QueueJobRecord[] {
    return this.withImmediateTx(() => {
      const reclaimed: QueueJobRecord[] = [];

      const staleExecutionRows = this.db
        .prepare(`
          SELECT * FROM queue_jobs
          WHERE status IN ('PREPARING', 'RUNNING')
            AND lease_expires_at IS NOT NULL
            AND lease_expires_at < datetime('now')
        `)
        .all() as Array<Record<string, unknown>>;

      for (const row of staleExecutionRows) {
        const job = mapJobRow(row);
        const updated = this._recordFailureAndScheduleRetryInTx(job, {
          actor: 'SYSTEM',
          reason: `Stale lease expired (worker: ${job.leased_by_worker ?? 'unknown'})`,
        });
        reclaimed.push(updated);
      }

      const staleSubmittingRows = this.db
        .prepare(`
          SELECT * FROM queue_jobs
          WHERE status = 'SUBMITTING'
            AND lease_expires_at IS NOT NULL
            AND lease_expires_at < datetime('now')
        `)
        .all() as Array<Record<string, unknown>>;

      for (const row of staleSubmittingRows) {
        const job = mapJobRow(row);
        const updated = this._markSubmissionUncertainInTx(job, {
          actor: 'SYSTEM',
          reason: `SUBMITTING lease expired (worker: ${job.leased_by_worker ?? 'unknown'})`,
        });
        reclaimed.push(updated);
      }

      const strandedRetryableRows = this.db
        .prepare(`
          SELECT * FROM queue_jobs
          WHERE status = 'FAILED_RETRYABLE'
          ORDER BY queue_id ASC
        `)
        .all() as Array<Record<string, unknown>>;

      for (const row of strandedRetryableRows) {
        const job = mapJobRow(row);
        const updated = this._recordFailureAndScheduleRetryInTx(job, {
          actor: 'SYSTEM',
          reason: job.error_reason || 'Recovered pre-existing FAILED_RETRYABLE row',
        });
        reclaimed.push(updated);
      }

      return reclaimed;
    });
  }

  /**
   * Startup crash recovery & orphan reconciliation:
   * - Reclaims expired or orphaned PREPARING/RUNNING jobs (never leaving FAILED_RETRYABLE stranded)
   * - Sweeps any pre-existing FAILED_RETRYABLE rows (e.g., from migrated v1 DBs)
   * - Moves crashed/orphaned SUBMITTING jobs to SUBMISSION_UNCERTAIN (never auto-retried)
   * - Collects prior worker_pids for orphan termination
   * - Returns surviving PAUSED_WAITING_VERIFICATION, AWAITING_INPUT, COMPLETING, and SUBMISSION_UNCERTAIN jobs
   */
  reclaimStaleAndRecoverOnBoot(
    workerInstanceId: string,
    graceMs: number = 0,
    isPidAlive?: (pid: number) => boolean
  ): BootRecoveryResult {
    return this.withImmediateTx(() => {
      const reclaimedJobs: QueueJobRecord[] = [];
      const orphanPids: number[] = [];
      const nowMs = Date.now();

      const shouldReclaimOnBoot = (job: QueueJobRecord): boolean => {
        if (job.status === CanonicalState.SUBMITTING) {
          return true;
        }
        if (job.lease_expires_at && parseSqliteTimestampMs(job.lease_expires_at) < nowMs) {
          return true;
        }
        if (job.worker_pid === null || !isPidAlive) {
          return true;
        }
        if (!isPidAlive(job.worker_pid)) {
          return true;
        }
        // Process is alive and verified by liveness probe; respect grace window if provided
        const hbMs =
          [job.heartbeat_at, job.lease_acquired_at, job.updated_at]
            .map((ts) => (ts ? parseSqliteTimestampMs(ts) : 0))
            .find((ms) => ms > 0) ?? 0;
        return graceMs > 0 && nowMs - hbMs > graceMs;
      };

      const execRows = this.db
        .prepare(`
          SELECT * FROM queue_jobs
          WHERE status IN ('PREPARING', 'RUNNING')
          ORDER BY queue_id ASC
        `)
        .all() as Array<Record<string, unknown>>;

      for (const row of execRows) {
        const job = mapJobRow(row);
        if (!shouldReclaimOnBoot(job)) continue;

        if (job.worker_pid !== null && !orphanPids.includes(job.worker_pid)) {
          orphanPids.push(job.worker_pid);
        }
        const updated = this._recordFailureAndScheduleRetryInTx(job, {
          actor: 'SYSTEM',
          reason: `Boot crash recovery (${workerInstanceId}) reclaimed orphaned ${job.status} job`,
        });
        reclaimedJobs.push(updated);
      }

      const submittingRows = this.db
        .prepare(`
          SELECT * FROM queue_jobs
          WHERE status = 'SUBMITTING'
          ORDER BY queue_id ASC
        `)
        .all() as Array<Record<string, unknown>>;

      for (const row of submittingRows) {
        const job = mapJobRow(row);
        if (!shouldReclaimOnBoot(job)) continue;

        if (job.worker_pid !== null && !orphanPids.includes(job.worker_pid)) {
          orphanPids.push(job.worker_pid);
        }
        const updated = this._markSubmissionUncertainInTx(job, {
          actor: 'SYSTEM',
          reason: `Boot crash recovery (${workerInstanceId}) detected interrupted SUBMITTING state`,
        });
        reclaimedJobs.push(updated);
      }

      const strandedRetryableRows = this.db
        .prepare(`
          SELECT * FROM queue_jobs
          WHERE status = 'FAILED_RETRYABLE'
          ORDER BY queue_id ASC
        `)
        .all() as Array<Record<string, unknown>>;

      for (const row of strandedRetryableRows) {
        const job = mapJobRow(row);
        if (job.worker_pid !== null && !orphanPids.includes(job.worker_pid)) {
          orphanPids.push(job.worker_pid);
        }
        const updated = this._recordFailureAndScheduleRetryInTx(job, {
          actor: 'SYSTEM',
          reason: job.error_reason || `Boot crash recovery (${workerInstanceId}) swept pre-existing FAILED_RETRYABLE job`,
        });
        reclaimedJobs.push(updated);
      }

      const fetchByStatus = (status: QueueState): QueueJobRecord[] =>
        (
          this.db
            .prepare('SELECT * FROM queue_jobs WHERE status = ? ORDER BY created_at_ms ASC, queue_id ASC')
            .all(status) as Array<Record<string, unknown>>
        ).map(mapJobRow);

      return {
        reclaimedJobs,
        uncertainJobs: fetchByStatus(CanonicalState.SUBMISSION_UNCERTAIN),
        resumablePaused: fetchByStatus(CanonicalState.PAUSED_WAITING_VERIFICATION),
        resumableAwaitingInput: fetchByStatus(CanonicalState.AWAITING_INPUT),
        resumableCompleting: fetchByStatus(CanonicalState.COMPLETING),
        orphanPids,
      };
    });
  }

  /**
   * Returns human-wait jobs (PAUSED_WAITING_VERIFICATION / AWAITING_INPUT) due for 2h/6h/12h/24h escalation.
   */
  getPendingHumanWaitEscalations(nowMs: number = Date.now()): HumanWaitEscalation[] {
    if (!Number.isFinite(nowMs) || nowMs <= 0) {
      throw new RangeError(`nowMs must be a positive finite timestamp, received: ${nowMs}`);
    }

    const rows = this.db
      .prepare(`
        SELECT * FROM queue_jobs
        WHERE status IN ('PAUSED_WAITING_VERIFICATION', 'AWAITING_INPUT')
        ORDER BY created_at_ms ASC, queue_id ASC
      `)
      .all() as Array<Record<string, unknown>>;

    const H2 = 2 * 60 * 60 * 1000;
    const H6 = 6 * 60 * 60 * 1000;
    const H12 = 12 * 60 * 60 * 1000;
    const H24 = 24 * 60 * 60 * 1000;

    const escalations: HumanWaitEscalation[] = [];
    for (const row of rows) {
      const job = mapJobRow(row);
      const waitStartMs =
        [
          parseSqliteTimestampMs(job.status_updated_at),
          parseSqliteTimestampMs(job.updated_at),
          job.created_at_ms > 0 ? job.created_at_ms : 0,
          parseSqliteTimestampMs(job.created_at),
        ].find((ms) => ms > 0) ?? 0;

      if (waitStartMs <= 0) {
        // Fail safe: never silently bypass a human-wait job whose timestamps are all unparseable.
        escalations.push({ job, dueTier: '24h', elapsedMs: H24 });
        continue;
      }

      const elapsedMs = nowMs - waitStartMs;

      if (elapsedMs >= H24) {
        escalations.push({ job, dueTier: '24h', elapsedMs });
      } else if (elapsedMs >= H12 && !job.reminder_12h_sent_at) {
        escalations.push({ job, dueTier: '12h', elapsedMs });
      } else if (elapsedMs >= H6 && !job.reminder_6h_sent_at) {
        escalations.push({ job, dueTier: '6h', elapsedMs });
      } else if (elapsedMs >= H2 && !job.reminder_2h_sent_at) {
        escalations.push({ job, dueTier: '2h', elapsedMs });
      }
    }

    return escalations;
  }

  markReminderSent(jobUuid: string, tier: '2h' | '6h' | '12h'): boolean {
    const columnMap = {
      '2h': 'reminder_2h_sent_at',
      '6h': 'reminder_6h_sent_at',
      '12h': 'reminder_12h_sent_at',
    } as const;
    const col = columnMap[tier];
    const res = this.db
      .prepare(`UPDATE queue_jobs SET ${col} = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP WHERE job_uuid = ?`)
      .run(jobUuid);
    return Number(res.changes) > 0;
  }

  getByUuid(jobUuid: string): QueueJobRecord | null {
    return this._getByUuidInTx(jobUuid);
  }

  private _allocateNextShortCodeInTx(): string {
    const seqRow = this.db
      .prepare("SELECT value FROM system_metadata WHERE key = 'job_short_code_seq'")
      .get() as { value: string } | undefined;

    let current = seqRow ? Number.parseInt(seqRow.value, 10) : 1;
    if (!Number.isInteger(current) || current < 1 || current > 99) {
      current = 1;
    }

    // Skip any code currently held by an active (non-terminal) job when wrapping
    let candidate = current;
    for (let probe = 0; probe < 99; probe++) {
      const code = String(candidate).padStart(2, '0');
      const activeClash = this.db
        .prepare(
          "SELECT 1 FROM queue_jobs WHERE short_code = ? AND status NOT IN ('DONE', 'ABORTED', 'REJECTED') LIMIT 1"
        )
        .get(code);
      if (!activeClash) {
        const nextSeq = (candidate % 99) + 1;
        this.db
          .prepare(
            `INSERT INTO system_metadata (key, value, updated_at)
             VALUES ('job_short_code_seq', ?, CURRENT_TIMESTAMP)
             ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = CURRENT_TIMESTAMP`
          )
          .run(String(nextSeq));
        return code;
      }
      candidate = (candidate % 99) + 1;
    }

    const fallbackCode = String(current).padStart(2, '0');
    const nextSeq = (current % 99) + 1;
    this.db
      .prepare(
        `INSERT INTO system_metadata (key, value, updated_at)
         VALUES ('job_short_code_seq', ?, CURRENT_TIMESTAMP)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = CURRENT_TIMESTAMP`
      )
      .run(String(nextSeq));
    return fallbackCode;
  }

  /**
   * Resets the sequential 2-digit job code generator back to 01 (or `startAt`).
   */
  resetShortCodeSequence(startAt: number = 1): number {
    const cleanStart = Number.isInteger(startAt) && startAt >= 1 && startAt <= 99 ? startAt : 1;
    return this.withImmediateTx(() => {
      this.db
        .prepare(
          `INSERT INTO system_metadata (key, value, updated_at)
           VALUES ('job_short_code_seq', ?, CURRENT_TIMESTAMP)
           ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = CURRENT_TIMESTAMP`
        )
        .run(String(cleanStart));
      return cleanStart;
    });
  }

  /**
   * Returns all prior /resolve guidance notes issued by admins for a job (in chronological order),
   * surviving retries even if `resolution_notes` is later overwritten by an error reason.
   */
  getResolveGuidanceHistory(jobUuid: string): string[] {
    const rows = this.db
      .prepare(
        `SELECT event_data_json FROM audit_events
         WHERE job_uuid = ? AND triggered_by = 'ADMIN' AND to_state IN ('RUNNING', 'FAILED_RETRYABLE', 'QUEUED')
         ORDER BY event_id ASC`
      )
      .all(jobUuid) as Array<{ event_data_json: string | null }>;

    const guidanceList: string[] = [];
    for (const row of rows) {
      if (!row.event_data_json) continue;
      try {
        const data = JSON.parse(row.event_data_json) as Record<string, unknown>;
        if (data.command === '/resolve' && typeof data.notes === 'string' && data.notes.trim()) {
          guidanceList.push(data.notes.trim());
        }
      } catch {
        // ignore malformed audit JSON
      }
    }
    return guidanceList;
  }

  getByShortUuid(shortPrefix: string): QueueJobRecord | null {
    const trimmed = shortPrefix.trim();
    if (!trimmed) return null;

    // 1-2 digit short code lookup (#01, 01, 1) — only when not explicitly prefixed with #JOB-
    const shortCodeMatch = !/^#?JOB-/i.test(trimmed) ? trimmed.match(/^#?(\d{1,2})$/) : null;
    if (shortCodeMatch) {
      const code = shortCodeMatch[1].padStart(2, '0');
      const row = this.db
        .prepare(
          `SELECT * FROM queue_jobs
           WHERE short_code = ?
           ORDER BY CASE WHEN status IN ('DONE', 'ABORTED', 'REJECTED') THEN 1 ELSE 0 END ASC, queue_id DESC
           LIMIT 1`
        )
        .get(code) as Record<string, unknown> | undefined;
      if (row) return mapJobRow(row);
    }

    const clean = trimmed.replace(/^#?JOB-/i, '').trim();
    if (!clean) return null;

    const exact = this._getByUuidInTx(clean);
    if (exact) return exact;

    if (!/^[0-9a-f-]+$/i.test(clean)) {
      return null;
    }

    const escapedPrefix = clean.replace(/[\\%_]/g, '\\$&');
    const matches = this.db
      .prepare("SELECT * FROM queue_jobs WHERE job_uuid LIKE ? ESCAPE '\\' ORDER BY queue_id DESC LIMIT 2")
      .all(`${escapedPrefix}%`) as Array<Record<string, unknown>>;

    if (matches.length === 0) return null;
    if (matches.length > 1) {
      throw new ConflictError(clean, 'UNIQUE_PREFIX', 'AMBIGUOUS_PREFIX', `Ambiguous job prefix '${clean}'`);
    }
    return mapJobRow(matches[0]);
  }

  getActiveJob(): QueueJobRecord | null {
    const lockingStates = Array.from(QUEUE_LOCKING_STATES);
    const placeholders = lockingStates.map(() => '?').join(', ');
    const row = this.db
      .prepare(`SELECT * FROM queue_jobs WHERE status IN (${placeholders}) LIMIT 1`)
      .get(...lockingStates) as Record<string, unknown> | undefined;
    return row ? mapJobRow(row) : null;
  }

  listJobs(limit: number = 20, offset: number = 0): QueueJobRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM queue_jobs ORDER BY queue_id DESC LIMIT ? OFFSET ?')
      .all(limit, offset) as Array<Record<string, unknown>>;
    return rows.map(mapJobRow);
  }

  listJobsByStatus(status: QueueState, limit: number = 50, offset: number = 0): QueueJobRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM queue_jobs WHERE status = ? ORDER BY created_at_ms ASC, queue_id ASC LIMIT ? OFFSET ?')
      .all(status, limit, offset) as Array<Record<string, unknown>>;
    return rows.map(mapJobRow);
  }

  countByStatus(): Record<string, number> {
    const rows = this.db
      .prepare('SELECT status, COUNT(*) as count FROM queue_jobs GROUP BY status')
      .all() as unknown as Array<{ status: string; count: number }>;
    const counts: Record<string, number> = {};
    for (const r of rows) {
      counts[r.status] = Number(r.count);
    }
    return counts;
  }

  getSystemMetadata(key: string): string | null {
    const row = this.db
      .prepare('SELECT value FROM system_metadata WHERE key = ?')
      .get(key) as { value: string } | undefined;
    return row?.value ?? null;
  }

  setSystemMetadata(key: string, value: string): void {
    this.db
      .prepare(`
        INSERT INTO system_metadata (key, value, updated_at)
        VALUES (?, ?, CURRENT_TIMESTAMP)
        ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = CURRENT_TIMESTAMP
      `)
      .run(key, value);
  }

  isQueuePaused(): boolean {
    return this._isQueuePausedInTx();
  }

  setQueuePaused(paused: boolean): void {
    this.setSystemMetadata('queue_paused', paused ? 'true' : 'false');
  }
}
