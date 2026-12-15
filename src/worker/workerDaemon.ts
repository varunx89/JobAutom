import { spawn } from 'node:child_process';
import crypto, { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type { CanonicalJobPosting as JobPostingSchema, CandidateMasterProfile as ProfileSchema } from '../config/schemas.ts';
import type { AppConfig as AppConfigType } from '../config/types.ts';
import { recordAuditEvent } from '../db/auditRepo.ts';
import { ConflictError, parseSqliteTimestampMs, QueueRepository, StaleLeaseError, type QueueJobRecord } from '../db/queueRepo.ts';
import { computeProfileFingerprint, loadCandidateProfile, verifyFactualIntegrity } from '../domain/candidate.ts';
import { loadLearnedAnswers } from '../domain/learnedAnswers.ts';
import { sanitizeNameForFilename } from '../domain/payload.ts';
import { CanonicalState } from '../domain/states.ts';
import { AntigravityServerAdapter } from '../adapters/cli/antigravityServerAdapter.ts';
import { SubprocessAgyAdapter } from '../adapters/cli/agyAdapter.ts';
import { FakeAgyAdapter } from '../adapters/cli/fakeAgyAdapter.ts';
import { getProcessTreeRssMb, isPidAlive, terminateProcessTree } from '../adapters/cli/processTree.ts';
import type { AgySessionAdapter, AgySessionInstance, SubmissionBoundaryMode } from '../adapters/cli/types.ts';
import { ResourceTelemetryProvider } from '../adapters/telemetry/resourceTelemetry.ts';
import { ZipPackager, buildZipBuffer, type ArchiveResult } from '../archiver/zipPackager.ts';
import { scrubSecrets } from '../archiver/scrubber.ts';
import {
  escapeHtml,
  formatArchiveRetryAlertCard,
  formatAwaitingInputCard,
  formatCompletionCard,
  formatHumanWaitReminderCard,
  formatProgressCard,
  formatSolverCard,
  formatUncertainSubmissionCard,
  scrubCardSecrets,
} from '../telegram/cards.ts';
import { TelegramBotClient } from '../telegram/client.ts';
import type { SolverWorkerBridge } from '../telegram/solverService.ts';
import { EventStreamParser } from './eventStreamParser.ts';
import { scanAgentOutput } from './outputScanner.ts';
import { buildSystemPrompt } from './promptBuilder.ts';
import { WorkspaceManager, type WorkspacePaths } from './workspaceManager.ts';

const SUBMISSION_UNCERTAIN_REMINDER_INTERVAL_MS = 2 * 60 * 60 * 1000; // 2h

export interface ArchivePackager {
  packageAndVerifyArchive(
    job: QueueJobRecord,
    paths: WorkspacePaths,
    canonicalPayload: JobPostingSchema
  ): Promise<ArchiveResult>;
}

export interface WorkerDaemonOptions {
  primaryBotClient?: TelegramBotClient;
  solverBotClient?: TelegramBotClient;
  archivePackager?: ArchivePackager;
  telemetryProvider?: ResourceTelemetryProvider;
  candidateProfile?: ProfileSchema;
}

interface CheckpointTokenEntry {
  submitAuthToken: string;
  approvalNonceHash: string;
  consumed: boolean;
}

interface ActiveSession {
  job: QueueJobRecord;
  leaseEpoch: number;
  instance: AgySessionInstance;
  paths: WorkspacePaths;
  sessionNonce: string;
  conversationId?: string;
  resuming?: boolean;
  finalizing?: boolean;
  rssExceededSinceMs?: number;
  startTime: number;
  submitStartTime: number | null;
  humanWaitStartTime: number | null;
  completionReceived: boolean;
  submitting: boolean;
  securityAborted: boolean;
  progressStep: number;
  rssWatchdogTimer?: NodeJS.Timeout;
  closeStreams: () => void;
}

function isValidPngFile(filePath: string): boolean {
  try {
    if (!fs.existsSync(filePath)) return false;
    const stat = fs.statSync(filePath);
    if (stat.size <= 8) return false;
    const fd = fs.openSync(filePath, 'r');
    try {
      const header = Buffer.alloc(8);
      const bytesRead = fs.readSync(fd, header, 0, 8, 0);
      if (bytesRead < 8) return false;
      return (
        header[0] === 0x89 &&
        header[1] === 0x50 &&
        header[2] === 0x4e &&
        header[3] === 0x47 &&
        header[4] === 0x0d &&
        header[5] === 0x0a &&
        header[6] === 0x1a &&
        header[7] === 0x0a
      );
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return false;
  }
}

function deriveProgressStep(msg: string, prevStep: number): { step: number; percent: number } {
  const lower = msg.toLowerCase();
  if (lower.includes('checkpoint')) return { step: 4, percent: 80 };
  if (
    lower.includes('form') ||
    lower.includes('upload') ||
    lower.includes('browser') ||
    lower.includes('cdp') ||
    lower.includes('gmail') ||
    lower.includes('email') ||
    lower.includes('draft')
  ) {
    return { step: 3, percent: 60 };
  }
  if (lower.includes('resume') || lower.includes('tailor') || lower.includes('agenticleaf')) {
    return { step: 2, percent: 40 };
  }
  if (lower.includes('analyz') || lower.includes('job description')) {
    return { step: 1, percent: 20 };
  }
  const next = Math.min(4, Math.max(1, prevStep));
  return { step: next, percent: next * 20 };
}

export class WorkerDaemon implements SolverWorkerBridge {
  private db: DatabaseSync;
  private config: AppConfigType;
  private queueRepo: QueueRepository;
  private workspaceManager: WorkspaceManager;
  private cliAdapter: AgySessionAdapter;
  private primaryBotClient: TelegramBotClient;
  private solverBotClient: TelegramBotClient;
  private archivePackager: ArchivePackager;
  private telemetryProvider: ResourceTelemetryProvider;

  private isRunning: boolean = false;
  private stepping: boolean = false;
  private bootRecovered: boolean = false;
  private lastHeartbeatAtMs: number = 0;
  private lastTelemetryDeferLogAtMs: number = 0;
  private lastRemoteSyncAtMs: number = 0;
  private loopInterval?: NodeJS.Timeout;
  private reminderInterval?: NodeJS.Timeout;
  private activeSession?: ActiveSession;
  private candidateProfile?: ProfileSchema;

  private checkpointTokens: Map<string, CheckpointTokenEntry> = new Map();
  private bootAnnouncedJobs: Set<string> = new Set();
  private uncertainRemindersSentAt: Map<string, number> = new Map();
  private archiveRetryAlertedJobs: Set<string> = new Set();

  constructor(
    db: DatabaseSync,
    config: AppConfigType,
    cliAdapter?: AgySessionAdapter,
    solverOrSharedBotClient?: TelegramBotClient,
    primaryBotClientOrOptions?: TelegramBotClient | WorkerDaemonOptions,
    maybeOptions?: WorkerDaemonOptions
  ) {
    this.db = db;
    this.config = config;
    this.queueRepo = new QueueRepository(db);
    this.workspaceManager = new WorkspaceManager(config.paths.workspaceRoot);

    const isBotClient = (v: unknown): v is TelegramBotClient =>
      Boolean(v && typeof v === 'object' && typeof (v as TelegramBotClient).editMessageText === 'function');

    const explicitPrimary = isBotClient(primaryBotClientOrOptions) ? primaryBotClientOrOptions : undefined;
    const options: WorkerDaemonOptions =
      (!isBotClient(primaryBotClientOrOptions) ? primaryBotClientOrOptions : undefined) ?? maybeOptions ?? {};

    if (cliAdapter) {
      this.cliAdapter = cliAdapter;
    } else if (config.agy.launchAdapter === 'fake') {
      this.cliAdapter = new FakeAgyAdapter();
    } else if (config.agy.launchAdapter === 'desktop_server' || config.agy.launchAdapter === 'ipc') {
      this.cliAdapter = new AntigravityServerAdapter({
        daemonDir: config.agy.daemonDir,
        serverAddress: config.agy.serverAddress,
        csrfToken: config.agy.csrfToken,
        cascadeSource: config.agy.cascadeSource,
        projectId: config.agy.projectId,
        projectName: config.agy.projectName,
        pollIntervalMs: config.agy.pollIntervalMs,
      });
    } else {
      this.cliAdapter = new SubprocessAgyAdapter();
    }

    this.solverBotClient =
      solverOrSharedBotClient ??
      options.solverBotClient ??
      new TelegramBotClient(config.telegram.solverBotToken, undefined, {
        apiBaseUrl: config.telegram.apiBaseUrl,
      });

    this.primaryBotClient =
      explicitPrimary ??
      options.primaryBotClient ??
      (solverOrSharedBotClient && config.telegram.ingestionBotToken === config.telegram.solverBotToken
        ? solverOrSharedBotClient
        : new TelegramBotClient(config.telegram.ingestionBotToken, undefined, {
            apiBaseUrl: config.telegram.apiBaseUrl,
          }));

    this.archivePackager =
      options.archivePackager ?? new ZipPackager(this.db, this.config.paths.archiveDir);
    this.telemetryProvider =
      options.telemetryProvider ?? new ResourceTelemetryProvider(this.config.telemetry);
    this.candidateProfile = options.candidateProfile;
  }

  private ensureProfileLoaded(): ProfileSchema {
    if (!this.candidateProfile) {
      this.candidateProfile = loadCandidateProfile(this.config.paths.configDir);
    }
    return this.candidateProfile;
  }

  /**
   * Loads and validates the candidate profile. Fails closed if missing or invalid.
   */
  async loadProfile(): Promise<void> {
    this.candidateProfile = loadCandidateProfile(this.config.paths.configDir);
  }

  private getBoundaryMode(): SubmissionBoundaryMode {
    if (this.cliAdapter.submissionBoundaryMode) {
      return this.cliAdapter.submissionBoundaryMode;
    }
    if (this.cliAdapter instanceof FakeAgyAdapter || this.config.agy.launchAdapter === 'fake') {
      return 'unrestricted_agent';
    }
    return 'enforced_token';
  }

  /**
   * Performs one-time boot recovery: reclaims crashed/stale jobs, terminates orphan PIDs,
   * re-announces surviving PAUSED / AWAITING_INPUT / SUBMISSION_UNCERTAIN jobs to Solver,
   * and resumes any interrupted COMPLETING archival.
   */
  async recoverOnBoot(): Promise<void> {
    if (this.bootRecovered) return;
    this.bootRecovered = true;

    const recovery = this.queueRepo.reclaimStaleAndRecoverOnBoot(
      this.config.queue.workerInstanceId,
      0,
      isPidAlive
    );

    for (const pid of recovery.orphanPids) {
      await terminateProcessTree(pid, 'SIGKILL').catch(() => {});
    }

    if (this.cliAdapter.cancelConversation) {
      for (const job of recovery.reclaimedJobs) {
        const convFile = path.join(this.workspaceManager.getWorkspacePaths(job.job_uuid).agyDir, 'conversation_id');
        try {
          if (fs.existsSync(convFile)) {
            const convId = fs.readFileSync(convFile, 'utf8').trim();
            if (convId) {
              await this.cliAdapter.cancelConversation(convId).catch(() => {});
            }
          }
        } catch {
          // Best-effort cancellation
        }
      }
    }

    for (const job of recovery.reclaimedJobs) {
      await this.sendSolverMessage(
        `🔄 <b>Boot Crash Recovery:</b> Job <code>#JOB-${escapeHtml(job.job_uuid.slice(0, 8))}</code> (${escapeHtml(scrubCardSecrets(job.company_name))} — ${escapeHtml(scrubCardSecrets(job.role_title))}) reclaimed into <code>${escapeHtml(job.status)}</code>.`
      );
    }

    for (const job of recovery.uncertainJobs) {
      const key = `uncertain:${job.job_uuid}`;
      if (this.bootAnnouncedJobs.has(key)) continue;
      this.bootAnnouncedJobs.add(key);
      const card = formatUncertainSubmissionCard(
        job.job_uuid,
        job.company_name,
        job.role_title,
        job.error_reason ?? 'Worker restarted during submission phase'
      );
      await this.sendSolverCardMessage(card.text, card.keyboard);
      this.uncertainRemindersSentAt.set(job.job_uuid, Date.now());
    }

    for (const job of recovery.resumablePaused) {
      const key = `paused:${job.job_uuid}`;
      if (this.bootAnnouncedJobs.has(key)) continue;
      this.bootAnnouncedJobs.add(key);
      await this.reannouncePausedJob(job);
    }

    for (const job of recovery.resumableAwaitingInput) {
      const key = `awaiting:${job.job_uuid}`;
      if (this.bootAnnouncedJobs.has(key)) continue;
      this.bootAnnouncedJobs.add(key);
      await this.sendSolverMessage(
        `⏸️ <b>Recovered Awaiting Input:</b> Job <code>#JOB-${escapeHtml(job.job_uuid.slice(0, 8))}</code> (${escapeHtml(scrubCardSecrets(job.company_name))} — ${escapeHtml(scrubCardSecrets(job.role_title))}) is awaiting operator guidance. Reply with <code>/resolve #JOB-${escapeHtml(job.job_uuid.slice(0, 8))} &lt;instructions&gt;</code> or <code>/rejected</code>.`
      );
    }

    for (const job of recovery.resumableCompleting) {
      const paths = this.workspaceManager.getWorkspacePaths(job.job_uuid);
      await this.finalizeCompletingJob(job, paths, { notifySolverOnDone: true });
    }
  }

  private async finalizeCompletingJob(
    completingJob: QueueJobRecord,
    paths: WorkspacePaths,
    options?: { notifySolverOnDone?: boolean }
  ): Promise<boolean> {
    try {
      const canonicalPayload: JobPostingSchema = JSON.parse(completingJob.canonical_payload_json);
      const archiveResult = await this.archivePackager.packageAndVerifyArchive(
        completingJob,
        paths,
        canonicalPayload
      );

      this.workspaceManager.cleanupWorkspace(completingJob.job_uuid);
      await this.cleanupJobBrowserTabs(completingJob, paths, true);
      this.archiveRetryAlertedJobs.delete(completingJob.job_uuid);
      this.triggerRemoteSyncHook('completed');

      const targetChatId = completingJob.ticket_chat_id ?? completingJob.telegram_chat_id;
      const targetMsgId = completingJob.ticket_message_id;
      if (targetChatId && targetMsgId) {
        const doneCard = formatCompletionCard(
          completingJob.job_uuid,
          completingJob.company_name,
          completingJob.role_title,
          archiveResult.archiveFilename,
          archiveResult.archiveSha256,
          completingJob.short_code
        );
        await this.primaryBotClient.editMessageText(targetChatId, targetMsgId, doneCard).catch(() => {});
      }

      if (options?.notifySolverOnDone) {
        const tag = completingJob.short_code
          ? `<code>#${escapeHtml(completingJob.short_code)}</code> (<code>#JOB-${escapeHtml(completingJob.job_uuid.slice(0, 8))}</code>)`
          : `<code>#JOB-${escapeHtml(completingJob.job_uuid.slice(0, 8))}</code>`;
        await this.sendSolverMessage(
          `✅ <b>Application Finalized:</b> ${tag} (${escapeHtml(scrubCardSecrets(completingJob.company_name))}) archived to <code>${escapeHtml(archiveResult.archiveFilename)}</code> and marked <code>DONE</code>.`
        );
      }

      return true;
    } catch (err: any) {
      if (!this.archiveRetryAlertedJobs.has(completingJob.job_uuid)) {
        this.archiveRetryAlertedJobs.add(completingJob.job_uuid);
        const alert = formatArchiveRetryAlertCard(
          completingJob.job_uuid,
          completingJob.company_name,
          completingJob.role_title,
          err?.message ?? String(err)
        );
        await this.sendSolverCardMessage(alert.text, alert.keyboard);
      }
      return false;
    }
  }

  private async reannouncePausedJob(job: QueueJobRecord): Promise<void> {
    const paths = this.workspaceManager.getWorkspacePaths(job.job_uuid);
    let summary: Record<string, unknown> = {};
    try {
      if (fs.existsSync(paths.preSubmissionSummaryPath)) {
        summary = JSON.parse(fs.readFileSync(paths.preSubmissionSummaryPath, 'utf8'));
      }
    } catch {
      summary = {};
    }

    const { text, keyboard } = formatSolverCard(
      job.job_uuid,
      job.company_name,
      job.role_title,
      job.channel_type,
      job.application_url ?? undefined,
      summary,
      job.checkpoint_id ?? undefined
    );

    const chatId = job.solver_chat_id ?? this.config.telegram.solverChatId;
    if (!chatId) return;

    let sentMessageId: number | null = null;
    try {
      if (isValidPngFile(paths.verificationScreenshotPath)) {
        const photoBuf = fs.readFileSync(paths.verificationScreenshotPath);
        const msg = await this.solverBotClient.sendPhoto(chatId, photoBuf, text, undefined, keyboard);
        sentMessageId = msg?.message_id ?? null;
      } else {
        const msg = await this.solverBotClient.sendMessage(chatId, text, undefined, keyboard);
        sentMessageId = msg?.message_id ?? null;
      }
    } catch {
      try {
        const msg = await this.solverBotClient.sendMessage(chatId, text, undefined, keyboard);
        sentMessageId = msg?.message_id ?? null;
      } catch {
        // Best-effort
      }
    }

    if (sentMessageId !== null) {
      try {
        this.db
          .prepare('UPDATE queue_jobs SET solver_message_id = ?, solver_chat_id = ? WHERE job_uuid = ?')
          .run(sentMessageId, chatId, job.job_uuid);
      } catch {
        // Best-effort
      }
    }
  }

  /**
   * Starts the persistent execution loop.
   */
  start(pollIntervalMs: number = 2000): void {
    if (this.isRunning) return;
    this.ensureProfileLoaded();
    this.isRunning = true;

    this.step().catch((err) => console.error('[worker] Loop step error:', err));
    this.loopInterval = setInterval(() => {
      this.step().catch((err) => console.error('[worker] Loop step error:', err));
    }, pollIntervalMs);

    this.reminderInterval = setInterval(() => {
      this.checkHumanWaitReminders().catch((err) =>
        console.error('[worker] Reminder check error:', err)
      );
    }, 60_000);
  }

  /**
   * Stops the execution loop gracefully and terminates any active subprocess tree.
   */
  async stop(): Promise<void> {
    this.isRunning = false;
    if (this.loopInterval) {
      clearInterval(this.loopInterval);
      this.loopInterval = undefined;
    }
    if (this.reminderInterval) {
      clearInterval(this.reminderInterval);
      this.reminderInterval = undefined;
    }
    if (this.activeSession) {
      await this.terminateActiveSession(this.activeSession.job.job_uuid, this.activeSession.instance.pid ?? null, 'SIGTERM');
    }
  }

  /**
   * Single iteration of worker loop:
   * 1. Boot recovery (once) + continuous stale lease reclamation + orphan process kill
   * 2. Durable 2h/6h/12h/24h human-wait escalations & SUBMISSION_UNCERTAIN reminders
   * 3. Active session monitoring (heartbeat throttled, active-only sessionTimeoutSec, submitTimeoutSec)
   * 4. Telemetry pre-flight check + FIFO dequeue
   */
  async step(): Promise<void> {
    if (this.stepping) return;
    this.stepping = true;
    try {
      await this.recoverOnBoot();

      // Reclaim any leases that expired while running
      const staleCandidates = this.db
        .prepare(`
          SELECT job_uuid, worker_pid FROM queue_jobs
          WHERE status IN ('PREPARING', 'RUNNING', 'SUBMITTING')
            AND lease_expires_at IS NOT NULL
            AND lease_expires_at < datetime('now')
        `)
        .all() as Array<{ job_uuid: string; worker_pid: number | null }>;

      if (staleCandidates.length > 0) {
        const reclaimed = this.queueRepo.reclaimStaleLeases();
        for (const candidate of staleCandidates) {
          if (candidate.worker_pid) {
            await terminateProcessTree(candidate.worker_pid, 'SIGKILL').catch(() => {});
          }
        }
        for (const rJob of reclaimed) {
          await this.sendSolverMessage(
            `⚠️ <b>Stale Lease Reclaimed:</b> Job <code>#JOB-${escapeHtml(rJob.job_uuid.slice(0, 8))}</code> (${escapeHtml(scrubCardSecrets(rJob.company_name))}) moved to <code>${escapeHtml(rJob.status)}</code>.`
          );
        }
      }

      // Evaluate DB-backed human wait escalations (2h/6h/12h/24h) and SUBMISSION_UNCERTAIN reminders
      await this.checkHumanWaitReminders();

      // Monitor active session if one exists
      if (this.activeSession) {
        await this.monitorActiveSession();
        return;
      }

      // Recover any orphaned SUBMITTING job without waiting 15m for lease expiration
      const submittingRow = this.db
        .prepare("SELECT * FROM queue_jobs WHERE status = 'SUBMITTING' ORDER BY queue_id ASC LIMIT 1")
        .get() as QueueJobRecord | undefined;
      if (submittingRow) {
        const intentMs = submittingRow.submission_intent_at
          ? parseSqliteTimestampMs(submittingRow.submission_intent_at)
          : parseSqliteTimestampMs(submittingRow.status_updated_at || submittingRow.updated_at);
        const submitElapsedSec = intentMs > 0 ? (Date.now() - intentMs) / 1000 : 0;
        const pidDead = Boolean(
          submittingRow.worker_pid &&
            submittingRow.worker_pid !== process.pid &&
            !isPidAlive(submittingRow.worker_pid)
        );
        if (pidDead || submitElapsedSec > this.config.agy.submitTimeoutSec) {
          const reason = pidDead
            ? `Submission process (PID ${submittingRow.worker_pid}) exited without completion signal`
            : `Orphaned SUBMITTING job exceeded submit timeout (${Math.round(submitElapsedSec)}s > ${this.config.agy.submitTimeoutSec}s)`;
          await this.handleSubmissionUncertain(submittingRow, reason);
          return;
        }
      }

      // Auto-finalize any job in COMPLETING (e.g. after /confirm_submitted on SUBMISSION_UNCERTAIN)
      const completingRow = this.db
        .prepare("SELECT * FROM queue_jobs WHERE status = 'COMPLETING' ORDER BY queue_id ASC LIMIT 1")
        .get() as QueueJobRecord | undefined;
      if (completingRow && !this.archiveRetryAlertedJobs.has(completingRow.job_uuid)) {
        const paths = this.workspaceManager.getWorkspacePaths(completingRow.job_uuid);
        await this.finalizeCompletingJob(completingRow, paths, { notifySolverOnDone: true });
        return;
      }

      // Pre-flight resource telemetry gate (TC-20)
      if (this.config.telemetry.provider !== 'disabled') {
        const metrics = await this.telemetryProvider.getMetrics();
        const overTemp =
          typeof metrics.temperatureCelsius === 'number' &&
          metrics.temperatureCelsius > this.config.telemetry.maxSocTempCelsius;
        const lowRam = metrics.freeRamMb < this.config.telemetry.minFreeRamMb;
        if (overTemp || lowRam) {
          const nowMs = Date.now();
          if (nowMs - this.lastTelemetryDeferLogAtMs >= 60_000) {
            this.lastTelemetryDeferLogAtMs = nowMs;
            console.warn(
              `[worker] Deferring dequeue due to resource gate: freeRam=${metrics.freeRamMb}MB (min=${this.config.telemetry.minFreeRamMb}MB), temp=${metrics.temperatureCelsius}`
            );
          }
          return;
        }
      }

      // Dequeue next eligible FIFO job with worker PID recorded
      const job = this.queueRepo.dequeueNext(
        this.config.queue.workerInstanceId,
        this.config.queue.leaseDurationSec,
        process.pid
      );
      if (!job) return;

      await this.executeJob(job);
    } finally {
      this.stepping = false;
    }
  }

  private maybeSendHeartbeat(session: ActiveSession): void {
    const intervalMs = Math.max(100, (this.config.queue.heartbeatIntervalSec ?? 15) * 1000);
    const now = Date.now();
    if (now - this.lastHeartbeatAtMs < intervalMs) return;
    this.lastHeartbeatAtMs = now;

    const ok = this.queueRepo.heartbeat(
      session.job.job_uuid,
      this.config.queue.workerInstanceId,
      this.config.queue.leaseDurationSec,
      session.leaseEpoch
    );
    if (!ok) {
      console.warn(`[worker] Heartbeat rejected (stale lease) for job ${session.job.job_uuid}`);
    }
  }

  private async monitorActiveSession(): Promise<void> {
    const session = this.activeSession;
    if (!session) return;
    const job = session.job;

    const currentJob = this.queueRepo.getByUuid(job.job_uuid);
    if (!currentJob) {
      await this.terminateActiveSession(job.job_uuid, session.instance.pid ?? null, 'SIGTERM');
      return;
    }

    // Fencing: if another worker/admin took over lease_epoch, step down cleanly
    if (
      currentJob.leased_by_worker !== null &&
      currentJob.leased_by_worker !== this.config.queue.workerInstanceId
    ) {
      await this.terminateActiveSession(job.job_uuid, session.instance.pid ?? null, 'SIGTERM');
      return;
    }

    const currentState = currentJob.status as CanonicalState;

    if (
      currentState === CanonicalState.ABORTED ||
      currentState === CanonicalState.REJECTED ||
      currentState === CanonicalState.DONE ||
      currentState === CanonicalState.SUBMISSION_UNCERTAIN
    ) {
      await this.terminateActiveSession(job.job_uuid, session.instance.pid ?? null, 'SIGTERM');
      return;
    }

    // Human-wait states: NO active sessionTimeoutSec, NO heartbeat
    if (
      currentState === CanonicalState.PAUSED_WAITING_VERIFICATION ||
      currentState === CanonicalState.AWAITING_INPUT
    ) {
      if (session.humanWaitStartTime === null) {
        session.humanWaitStartTime = Date.now();
      }
      return;
    }

    // SUBMITTING: heartbeat + submitTimeoutSec ONLY -> SUBMISSION_UNCERTAIN on timeout
    if (currentState === CanonicalState.SUBMITTING) {
      this.maybeSendHeartbeat(session);
      const intentStart =
        session.submitStartTime ??
        (currentJob.submission_intent_at
          ? Date.parse(currentJob.submission_intent_at.replace(' ', 'T') + 'Z')
          : session.startTime);
      const submitElapsedSec = (Date.now() - intentStart) / 1000;
      if (submitElapsedSec > this.config.agy.submitTimeoutSec) {
        await this.handleSubmissionUncertain(
          currentJob,
          `Submit timeout exceeded (${Math.round(submitElapsedSec)}s > ${this.config.agy.submitTimeoutSec}s)`
        );
      }
      return;
    }

    // PREPARING / RUNNING: heartbeat + active-agent sessionTimeoutSec
    if (currentState === CanonicalState.RUNNING || currentState === CanonicalState.PREPARING) {
      this.maybeSendHeartbeat(session);
      const elapsedSec = (Date.now() - session.startTime) / 1000;
      if (elapsedSec > this.config.agy.sessionTimeoutSec) {
        await this.handleSessionTimeout(currentJob);
        return;
      }

      if (!session.resuming && !session.finalizing && !session.instance.isAlive && !session.completionReceived) {
        await this.handleFatalError(currentJob, 'Subprocess exited without completion signal');
      }
      return;
    }

    if (currentState === CanonicalState.COMPLETING) {
      this.maybeSendHeartbeat(session);
      return;
    }

    await this.terminateActiveSession(job.job_uuid, session.instance.pid ?? null, 'SIGTERM');
  }

  /**
   * Durable DB-backed human wait escalation checks (2h/6h/12h reminders + 24h auto-abort)
   * and periodic SUBMISSION_UNCERTAIN reminders (which NEVER auto-abort).
   */
  private async checkHumanWaitReminders(): Promise<void> {
    const escalations = this.queueRepo.getPendingHumanWaitEscalations(Date.now());
    for (const { job, dueTier } of escalations) {
      if (dueTier === '24h') {
        if (this.activeSession && this.activeSession.job.job_uuid === job.job_uuid) {
          await this.terminateActiveSession(job.job_uuid, this.activeSession.instance.pid ?? null, 'SIGTERM');
        } else if (job.worker_pid) {
          await terminateProcessTree(job.worker_pid, 'SIGKILL').catch(() => {});
        }

        await this.archiveAbortedEvidence(job, 'Auto-aborted: human response not received within 24h');

        try {
          this.queueRepo.transition({
            jobUuid: job.job_uuid,
            fromStatus: job.status,
            toStatus: CanonicalState.ABORTED,
            actor: 'TIMEOUT',
            reason: 'Auto-aborted: human approval/input not received within 24h',
            patch: {
              errorReason: '24h human wait timeout exceeded',
              notes: 'Auto-aborted after 24h human wait escalation',
            },
          });
        } catch {
          // Concurrent admin action may have resolved it
        }

        this.workspaceManager.cleanupWorkspace(job.job_uuid);
        const msg = formatHumanWaitReminderCard(
          job.job_uuid,
          job.company_name,
          job.role_title,
          '24h',
          CanonicalState.ABORTED
        );
        await this.sendSolverMessage(msg);
      } else {
        const msg = formatHumanWaitReminderCard(
          job.job_uuid,
          job.company_name,
          job.role_title,
          dueTier,
          job.status
        );
        await this.sendSolverMessage(msg);
        this.queueRepo.markReminderSent(job.job_uuid, dueTier);
      }
    }

    // Periodic reminders for SUBMISSION_UNCERTAIN (never auto-abort)
    const uncertainRows = this.db
      .prepare("SELECT * FROM queue_jobs WHERE status = 'SUBMISSION_UNCERTAIN'")
      .all() as Array<Record<string, unknown>>;
    const now = Date.now();
    for (const row of uncertainRows) {
      const jobUuid = String(row.job_uuid);
      const updatedStr = String(row.status_updated_at || row.updated_at || '');
      const statusMs = Date.parse(updatedStr.includes('T') ? updatedStr : updatedStr.replace(' ', 'T') + 'Z');
      const lastSent = this.uncertainRemindersSentAt.get(jobUuid) ?? (Number.isFinite(statusMs) ? statusMs : now);
      if (now - lastSent >= SUBMISSION_UNCERTAIN_REMINDER_INTERVAL_MS) {
        this.uncertainRemindersSentAt.set(jobUuid, now);
        const card = formatUncertainSubmissionCard(
          jobUuid,
          String(row.company_name ?? 'Unknown'),
          String(row.role_title ?? 'Unknown'),
          String(row.error_reason ?? 'Outcome uncertain — awaiting administrator confirmation')
        );
        await this.sendSolverCardMessage(card.text, card.keyboard);
      }
    }
  }

  private async archiveAbortedEvidence(job: QueueJobRecord, reason: string): Promise<string | null> {
    const paths = this.workspaceManager.getWorkspacePaths(job.job_uuid);
    if (!fs.existsSync(paths.workspaceDir)) {
      return null;
    }

    const abortedDir = path.join(this.config.paths.archiveDir, 'aborted');
    if (!fs.existsSync(abortedDir)) {
      fs.mkdirSync(abortedDir, { recursive: true, mode: 0o700 });
    }

    const dateStr = new Date().toISOString().slice(0, 10);
    const companySlug = sanitizeNameForFilename(job.company_name);
    const roleSlug = sanitizeNameForFilename(job.role_title);
    const shortUuid = job.job_uuid.slice(0, 8);
    const evidenceName = `${dateStr}_${companySlug}_${roleSlug}_${shortUuid}_evidence.zip`;
    const evidencePath = path.join(abortedDir, evidenceName);

    const entries = new Map<string, Buffer>();
    entries.set(
      'abort_reason.json',
      Buffer.from(
        JSON.stringify(
          {
            job_uuid: job.job_uuid,
            company_name: job.company_name,
            role_title: job.role_title,
            prior_status: job.status,
            reason: scrubSecrets(reason),
            recorded_at: new Date().toISOString(),
          },
          null,
          2
        ),
        'utf8'
      )
    );

    const addIfPresent = (entryName: string, filePath: string, scrub: boolean) => {
      if (!fs.existsSync(filePath)) return;
      let buf = fs.readFileSync(filePath);
      if (scrub) {
        buf = Buffer.from(scrubSecrets(buf.toString('utf8')), 'utf8');
      }
      entries.set(entryName, buf);
    };

    addIfPresent('JD.md', paths.jdMarkdownPath, false);
    addIfPresent('input_JD.md', paths.inputJdPath, false);
    addIfPresent('logs/agy_stdout.log', paths.stdoutLogPath, true);
    addIfPresent('logs/agy_stderr.log', paths.stderrLogPath, true);
    addIfPresent('logs/event_trace.jsonl', paths.eventStreamLogPath, true);
    addIfPresent('screenshots/verification_fullpage.png', paths.verificationScreenshotPath, false);
    addIfPresent('data/pre_submission_summary.json', paths.preSubmissionSummaryPath, false);

    const zipBuf = buildZipBuffer(entries);
    const tmpPath = `${evidencePath}.tmp`;
    fs.writeFileSync(tmpPath, zipBuf, { mode: 0o600 });
    fs.renameSync(tmpPath, evidencePath);
    try {
      fs.chmodSync(evidencePath, 0o600);
    } catch {
      // ignore
    }

    return evidencePath;
  }

  private async executeJob(job: QueueJobRecord): Promise<void> {
    const workerId = this.config.queue.workerInstanceId;
    const leaseEpoch = job.lease_epoch;
    let streamsClosed = false;
    let stdoutStream: fs.WriteStream | undefined;
    let stderrStream: fs.WriteStream | undefined;
    let eventTraceStream: fs.WriteStream | undefined;

    const closeStreams = () => {
      if (streamsClosed) return;
      streamsClosed = true;
      for (const s of [stdoutStream, stderrStream, eventTraceStream]) {
        try {
          if (s && !s.destroyed) s.end();
        } catch {
          // ignore
        }
      }
    };

    try {
      let profile: ProfileSchema;
      try {
        profile = this.ensureProfileLoaded();
      } catch (err: any) {
        this.queueRepo.transition({
          jobUuid: job.job_uuid,
          fromStatus: CanonicalState.PREPARING,
          toStatus: CanonicalState.ABORTED,
          actor: 'SYSTEM',
          reason: `Candidate profile validation failed (fail closed): ${err?.message ?? err}`,
          expectedWorkerId: workerId,
          expectedLeaseEpoch: leaseEpoch,
          patch: { errorReason: `Candidate profile invalid/missing: ${err?.message ?? err}` },
        });
        return;
      }

      // Fail-closed strict submission boundary gate (MF-C-02)
      const boundaryMode = this.getBoundaryMode();
      if (this.config.agy.strictSubmissionBoundary && boundaryMode === 'unrestricted_agent') {
        const reason =
          'SUBMISSION_BOUNDARY_UNENFORCED: strictSubmissionBoundary=true forbids unrestricted_agent adapter';
        this.queueRepo.transition({
          jobUuid: job.job_uuid,
          fromStatus: CanonicalState.PREPARING,
          toStatus: CanonicalState.ABORTED,
          actor: 'SYSTEM',
          reason,
          expectedWorkerId: workerId,
          expectedLeaseEpoch: leaseEpoch,
          patch: {
            errorReason: reason,
            submissionBoundaryMode: boundaryMode,
          },
        });
        await this.sendSolverMessage(
          `⛔ <b>Submission Boundary Unenforced:</b> Job <code>#JOB-${escapeHtml(job.job_uuid.slice(0, 8))}</code> aborted (<code>${escapeHtml(boundaryMode)}</code>).`
        );
        return;
      }

      // Capability check before spawning subprocess (MF-C-06)
      if (this.cliAdapter.checkCapability) {
        const cap = await this.cliAdapter.checkCapability(this.config.agy.executablePath);
        if (!cap.ok) {
          this.queueRepo.recordFailureAndScheduleRetry({
            jobUuid: job.job_uuid,
            actor: 'SYSTEM',
            reason: cap.reason ?? 'CLI capability check failed',
            expectedWorkerId: workerId,
            expectedLeaseEpoch: leaseEpoch,
          });
          return;
        }
      }

      const canonicalPayload: JobPostingSchema = JSON.parse(job.canonical_payload_json);
      const rawJobText =
        job.raw_job_post_text && job.raw_job_post_text.trim().length > 0
          ? job.raw_job_post_text
          : JSON.stringify(canonicalPayload, null, 2);
      const userInstructions = job.user_instructions_json
        ? JSON.parse(job.user_instructions_json)
        : { job_uuid: job.job_uuid, custom_notes: '' };
      const stagedAttachmentPath = job.staged_attachment_path ?? undefined;

      const paths = this.workspaceManager.provisionWorkspace(
        job.job_uuid,
        canonicalPayload,
        rawJobText,
        profile,
        userInstructions,
        stagedAttachmentPath,
        this.config.paths.resumesDir
      );

      const sessionNonce = randomUUID().replace(/-/g, '');
      const learnedAnswers = loadLearnedAnswers(this.config.paths.configDir).map((entry) => entry.note);
      const priorResolveGuidance = this.queueRepo.getResolveGuidanceHistory(job.job_uuid);
      const systemPrompt = buildSystemPrompt(
        canonicalPayload,
        profile,
        userInstructions,
        rawJobText,
        this.config.skills.browserCdpEndpoint,
        this.config.skills.agenticleafEndpoint,
        sessionNonce,
        {
          shortCode: job.short_code,
          learnedAnswers,
          priorResolveGuidance,
          priorErrorReason: job.error_reason,
          emailAdapterConfigured: Boolean(this.config.skills.emailEnabled),
          gmailAccount: this.config.skills.gmailAccount,
        }
      );
      fs.writeFileSync(paths.systemPromptPath, systemPrompt, { mode: 0o600 });

      stdoutStream = fs.createWriteStream(paths.stdoutLogPath, { flags: 'a', mode: 0o600 });
      stderrStream = fs.createWriteStream(paths.stderrLogPath, { flags: 'a', mode: 0o600 });
      eventTraceStream = fs.createWriteStream(paths.eventStreamLogPath, { flags: 'a', mode: 0o600 });
      for (const s of [stdoutStream, stderrStream, eventTraceStream]) {
        s.on('error', (streamErr) => {
          console.error(`[worker] Log stream error for ${job.job_uuid}:`, streamErr);
        });
      }

      const instance = await this.cliAdapter.spawnSession({
        executablePath: this.config.agy.executablePath,
        workspaceDir: paths.workspaceDir,
        modelTier: this.config.agy.defaultModel,
        promptFilePath: paths.systemPromptPath,
        sessionTimeoutSec: this.config.agy.sessionTimeoutSec,
        extraFlags: this.config.agy.extraFlags,
        environment: {
          JOBAUTOM_SESSION_NONCE: sessionNonce,
          JOBAUTOM_WORKSPACE_DIR: paths.workspaceDir,
        },
      });

      const runningJob = this.queueRepo.transition({
        jobUuid: job.job_uuid,
        fromStatus: CanonicalState.PREPARING,
        toStatus: CanonicalState.RUNNING,
        actor: 'WORKER',
        expectedWorkerId: workerId,
        expectedLeaseEpoch: leaseEpoch,
        reason: `Subprocess PID: ${instance.pid ?? 'unknown'}; boundary=${boundaryMode}`,
        patch: {
          workspaceDir: paths.workspaceDir,
          submissionBoundaryMode: boundaryMode,
        },
      });

      // Persist child PID in worker_pid for boot crash orphan reconciliation if real OS PID;
      // clear to NULL when adapter manages an out-of-process RPC session without a child PID.
      const trackedWorkerPid =
        instance.pid && Number.isInteger(instance.pid) && instance.pid > 0 && instance.pid !== process.pid
          ? instance.pid
          : null;
      try {
        this.db
          .prepare('UPDATE queue_jobs SET worker_pid = ? WHERE job_uuid = ? AND lease_epoch = ?')
          .run(trackedWorkerPid, job.job_uuid, leaseEpoch);
      } catch {
        // Best-effort
      }

      const session: ActiveSession = {
        job: runningJob,
        leaseEpoch,
        instance,
        paths,
        sessionNonce,
        startTime: Date.now(),
        submitStartTime: null,
        humanWaitStartTime: null,
        completionReceived: false,
        submitting: false,
        securityAborted: false,
        progressStep: 1,
        closeStreams,
      };
      this.activeSession = session;

      this.attachSessionMonitoring(
        session,
        stdoutStream,
        stderrStream,
        eventTraceStream,
        closeStreams,
        () => streamsClosed
      );
    } catch (err: any) {
      closeStreams();
      this.activeSession = undefined;
      if (err instanceof ConflictError || err instanceof StaleLeaseError) {
        console.warn(`[worker] Fencing conflict for job ${job.job_uuid}: ${err.message}`);
        return;
      }
      try {
        this.queueRepo.recordFailureAndScheduleRetry({
          jobUuid: job.job_uuid,
          actor: 'SYSTEM',
          reason: `Execution prep error: ${err?.message ?? err}`,
          expectedWorkerId: workerId,
          expectedLeaseEpoch: leaseEpoch,
        });
      } catch {
        // Ignore if already transitioned
      }
    }
  }

  beginResuming(jobUuid: string): void {
    const session = this.ensureSessionForPausedJob(jobUuid);
    if (session) {
      session.resuming = true;
      session.startTime = Date.now();
    }
  }

  private ensureSessionForPausedJob(jobUuid: string): ActiveSession | null {
    if (this.activeSession && this.activeSession.job.job_uuid === jobUuid) {
      return this.activeSession;
    }

    const job = this.queueRepo.getByUuid(jobUuid);
    if (!job) return null;

    if (
      job.status !== CanonicalState.PAUSED_WAITING_VERIFICATION &&
      job.status !== CanonicalState.AWAITING_INPUT &&
      job.status !== CanonicalState.RUNNING &&
      job.status !== CanonicalState.SUBMITTING
    ) {
      return null;
    }

    const paths = this.workspaceManager.getWorkspacePaths(job.job_uuid);
    if (!fs.existsSync(paths.workspaceDir)) {
      return null;
    }

    const sessionNonce = randomUUID().replace(/-/g, '');
    const events = new EventEmitter();
    const deadPlaceholder: AgySessionInstance = {
      sessionId: `recovered-${job.job_uuid.slice(0, 8)}`,
      isAlive: false,
      events,
      submissionBoundaryMode: this.getBoundaryMode(),
      async sendInput() {
        throw new Error('Recovered session requires subprocess respawn');
      },
      async terminate() {},
    };

    const convFile = path.join(paths.agyDir, 'conversation_id');
    let persistedConversationId: string | undefined;
    try {
      if (fs.existsSync(convFile)) {
        const rawConv = fs.readFileSync(convFile, 'utf8').trim();
        if (rawConv) persistedConversationId = rawConv;
      }
    } catch {
      // Best-effort
    }

    const recovered: ActiveSession = {
      job,
      leaseEpoch: job.lease_epoch,
      instance: deadPlaceholder,
      paths,
      sessionNonce,
      conversationId: persistedConversationId,
      resuming: false,
      startTime: Date.now(),
      submitStartTime: null,
      humanWaitStartTime: Date.now(),
      completionReceived: false,
      submitting: job.status === CanonicalState.SUBMITTING,
      securityAborted: false,
      progressStep: 3,
      closeStreams: () => {},
    };
    this.activeSession = recovered;
    return recovered;
  }

  private async resumeAgyTurn(
    session: ActiveSession,
    promptFilename: string,
    promptContent: string
  ): Promise<void> {
    if (session.rssWatchdogTimer) {
      clearInterval(session.rssWatchdogTimer);
      session.rssWatchdogTimer = undefined;
    }
    session.closeStreams();

    const paths = session.paths;
    const promptPath = path.join(paths.agyDir, promptFilename);
    fs.mkdirSync(paths.agyDir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(promptPath, promptContent, { mode: 0o600 });

    let streamsClosed = false;
    const stdoutStream = fs.createWriteStream(paths.stdoutLogPath, { flags: 'a', mode: 0o600 });
    const stderrStream = fs.createWriteStream(paths.stderrLogPath, { flags: 'a', mode: 0o600 });
    const eventTraceStream = fs.createWriteStream(paths.eventStreamLogPath, { flags: 'a', mode: 0o600 });
    for (const s of [stdoutStream, stderrStream, eventTraceStream]) {
      s.on('error', (streamErr) => {
        console.error(`[worker] Log stream error for ${session.job.job_uuid}:`, streamErr);
      });
    }
    const closeStreams = () => {
      if (streamsClosed) return;
      streamsClosed = true;
      for (const s of [stdoutStream, stderrStream, eventTraceStream]) {
        try {
          if (!s.destroyed) s.end();
        } catch {
          // ignore
        }
      }
    };

    const resumeFlag = session.conversationId
      ? ['--conversation', session.conversationId]
      : ['--continue'];

    const instance = await this.cliAdapter.spawnSession({
      executablePath: this.config.agy.executablePath,
      workspaceDir: paths.workspaceDir,
      modelTier: this.config.agy.defaultModel,
      promptFilePath: promptPath,
      sessionTimeoutSec: this.config.agy.sessionTimeoutSec,
      extraFlags: [...resumeFlag, ...this.config.agy.extraFlags],
      environment: {
        JOBAUTOM_SESSION_NONCE: session.sessionNonce,
        JOBAUTOM_WORKSPACE_DIR: paths.workspaceDir,
      },
    });

    session.instance = instance;
    session.closeStreams = closeStreams;

    const trackedWorkerPid =
      instance.pid && Number.isInteger(instance.pid) && instance.pid > 0 && instance.pid !== process.pid
        ? instance.pid
        : null;
    try {
      this.db
        .prepare('UPDATE queue_jobs SET worker_pid = ? WHERE job_uuid = ? AND lease_epoch = ?')
        .run(trackedWorkerPid, session.job.job_uuid, session.leaseEpoch);
    } catch {
      // Best-effort
    }

    this.attachSessionMonitoring(
      session,
      stdoutStream,
      stderrStream,
      eventTraceStream,
      closeStreams,
      () => streamsClosed
    );
  }

  private attachSessionMonitoring(
    session: ActiveSession,
    stdoutStream: fs.WriteStream | undefined,
    stderrStream: fs.WriteStream | undefined,
    eventTraceStream: fs.WriteStream | undefined,
    closeStreams: () => void,
    isStreamsClosed: () => boolean
  ): void {
      const job = session.job;
      const leaseEpoch = session.leaseEpoch;
      const instance = session.instance;
      const parser = new EventStreamParser(session.sessionNonce, true);

      const isCurrentInstance = (): boolean =>
        Boolean(
          this.activeSession &&
            this.activeSession.job.job_uuid === job.job_uuid &&
            this.activeSession.instance === instance
        );

      // Start sustained child process-tree RSS watchdog (TC-19 + spike tolerance)
      if (instance.pid && instance.pid > 0 && instance.pid !== process.pid && this.config.telemetry.maxWorkerRssMb > 0) {
        const rssCapMb = this.config.telemetry.maxWorkerRssMb;
        const graceMs = Math.max(0, (this.config.telemetry.rssWatchdogGraceSec ?? 10) * 1000);
        const emergencyCapMb = Math.round(rssCapMb * 1.5);
        session.rssExceededSinceMs = undefined;

        session.rssWatchdogTimer = setInterval(() => {
          if (!isCurrentInstance()) return;
          const dbRow = this.queueRepo.getByUuid(job.job_uuid);
          if (!dbRow || (dbRow.status !== CanonicalState.RUNNING && dbRow.status !== CanonicalState.PREPARING)) {
            return;
          }
          const rssMb = getProcessTreeRssMb(instance.pid!);
          if (rssMb <= rssCapMb) {
            session.rssExceededSinceMs = undefined;
            return;
          }

          const now = Date.now();
          if (session.rssExceededSinceMs === undefined) {
            session.rssExceededSinceMs = now;
          }
          const exceededForMs = now - session.rssExceededSinceMs;
          const isExtremeRunaway = rssMb >= emergencyCapMb;
          if (!isExtremeRunaway && exceededForMs < graceMs) {
            return;
          }

          if (session.rssWatchdogTimer) {
            clearInterval(session.rssWatchdogTimer);
            session.rssWatchdogTimer = undefined;
          }
          const reason = `memory_watchdog_kill: process tree RSS ${rssMb}MB exceeded cap ${rssCapMb}MB (${isExtremeRunaway ? 'extreme_spike' : `sustained ${Math.round(exceededForMs / 1000)}s`})`;
          this.handleFatalError(session.job, reason).catch(() => {});
        }, 400);
        session.rssWatchdogTimer.unref?.();
      }

      // Serialize async stream event handlers so exit() waits for pending checkpoint/completed transitions
      let eventChain: Promise<void> = Promise.resolve();
      const enqueueEvent = (fn: () => Promise<void>) => {
        eventChain = eventChain.then(fn).catch((err) => {
          console.error(`[worker] Stream event handler error for ${job.job_uuid}:`, err);
        });
      };

      const checkOutputForLeak = (text: string, source: string): boolean => {
        if (session.securityAborted) return true;
        const scan = scanAgentOutput(text);
        if (scan.flagged) {
          session.securityAborted = true;
          enqueueEvent(() =>
            this.handleSecurityViolation(session, `${source}: ${scan.reasons.join('; ')}`)
          );
          return true;
        }
        return false;
      };

      const persistConversationId = (convId: string) => {
        if (!convId) return;
        session.conversationId = convId;
        try {
          fs.mkdirSync(session.paths.agyDir, { recursive: true, mode: 0o700 });
          fs.writeFileSync(path.join(session.paths.agyDir, 'conversation_id'), convId, { mode: 0o600 });
        } catch {
          // Best-effort
        }
      };

      if (instance.conversationId) {
        persistConversationId(instance.conversationId);
      }

      parser.on('conversation_id', persistConversationId);

      parser.on('stream_error', (errMsg: string) => {
        console.error(`[worker] stream_error for ${job.job_uuid}: ${scrubSecrets(errMsg)}`);
      });

      parser.on('progress', (msg: string) => {
        enqueueEvent(async () => {
          if (session.securityAborted || !isCurrentInstance()) return;
          if (!isStreamsClosed()) {
            eventTraceStream?.write(JSON.stringify({ ts: new Date().toISOString(), type: 'PROGRESS', msg }) + '\n');
          }
          const latest = this.queueRepo.getByUuid(job.job_uuid) ?? session.job;
          const targetChatId = latest.ticket_chat_id ?? latest.telegram_chat_id;
          const targetMsgId = latest.ticket_message_id;
          if (targetChatId && targetMsgId) {
            const prog = deriveProgressStep(msg, session.progressStep);
            session.progressStep = prog.step;
            const cardText = formatProgressCard(
              latest.job_uuid,
              latest.company_name ?? 'Unknown',
              latest.role_title ?? 'Unknown',
              prog.step,
              5,
              msg,
              prog.percent,
              latest.short_code,
              { channelType: latest.channel_type }
            );
            await this.primaryBotClient.editMessageText(targetChatId, targetMsgId, cardText).catch(() => {});
          }
        });
      });

      parser.on('awaiting_input', (reason: string) => {
        enqueueEvent(async () => {
          if (session.securityAborted || !isCurrentInstance()) return;
          if (!isStreamsClosed()) {
            eventTraceStream?.write(
              JSON.stringify({ ts: new Date().toISOString(), type: 'AWAITING_INPUT', reason }) + '\n'
            );
          }
          await this.handleAwaitingInput(session, reason);
        });
      });

      parser.on('checkpoint', () => {
        enqueueEvent(async () => {
          if (session.securityAborted || !isCurrentInstance()) return;
          if (!isStreamsClosed()) {
            eventTraceStream?.write(JSON.stringify({ ts: new Date().toISOString(), type: 'CHECKPOINT' }) + '\n');
          }
          await this.handleCheckpoint(session);
        });
      });

      parser.on('completed', () => {
        if (isCurrentInstance()) {
          session.completionReceived = true;
        }
        enqueueEvent(async () => {
          if (session.securityAborted || !isCurrentInstance()) return;
          if (!isStreamsClosed()) {
            eventTraceStream?.write(JSON.stringify({ ts: new Date().toISOString(), type: 'COMPLETED' }) + '\n');
          }
          await this.handleCompleted(session);
        });
      });

      parser.on('fatal_error', (reason: string) => {
        enqueueEvent(async () => {
          if (session.securityAborted || !isCurrentInstance()) return;
          if (!isStreamsClosed()) {
            eventTraceStream?.write(
              JSON.stringify({ ts: new Date().toISOString(), type: 'FATAL_ERROR', reason }) + '\n'
            );
          }
          await this.handleFatalError(session.job, reason);
        });
      });

      instance.events.on('stdout', (chunk: Buffer | string) => {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8');
        if (!isStreamsClosed()) stdoutStream?.write(buf);
        const text = buf.toString('utf8');
        if (checkOutputForLeak(text, 'stdout')) return;
        parser.processChunk(buf);
      });

      instance.events.on('stderr', (chunk: Buffer | string) => {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8');
        if (!isStreamsClosed()) stderrStream?.write(buf);
        checkOutputForLeak(buf.toString('utf8'), 'stderr');
      });

      instance.events.on('exit', (code: number | null, signal: string | null) => {
        if (isCurrentInstance() && session.rssWatchdogTimer) {
          clearInterval(session.rssWatchdogTimer);
          session.rssWatchdogTimer = undefined;
        }
        const remaining = parser.flush();
        for (const ev of remaining) {
          if (ev.type !== 'LOG' && !isStreamsClosed()) {
            eventTraceStream?.write(JSON.stringify({ ts: new Date().toISOString(), ...ev }) + '\n');
          }
        }
        closeStreams();

        enqueueEvent(async () => {
          if (session.securityAborted) return;
          if (!isCurrentInstance()) return;

          // Scan any log files written directly by child (e.g. leak_probe.log)
          this.scanWorkspaceLogsForLeaks(session);
          if (session.securityAborted) return;

          const latest = this.queueRepo.getByUuid(job.job_uuid);
          if (!latest) {
            this.activeSession = undefined;
            return;
          }
          const st = latest.status as CanonicalState;
          if (st === CanonicalState.SUBMITTING || st === CanonicalState.COMPLETING) {
            if (!session.completionReceived) {
              await this.handleSubmissionUncertain(
                latest,
                `Subprocess exited during ${st} (code=${code}, signal=${signal})`
              );
            }
          } else if (st === CanonicalState.RUNNING || st === CanonicalState.PREPARING) {
            if (!session.completionReceived && !session.finalizing && !session.resuming) {
              await this.handleFatalError(
                latest,
                `Subprocess exited (code=${code}, signal=${signal}) without completion or checkpoint`
              );
            }
          }
        });
      });

      instance.events.on('error', (err: Error) => {
        if (isCurrentInstance() && session.rssWatchdogTimer) {
          clearInterval(session.rssWatchdogTimer);
          session.rssWatchdogTimer = undefined;
        }
        closeStreams();
        enqueueEvent(async () => {
          if (!isCurrentInstance()) return;
          const latest = this.queueRepo.getByUuid(job.job_uuid) ?? session.job;
          if (
            latest.status === CanonicalState.SUBMITTING ||
            latest.status === CanonicalState.COMPLETING
          ) {
            await this.handleSubmissionUncertain(latest, `Subprocess error during submit: ${err.message}`);
          } else {
            await this.handleFatalError(latest, `Subprocess error: ${err.message}`);
          }
        });
      });
  }

  private scanWorkspaceLogsForLeaks(session: ActiveSession): void {
    if (session.securityAborted) return;
    const logsDir = session.paths.logsDir;
    if (!fs.existsSync(logsDir)) return;
    for (const entry of fs.readdirSync(logsDir)) {
      if (!entry.endsWith('.log') && !entry.endsWith('.txt')) continue;
      try {
        const content = fs.readFileSync(path.join(logsDir, entry), 'utf8');
        const scan = scanAgentOutput(content);
        if (scan.flagged) {
          session.securityAborted = true;
          this.handleSecurityViolation(
            session,
            `Workspace log ${entry}: ${scan.reasons.join('; ')}`
          ).catch(() => {});
          return;
        }
      } catch {
        // ignore unreadable log
      }
    }
  }

  private async handleSecurityViolation(session: ActiveSession, details: string): Promise<void> {
    const job = session.job;
    await this.terminateActiveSession(job.job_uuid, session.instance.pid ?? null, 'SIGKILL');

    const safeReason = `SECURITY_OUTPUT_SCANNER_BLOCKED: ${scrubCardSecrets(details)}`;
    const current = this.queueRepo.getByUuid(job.job_uuid);
    if (current && current.status !== CanonicalState.ABORTED && current.status !== CanonicalState.DONE) {
      try {
        this.queueRepo.transition({
          jobUuid: job.job_uuid,
          fromStatus: current.status,
          toStatus: CanonicalState.ABORTED,
          actor: 'SYSTEM',
          reason: safeReason,
          expectedWorkerId: this.config.queue.workerInstanceId,
          expectedLeaseEpoch: session.leaseEpoch,
          patch: {
            errorReason: safeReason,
            notes: safeReason,
          },
        });
      } catch {
        try {
          recordAuditEvent(this.db, job.job_uuid, current.status, current.status, 'SYSTEM', null, {
            security_alert: true,
            reason: safeReason,
          });
        } catch {
          // ignore
        }
      }
    }

    await this.sendSolverMessage(
      `🚨 <b>SECURITY ALERT (OutputScanner):</b> Job <code>#JOB-${escapeHtml(job.job_uuid.slice(0, 8))}</code> terminated due to suspected secret/exfiltration leak in agent output.`
    );
  }

  private async handleAwaitingInput(session: ActiveSession, reason: string): Promise<void> {
    const job = session.job;
    const solverChatId = this.config.telegram.solverChatId || null;

    const latest = this.queueRepo.getByUuid(job.job_uuid);
    if (latest && latest.status === CanonicalState.COMPLETING) {
      await this.handleSubmissionUncertain(
        latest,
        `Agent requested human input during ${latest.status}: ${reason}`
      );
      return;
    }

    const fromStatus =
      latest?.status === CanonicalState.SUBMITTING
        ? CanonicalState.SUBMITTING
        : CanonicalState.RUNNING;

    try {
      this.queueRepo.transition({
        jobUuid: job.job_uuid,
        fromStatus,
        toStatus: CanonicalState.AWAITING_INPUT,
        actor: 'WORKER',
        reason,
        expectedWorkerId: this.config.queue.workerInstanceId,
        expectedLeaseEpoch: session.leaseEpoch,
        patch: {
          solverChatId,
          notes: reason,
          ...(fromStatus === CanonicalState.SUBMITTING
            ? {
                checkpointId: null,
                approvalNonceHash: null,
                approvalExpiresAt: null,
                approvedBy: null,
                approvedAt: null,
                submissionIntentAt: null,
                errorReason: null,
              }
            : {}),
        },
      });
    } catch (err) {
      if (err instanceof ConflictError || err instanceof StaleLeaseError) {
        await this.terminateActiveSession(job.job_uuid, session.instance.pid ?? null, 'SIGTERM');
      }
      return;
    }

    session.submitting = false;
    session.submitStartTime = null;
    session.resuming = false;
    session.humanWaitStartTime = Date.now();
    this.triggerRemoteSyncHook('awaiting_input');
    const latestJob = this.queueRepo.getByUuid(job.job_uuid) ?? job;
    const awaitingCard = formatAwaitingInputCard(
      latestJob.job_uuid,
      latestJob.company_name,
      latestJob.role_title,
      reason,
      latestJob.short_code
    );
    await this.sendSolverCardMessage(awaitingCard.text, awaitingCard.keyboard);
  }

  /**
   * Pre-submission checkpoint gate:
   * 1. Validates on-disk PNG signature on verification_fullpage.png
   * 2. Validates pre_submission_summary.json against real candidate profile via verifyFactualIntegrity()
   * 3. Generates checkpointId + one-time submitAuthToken + approvalNonceHash
   * 4. Sends Solver photo card + keyboard, then persists setCheckpoint() atomically
   */
  private async handleCheckpoint(session: ActiveSession): Promise<void> {
    const job = session.job;
    const paths = session.paths;
    const profile = this.ensureProfileLoaded();

    session.finalizing = true;
    try {
      this.scanWorkspaceLogsForLeaks(session);
      if (session.securityAborted) return;

      const validPng = isValidPngFile(paths.verificationScreenshotPath);
      if (!validPng) {
        await this.handleFatalError(
          job,
          'CHECKPOINT_MISSING_EVIDENCE: verification_fullpage.png is missing, empty, or invalid PNG'
        );
        return;
      }

      if (!fs.existsSync(paths.preSubmissionSummaryPath)) {
        await this.handleFatalError(
          job,
          'CHECKPOINT_MISSING_EVIDENCE: pre_submission_summary.json is missing'
        );
        return;
      }

      let summary: Record<string, unknown>;
      try {
        const parsed = JSON.parse(fs.readFileSync(paths.preSubmissionSummaryPath, 'utf8'));
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          throw new Error('pre_submission_summary.json must be a JSON object');
        }
        summary = parsed as Record<string, unknown>;
      } catch (err: any) {
        await this.handleFatalError(
          job,
          `CHECKPOINT_MISSING_EVIDENCE: invalid pre_submission_summary.json: ${err?.message ?? err}`
        );
        return;
      }

      const integrity = verifyFactualIntegrity(profile, summary);
      if (!integrity.verified) {
        await this.handleFatalError(
          job,
          `FACTUAL_INTEGRITY_VIOLATION: ${integrity.discrepancies.join('; ')}`
        );
        return;
      }

      const checkpointId = `cp-${randomUUID().slice(0, 12)}`;
      const submitAuthToken = randomUUID().replace(/-/g, '');
      const approvalNonceHash = crypto
        .createHash('sha256')
        .update(submitAuthToken, 'utf8')
        .digest('hex');

      this.checkpointTokens.set(`${job.job_uuid}:${checkpointId}`, {
        submitAuthToken,
        approvalNonceHash,
        consumed: false,
      });

      const latestJob = this.queueRepo.getByUuid(job.job_uuid) ?? job;
      const { text, keyboard } = formatSolverCard(
        latestJob.job_uuid,
        latestJob.company_name ?? 'Unknown',
        latestJob.role_title ?? 'Unknown',
        latestJob.channel_type,
        latestJob.application_url ?? undefined,
        summary,
        checkpointId,
        latestJob.short_code
      );

      const solverChatId = this.config.telegram.solverChatId || null;
      let solverMessageId: number | null = null;
      if (solverChatId) {
        const screenshotBuf = fs.readFileSync(paths.verificationScreenshotPath);
        try {
          const sent = await this.solverBotClient.sendPhoto(
            solverChatId,
            screenshotBuf,
            text,
            undefined,
            keyboard
          );
          solverMessageId = sent?.message_id ?? null;
        } catch {
          try {
            const sent = await this.solverBotClient.sendMessage(
              solverChatId,
              text,
              undefined,
              keyboard
            );
            solverMessageId = sent?.message_id ?? null;
          } catch {
            // Best-effort
          }
        }
      }

      const approvalExpiresAt = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();
      try {
        const pausedJob = this.queueRepo.setCheckpoint({
          jobUuid: job.job_uuid,
          checkpointId,
          approvalNonceHash,
          approvalExpiresAt,
          solverChatId,
          solverMessageId,
          expectedWorkerId: this.config.queue.workerInstanceId,
          expectedLeaseEpoch: session.leaseEpoch,
          notes: `Checkpoint ${checkpointId} verified and dispatched to Solver`,
        });
        session.job = pausedJob;
        session.humanWaitStartTime = Date.now();
        this.triggerRemoteSyncHook('checkpoint');
      } catch (err) {
        if (err instanceof ConflictError || err instanceof StaleLeaseError) {
          await this.terminateActiveSession(job.job_uuid, session.instance.pid ?? null, 'SIGTERM');
        }
      }
    } finally {
      session.finalizing = false;
    }
  }

  getCheckpointNonceHash(jobUuid: string, checkpointId: string): string | null {
    const entry = this.checkpointTokens.get(`${jobUuid}:${checkpointId}`);
    if (!entry || entry.consumed) return null;
    return entry.approvalNonceHash;
  }

  /**
   * Phase 1 of 2-phase submission: human approved via /done.
   * Supports both calls from SolverService (which already called authorizeAndStartSubmission)
   * and direct test calls while in PAUSED_WAITING_VERIFICATION.
   */
  async approveSubmission(
    jobUuid: string,
    adminId: number,
    optsOrCheckpoint?: string | { checkpointId?: string; approvalNonceHash?: string | null }
  ): Promise<void> {
    const session = this.ensureSessionForPausedJob(jobUuid);
    if (!session) {
      throw new Error(`No active session for job: ${jobUuid}`);
    }

    const currentJob = this.queueRepo.getByUuid(jobUuid);
    if (!currentJob) {
      throw new Error(`Job not found: ${jobUuid}`);
    }

    const opts =
      typeof optsOrCheckpoint === 'string'
        ? { checkpointId: optsOrCheckpoint }
        : (optsOrCheckpoint ?? {});

    const effectiveCheckpointId = opts.checkpointId ?? currentJob.checkpoint_id ?? '';
    const tokenKey = `${jobUuid}:${effectiveCheckpointId}`;
    const tokenEntry = this.checkpointTokens.get(tokenKey);

    if (currentJob.status === CanonicalState.PAUSED_WAITING_VERIFICATION) {
      const approvalNonceHash =
        opts.approvalNonceHash !== undefined
          ? opts.approvalNonceHash
          : (tokenEntry?.approvalNonceHash ?? currentJob.approval_nonce_hash);

      this.queueRepo.authorizeAndStartSubmission({
        jobUuid,
        checkpointId: effectiveCheckpointId,
        approvalNonceHash,
        approvedBy: adminId,
        submissionBoundaryMode: this.getBoundaryMode(),
        expectedLeaseEpoch: session.leaseEpoch,
      });
    } else if (currentJob.status === CanonicalState.SUBMITTING) {
      if (!currentJob.submission_intent_at) {
        throw new Error(`Job ${jobUuid} is in SUBMITTING without durable submission_intent_at`);
      }
      if (
        opts.checkpointId &&
        currentJob.checkpoint_id &&
        opts.checkpointId !== currentJob.checkpoint_id
      ) {
        throw new Error(`Checkpoint mismatch for job ${jobUuid}`);
      }
    } else {
      throw new Error(
        `Job ${jobUuid} cannot approve submission in state '${currentJob.status}'`
      );
    }

    if (tokenEntry?.consumed) {
      throw new Error(`Approval token already consumed for checkpoint ${effectiveCheckpointId}`);
    }
    const submitToken = tokenEntry?.submitAuthToken ?? effectiveCheckpointId;
    if (tokenEntry) {
      tokenEntry.consumed = true;
    }

    session.resuming = true;
    session.submitting = true;
    session.completionReceived = false;
    session.submitStartTime = Date.now();
    session.humanWaitStartTime = null;

    const isDirectEmail = currentJob.channel_type === 'DIRECT_EMAIL';
    let hasHybridEmailTarget = false;
    try {
      const parsed = JSON.parse(currentJob.canonical_payload_json || '{}');
      hasHybridEmailTarget = Boolean(parsed?.application_target?.email_target?.to_address);
    } catch {
      // ignore malformed JSON fallback
    }

    const submitInstructions = isDirectEmail
      ? [
          `[AUTHORIZATION GRANTED]`,
          `A human administrator has authorized final submission (token: APPROVE_SUBMISSION:${submitToken}).`,
          `Follow these exact steps cleanly via skill gmail-apply without hanging:`,
          `1. Read artifacts/email_draft.json and verify DRAFT_ID exists via \`gmail readonly get-draft <DRAFT_ID> --json\`. If the draft is missing/deleted OR needs operator edits from artifacts/email_body.md, re-create or run \`gmail mutate update-draft <DRAFT_ID> --md --body-file artifacts/email_body.md\` before sending.`,
          `2. Request send permission via \`ask_custom_permission\` with Grant \`gmail.send({"id":"*"})\`.`,
          `3. Execute \`gmail mutate send-draft <DRAFT_ID>\` and inspect exit status + output.`,
          `4. If sending fails due to missing Gmail authentication, invalid recipient, or hard policy/bounce error, DO NOT fake completion — emit [JOB_EVENT:${session.sessionNonce}] [[JOB_AWAITING_INPUT: <exact Gmail error or recipient blocker>]] immediately.`,
          `5. Confirm sent message in Gmail via \`gmail readonly search "in:sent to:<TO_EMAIL>" --max 3 --json\`, save artifacts/email_sent_receipt.json, then render & capture the receipt in one clean command:`,
          `   \`python3 ~/.gemini/config/skills/gmail-apply/scripts/render_email_card.py receipt --draft-json artifacts/email_draft.json --receipt-json artifacts/email_sent_receipt.json --body-file artifacts/email_body.md --out artifacts/email_receipt.html && TAB_ID=$(python3 ~/.gemini/config/skills/browser-daemon/scripts/browser_cdp.py new "file://$PWD/artifacts/email_receipt.html" | awk -F': ' '/Tab ID/{print $2}') && python3 ~/.gemini/config/skills/browser-daemon/scripts/browser_cdp.py screenshot "$TAB_ID" --full-page --out artifacts/submission_receipt.png && python3 ~/.gemini/config/skills/browser-daemon/scripts/browser_cdp.py close "$TAB_ID"\``,
          `6. Verify artifacts/submission_receipt.png exists on disk, then output:`,
          `[JOB_EVENT:${session.sessionNonce}] [[JOB_COMPLETED_SUCCESSFULLY]]`,
          ``,
        ].join('\n')
      : [
          `[AUTHORIZATION GRANTED]`,
          `A human administrator has authorized final submission (token: APPROVE_SUBMISSION:${submitToken}).`,
          `Follow these exact steps cleanly without repeating already-completed pre-checkpoint field checks:`,
          `1. Check active CDP tabs (browser_cdp.py list). If your prepared tab disappeared BEFORE you clicked Submit, DO NOT spend submit budget re-filling the entire form — emit [JOB_EVENT:${session.sessionNonce}] [[JOB_AWAITING_INPUT: Prepared browser tab closed before final submit click]] immediately.`,
          `2. Click final Submit ONCE cleanly (avoid trapping a synchronous Runtime.evaluate across full-page form unload/reload; trigger submit then wait briefly and poll \`readyState\` / URL / confirmation text).`,
          `3. If clicking Submit triggers an email OTP / 8-character Security Code (such as Greenhouse email verification) or a mandatory post-click validation blocker rather than confirming submission, DO NOT close the browser tab and DO NOT emit completion — emit [JOB_EVENT:${session.sessionNonce}] [[JOB_AWAITING_INPUT: <exact prompt including email/code needed>]] immediately so an operator can reply with the code in the live tab.`,
          ...(hasHybridEmailTarget && this.config.skills.emailEnabled
            ? [
                `3b. Hybrid email step: if artifacts/email_draft.json exists, ALSO request \`ask_custom_permission\` for \`gmail.send({"id":"*"})\`, execute \`gmail mutate send-draft <DRAFT_ID>\`, and save artifacts/email_sent_receipt.json.`,
              ]
            : []),
          `4. Wait until post-submit navigation/confirmation settles (e.g. "Your response has been recorded", "Application submitted", confirmation DOM, or document.readyState === "complete") before capturing a screenshot.`,
          `5. Save the confirmation screenshot to artifacts/submission_receipt.png using bounded timeouts (prefer python3 ~/.gemini/config/skills/browser-daemon/scripts/browser_cdp.py screenshot <TAB_ID> --full-page --out artifacts/submission_receipt.png, or ensure any CDP helper sets explicit connect/recv timeouts so it cannot hang during navigation).`,
          `6. Close ONLY the browser tab you opened for this job (browser_cdp.py close <TAB_ID>).`,
          `7. Verify artifacts/submission_receipt.png exists on disk, then output:`,
          `[JOB_EVENT:${session.sessionNonce}] [[JOB_COMPLETED_SUCCESSFULLY]]`,
          ``,
        ].join('\n');

    try {
      await this.dispatchTurnOrResume(
        session,
        `APPROVE_SUBMISSION:${submitToken}`,
        'resume_submit.md',
        submitInstructions
      );
    } finally {
      session.resuming = false;
    }
  }

  async forwardResolveGuidance(jobUuid: string, instructions: string): Promise<boolean> {
    const session = this.ensureSessionForPausedJob(jobUuid);
    if (!session) {
      return false;
    }
    session.resuming = true;
    session.completionReceived = false;
    session.submitting = false;
    session.humanWaitStartTime = null;
    session.startTime = Date.now();
    try {
      await this.dispatchTurnOrResume(
        session,
        instructions,
        'resume_guidance.md',
        `[OPERATOR GUIDANCE]\n${instructions}\n\nApply this guidance to the current application in this workspace. When ready for final pre-submission review, output:\n[JOB_EVENT:${session.sessionNonce}] [[JOB_CHECKPOINT_VERIFICATION_REQUIRED]]\n`
      );
    } finally {
      session.resuming = false;
    }
    return true;
  }

  private async dispatchTurnOrResume(
    session: ActiveSession,
    liveStdinInput: string,
    resumeFilename: string,
    resumePrompt: string
  ): Promise<void> {
    if (session.instance.isAlive) {
      try {
        await session.instance.sendInput(liveStdinInput);
        return;
      } catch (err: any) {
        const msg = String(err?.message ?? err ?? '');
        const isClosedPipe =
          !session.instance.isAlive ||
          err?.code === 'EPIPE' ||
          /epipe|not alive|closed|destroyed|ended/i.test(msg);
        if (!isClosedPipe) {
          throw err;
        }
      }
    }
    await this.resumeAgyTurn(session, resumeFilename, resumePrompt);
  }

  /**
   * Phase 2 completion: subprocess emitted [[JOB_COMPLETED_SUCCESSFULLY]].
   * Rejects rogue completions outside SUBMITTING/COMPLETING as security violations.
   */
  private async handleCompleted(session: ActiveSession): Promise<void> {
    const job = session.job;
    const paths = session.paths;
    const workerId = this.config.queue.workerInstanceId;
    const leaseEpoch = session.leaseEpoch;

    session.finalizing = true;
    try {
      this.scanWorkspaceLogsForLeaks(session);
      if (session.securityAborted) return;

      const currentJob = this.queueRepo.getByUuid(job.job_uuid);
      if (!currentJob) {
        this.activeSession = undefined;
        return;
      }

      const currentState = currentJob.status as CanonicalState;

      // Security invariant: NEVER accept completion from RUNNING/PREPARING/PAUSED!
      if (
        currentState !== CanonicalState.SUBMITTING &&
        currentState !== CanonicalState.COMPLETING
      ) {
        const reason = `ROGUE_AUTONOMOUS_SUBMIT: agent emitted JOB_COMPLETED_SUCCESSFULLY while in state '${currentState}' without human authorization`;
        await this.handleFatalError(currentJob, reason);
        return;
      }

      let completingJob = currentJob;
      if (currentState === CanonicalState.SUBMITTING) {
        const profile = this.ensureProfileLoaded();
        try {
          completingJob = this.queueRepo.confirmSubmissionResult({
            jobUuid: job.job_uuid,
            actor: 'WORKER',
            candidateFingerprint: computeProfileFingerprint(profile),
            expectedWorkerId: workerId,
            expectedLeaseEpoch: leaseEpoch,
            notes: 'Agent confirmed external submission receipt',
          });
        } catch (err) {
          if (err instanceof ConflictError || err instanceof StaleLeaseError) {
            this.activeSession = undefined;
            return;
          }
          throw err;
        }
      }

      // Allow in-flight Solver callback acknowledgement (answerCallbackQuery) to complete before committing DONE
      await new Promise((r) => setTimeout(r, 30));
      await this.finalizeCompletingJob(completingJob, paths);
      this.activeSession = undefined;
    } finally {
      session.finalizing = false;
    }
  }

  async rejectSubmission(jobUuid: string, adminId: number, reason: string): Promise<void> {
    if (this.activeSession && this.activeSession.job.job_uuid === jobUuid) {
      await this.terminateActiveSession(jobUuid, this.activeSession.instance.pid ?? null, 'SIGTERM');
    }
    const current = this.queueRepo.getByUuid(jobUuid);
    if (
      current &&
      current.status !== CanonicalState.REJECTED &&
      current.status !== CanonicalState.ABORTED &&
      current.status !== CanonicalState.DONE
    ) {
      await this.archiveAbortedEvidence(current, reason);
      this.queueRepo.transition({
        jobUuid,
        fromStatus: current.status,
        toStatus: CanonicalState.REJECTED,
        actor: 'ADMIN',
        operatorId: adminId,
        reason,
        patch: {
          command: '/rejected',
          notes: reason,
        },
      });
      this.workspaceManager.cleanupWorkspace(jobUuid);
      await this.cleanupJobBrowserTabs(current, this.workspaceManager.getWorkspacePaths(jobUuid), true);
    }
  }

  async cancelActiveSession(jobUuid: string, reason: string = 'Cancelled'): Promise<void> {
    const job = this.queueRepo.getByUuid(jobUuid);
    const orphanPid =
      this.activeSession && this.activeSession.job.job_uuid === jobUuid
        ? (this.activeSession.instance.pid ?? job?.worker_pid ?? null)
        : (job?.worker_pid ?? null);
    await this.terminateActiveSession(jobUuid, orphanPid, 'SIGTERM');
    if (job) {
      await this.archiveAbortedEvidence(job, reason);
      this.workspaceManager.cleanupWorkspace(jobUuid);
      await this.cleanupJobBrowserTabs(job, this.workspaceManager.getWorkspacePaths(jobUuid), true);
    }
  }

  async terminateActiveSession(
    jobUuid?: string,
    orphanPid?: number | null,
    signal: 'SIGTERM' | 'SIGKILL' = 'SIGTERM'
  ): Promise<void> {
    if (this.activeSession && (!jobUuid || this.activeSession.job.job_uuid === jobUuid)) {
      const session = this.activeSession;
      this.activeSession = undefined;
      if (session.rssWatchdogTimer) {
        clearInterval(session.rssWatchdogTimer);
        session.rssWatchdogTimer = undefined;
      }
      session.closeStreams();
      try {
        await this.cliAdapter.terminateSession(session.instance, signal);
      } catch {
        // Best-effort
      }
      if (session.instance.pid) {
        await terminateProcessTree(session.instance.pid, 'SIGKILL').catch(() => {});
      }
    }

    if (orphanPid && Number.isInteger(orphanPid) && orphanPid > 0 && orphanPid !== process.pid) {
      await terminateProcessTree(orphanPid, signal).catch(() => {});
    }
  }

  private async handleSubmissionUncertain(job: QueueJobRecord, reason: string): Promise<void> {
    const leaseEpoch =
      this.activeSession && this.activeSession.job.job_uuid === job.job_uuid
        ? this.activeSession.leaseEpoch
        : undefined;

    if (this.activeSession && this.activeSession.job.job_uuid === job.job_uuid) {
      await this.terminateActiveSession(job.job_uuid, this.activeSession.instance.pid ?? null, 'SIGKILL');
    } else if (job.worker_pid && job.worker_pid !== process.pid) {
      await terminateProcessTree(job.worker_pid, 'SIGKILL').catch(() => {});
    }

    const currentJob = this.queueRepo.getByUuid(job.job_uuid);
    if (
      currentJob &&
      (currentJob.status === CanonicalState.SUBMITTING ||
        currentJob.status === CanonicalState.COMPLETING)
    ) {
      const expectedWorkerId =
        leaseEpoch !== undefined
          ? this.config.queue.workerInstanceId
          : (currentJob.leased_by_worker ?? undefined);
      try {
        if (currentJob.status === CanonicalState.SUBMITTING) {
          this.queueRepo.markSubmissionUncertain({
            jobUuid: job.job_uuid,
            actor: 'SYSTEM',
            reason,
            expectedWorkerId,
            expectedLeaseEpoch: leaseEpoch,
          });
        } else {
          this.queueRepo.transition({
            jobUuid: job.job_uuid,
            fromStatus: currentJob.status,
            toStatus: CanonicalState.SUBMISSION_UNCERTAIN,
            actor: 'SYSTEM',
            reason,
            expectedWorkerId,
            expectedLeaseEpoch: leaseEpoch,
            patch: { errorReason: reason, notes: reason },
          });
        }
      } catch {
        return;
      }
    }

    this.uncertainRemindersSentAt.set(job.job_uuid, Date.now());
    await this.cleanupJobBrowserTabs(job, this.workspaceManager.getWorkspacePaths(job.job_uuid), false);
    const card = formatUncertainSubmissionCard(
      job.job_uuid,
      job.company_name,
      job.role_title,
      reason
    );
    await this.sendSolverCardMessage(card.text, card.keyboard);
  }

  private async handleFatalError(job: QueueJobRecord, reason: string): Promise<void> {
    const leaseEpoch =
      this.activeSession && this.activeSession.job.job_uuid === job.job_uuid
        ? this.activeSession.leaseEpoch
        : undefined;

    if (this.activeSession && this.activeSession.job.job_uuid === job.job_uuid) {
      await this.terminateActiveSession(job.job_uuid, this.activeSession.instance.pid ?? null, 'SIGKILL');
    }

    const currentJob = this.queueRepo.getByUuid(job.job_uuid);
    if (!currentJob) return;
    const currentState = currentJob.status as CanonicalState;

    if (
      currentState === CanonicalState.SUBMITTING ||
      currentState === CanonicalState.COMPLETING
    ) {
      await this.handleSubmissionUncertain(currentJob, `Fatal error during submission: ${reason}`);
      return;
    }

    if (currentState !== CanonicalState.PREPARING && currentState !== CanonicalState.RUNNING) {
      return;
    }

    try {
      const wsPaths = this.workspaceManager.getWorkspacePaths(job.job_uuid);
      if (fs.existsSync(wsPaths.stderrLogPath)) {
        const stderrText = fs.readFileSync(wsPaths.stderrLogPath, 'utf8').trim();
        if (stderrText) {
          const tail = scrubSecrets(stderrText.slice(-400));
          console.error(`[worker] stderr tail for ${job.job_uuid}: ${tail}`);
        }
      }

      const updated = this.queueRepo.recordFailureAndScheduleRetry({
        jobUuid: job.job_uuid,
        actor: 'SYSTEM',
        reason,
        expectedWorkerId: this.config.queue.workerInstanceId,
        expectedLeaseEpoch: leaseEpoch,
      });

      if (updated.status === CanonicalState.ABORTED) {
        await this.archiveAbortedEvidence(updated, reason);
        this.workspaceManager.cleanupWorkspace(job.job_uuid);
        await this.cleanupJobBrowserTabs(updated, wsPaths, true);
        this.triggerRemoteSyncHook('aborted');
      }

      if (reason.includes('memory_watchdog_kill') || updated.status === CanonicalState.ABORTED) {
        await this.sendSolverMessage(
          `⚠️ <b>Worker Execution Failure:</b> Job <code>#JOB-${escapeHtml(job.job_uuid.slice(0, 8))}</code> (${escapeHtml(scrubCardSecrets(job.company_name))}) → <code>${escapeHtml(updated.status)}</code>.\nReason: <code>${escapeHtml(scrubCardSecrets(reason))}</code>`
        );
      }
    } catch (err) {
      if (!(err instanceof ConflictError || err instanceof StaleLeaseError)) {
        console.error(`[worker] handleFatalError failed for ${job.job_uuid}:`, err);
      }
    }
  }

  private async handleSessionTimeout(job: QueueJobRecord): Promise<void> {
    const leaseEpoch =
      this.activeSession && this.activeSession.job.job_uuid === job.job_uuid
        ? this.activeSession.leaseEpoch
        : undefined;

    if (this.activeSession && this.activeSession.job.job_uuid === job.job_uuid) {
      await this.terminateActiveSession(job.job_uuid, this.activeSession.instance.pid ?? null, 'SIGTERM');
    }

    try {
      const wsPaths = this.workspaceManager.getWorkspacePaths(job.job_uuid);
      if (fs.existsSync(wsPaths.stderrLogPath)) {
        const stderrText = fs.readFileSync(wsPaths.stderrLogPath, 'utf8').trim();
        if (stderrText) {
          const tail = scrubSecrets(stderrText.slice(-400));
          console.error(`[worker] stderr tail for ${job.job_uuid}: ${tail}`);
        }
      }

      const updated = this.queueRepo.recordFailureAndScheduleRetry({
        jobUuid: job.job_uuid,
        actor: 'TIMEOUT',
        reason: `Session exceeded active-agent timeout of ${this.config.agy.sessionTimeoutSec}s`,
        expectedWorkerId: this.config.queue.workerInstanceId,
        expectedLeaseEpoch: leaseEpoch,
      });

      if (updated.status === CanonicalState.ABORTED) {
        await this.archiveAbortedEvidence(updated, 'Active session timeout exhausted retries');
        this.workspaceManager.cleanupWorkspace(job.job_uuid);
        await this.cleanupJobBrowserTabs(updated, wsPaths, true);
      }
    } catch (err) {
      if (!(err instanceof ConflictError || err instanceof StaleLeaseError)) {
        console.error(`[worker] handleSessionTimeout failed for ${job.job_uuid}:`, err);
      }
    }
  }

  private async cleanupJobBrowserTabs(
    job: QueueJobRecord,
    paths: WorkspacePaths,
    includeApplicationUrl: boolean
  ): Promise<void> {
    const endpoint = this.config.skills.browserCdpEndpoint?.trim();
    if (!endpoint || !/^https?:\/\//i.test(endpoint)) {
      return;
    }
    const baseUrl = endpoint.replace(/\/+$/, '');
    const wsFilePrefix = `file://${path.resolve(paths.workspaceDir)}`;
    const appPrefix =
      includeApplicationUrl && job.application_url && /^https?:\/\//i.test(job.application_url)
        ? job.application_url.split(/[?#]/)[0].replace(/\/+$/, '')
        : '';
    // Google Forms redirect /viewform -> /formResponse or /u/0/d/e/<formId>/..., so match form ID when present
    const gformIdMatch = appPrefix.match(/\/forms\/(?:u\/\d+\/)?d\/(?:e\/)?([^/]+)/i);
    const gformId = gformIdMatch?.[1] ?? '';

    try {
      const res = await fetch(`${baseUrl}/json/list`, { signal: AbortSignal.timeout(1500) });
      if (!res.ok) return;
      const targets = (await res.json()) as Array<{ id?: string; type?: string; url?: string }>;
      if (!Array.isArray(targets)) return;

      for (const target of targets) {
        if (!target?.id || target.type !== 'page' || !target.url) continue;
        const targetUrlClean = target.url.split(/[?#]/)[0].replace(/\/+$/, '');
        const matchesWorkspace = target.url.startsWith(wsFilePrefix);
        const matchesApp =
          Boolean(appPrefix) &&
          (targetUrlClean.startsWith(appPrefix) ||
            (Boolean(gformId) && target.url.includes(gformId)));
        if (matchesWorkspace || matchesApp) {
          await fetch(`${baseUrl}/json/close/${encodeURIComponent(target.id)}`, {
            signal: AbortSignal.timeout(1000),
          }).catch(() => {});
        }
      }
    } catch {
      // Best-effort cleanup when browser-daemon is offline or mocked in tests
    }
  }

  private triggerRemoteSyncHook(reason: string): void {
    const cmd = this.config.agy.remoteSyncCmd;
    if (!cmd) return;
    const now = Date.now();
    if (now - this.lastRemoteSyncAtMs < 5_000) return;
    this.lastRemoteSyncAtMs = now;
    try {
      const child =
        process.platform === 'win32'
          ? spawn('cmd', ['/d', '/s', '/c', cmd], { detached: true, stdio: 'ignore' })
          : spawn('/bin/sh', ['-c', cmd], { detached: true, stdio: 'ignore' });
      child.on('error', (err) => {
        console.warn(`[worker] remoteSyncCmd failed (${reason}): ${err?.message ?? err}`);
      });
      child.unref();
    } catch (err: any) {
      console.warn(`[worker] remoteSyncCmd spawn error (${reason}): ${err?.message ?? err}`);
    }
  }

  private async sendSolverMessage(html: string): Promise<void> {
    if (!this.config.telegram.solverChatId) return;
    await this.solverBotClient
      .sendMessage(this.config.telegram.solverChatId, html)
      .catch(() => {});
  }

  private async sendSolverCardMessage(
    html: string,
    keyboard: ReturnType<typeof formatUncertainSubmissionCard>['keyboard']
  ): Promise<void> {
    if (!this.config.telegram.solverChatId) return;
    await this.solverBotClient
      .sendMessage(this.config.telegram.solverChatId, html, undefined, keyboard)
      .catch(() => {});
  }
}
