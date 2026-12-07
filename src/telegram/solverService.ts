import fs from 'node:fs';
import type { DatabaseSync } from 'node:sqlite';
import type { CanonicalJobPosting } from '../config/schemas.ts';
import type { AppConfig } from '../config/types.ts';
import { recordAuditEvent } from '../db/auditRepo.ts';
import { ConflictError, QueueRepository, type QueueJobRecord } from '../db/queueRepo.ts';
import { computeProfileFingerprint, loadCandidateProfile } from '../domain/candidate.ts';
import { addLearnedAnswer, loadLearnedAnswers, removeLearnedAnswer } from '../domain/learnedAnswers.ts';
import { CanonicalState } from '../domain/states.ts';
import { ResourceTelemetryProvider } from '../adapters/telemetry/resourceTelemetry.ts';
import { ZipPackager } from '../archiver/zipPackager.ts';
import { WorkspaceManager } from '../worker/workspaceManager.ts';
import { isReplyTargetNotFoundError, TelegramBotClient } from './client.ts';
import { escapeHtml, maskPiiValue, scrubCardSecrets } from './cards.ts';
import { parseSlashCommand } from './parser.ts';
import type { InlineKeyboardMarkup, TelegramCallbackQuery, TelegramMessage } from './types.ts';

export interface SolverWorkerBridge {
  beginResuming?(jobUuid: string): void;
  approveSubmission?(
    jobUuid: string,
    adminId: number,
    opts?: { checkpointId?: string; approvalNonceHash?: string | null }
  ): Promise<void>;
  rejectSubmission?(jobUuid: string, adminId: number, reason: string): Promise<void>;
  forwardResolveGuidance?(jobUuid: string, instructions: string): Promise<boolean>;
  cancelActiveSession?(jobUuid: string, reason?: string): Promise<void>;
  terminateActiveSession?(jobUuid: string, orphanPid?: number | null): Promise<void>;
  getCheckpointNonceHash?(jobUuid: string, checkpointId: string): string | null;
}

export interface SolverArchiveBridge {
  retryArchive?(
    job: QueueJobRecord
  ): Promise<{ success: boolean; archivePath?: string; archiveSha256?: string }>;
  archiveAbortedEvidence?(job: QueueJobRecord, reason: string): Promise<string | null>;
}

export interface SolverCommandResult {
  handled: boolean;
  command?: string;
  jobUuid?: string;
  success: boolean;
  reason?: string;
  callbackAnswered?: boolean;
}

const CONTRADICTORY_COMMAND_RE =
  /(?:^|\s)\/(?:done|rejected|confirm_submitted|confirm_not_submitted|force_unlock|cancel)\b/i;

function truncateLearned(text: string, maxLen: number = 140): string {
  return text.length <= maxLen ? text : `${text.slice(0, maxLen - 1)}…`;
}

function safeKillPid(pid: number | null | undefined): void {
  if (!pid || !Number.isInteger(pid) || pid <= 0 || pid === process.pid) return;
  try {
    process.kill(pid, 'SIGTERM');
  } catch {
    // process may already have exited
  }
}

export class SolverService {
  private db: DatabaseSync;
  private config: AppConfig;
  private queueRepo: QueueRepository;
  private botClient: TelegramBotClient;
  private workerDaemon?: SolverWorkerBridge;
  private archiveBridge?: SolverArchiveBridge;

  constructor(
    db: DatabaseSync,
    config: AppConfig,
    botClient?: TelegramBotClient,
    workerDaemon?: SolverWorkerBridge,
    archiveBridge?: SolverArchiveBridge
  ) {
    this.db = db;
    this.config = config;
    this.queueRepo = new QueueRepository(db);
    this.botClient =
      botClient ||
      new TelegramBotClient(config.telegram.solverBotToken, undefined, {
        apiBaseUrl: config.telegram.apiBaseUrl,
      });
    this.workerDaemon = workerDaemon;
    this.archiveBridge = archiveBridge;
  }

  setWorkerDaemon(daemon: SolverWorkerBridge): void {
    this.workerDaemon = daemon;
  }

  setArchiveBridge(bridge: SolverArchiveBridge): void {
    this.archiveBridge = bridge;
  }

  private isAuthorizedAdmin(userId: number): boolean {
    const admins = this.config.telegram.adminUserIds;
    return Array.isArray(admins) && admins.length > 0 && userId > 0 && admins.includes(userId);
  }

  private isMasterAdmin(userId: number): boolean {
    const masters = this.config.telegram.masterAdminUserIds;
    return (
      Array.isArray(masters) &&
      masters.length > 0 &&
      userId > 0 &&
      masters.includes(userId) &&
      this.isAuthorizedAdmin(userId)
    );
  }

  private isAllowedSolverChat(chatId: number): boolean {
    const solverChat = this.config.telegram.solverChatId;
    return solverChat !== 0 && chatId === solverChat;
  }

  private resolveCandidateFingerprint(): string {
    try {
      const profile = loadCandidateProfile(this.config.paths.configDir);
      return computeProfileFingerprint(profile);
    } catch {
      return 'default_candidate';
    }
  }

  private async sendMessageWithReplyFallback(
    chatId: number,
    text: string,
    replyToMessageId?: number,
    replyMarkup?: InlineKeyboardMarkup
  ): Promise<TelegramMessage> {
    try {
      return await this.botClient.sendMessage(chatId, text, replyToMessageId, replyMarkup);
    } catch (err) {
      if (replyToMessageId && isReplyTargetNotFoundError(err)) {
        return await this.botClient.sendMessage(chatId, text, undefined, replyMarkup);
      }
      throw err;
    }
  }

  private logUnauthorizedAttempt(
    command: string | undefined,
    senderId: number,
    chatId: number,
    reason: string,
    targetJob?: QueueJobRecord | null
  ): void {
    const candidateJob = targetJob ?? this.queueRepo.getActiveJob();
    if (candidateJob) {
      try {
        recordAuditEvent(
          this.db,
          candidateJob.job_uuid,
          candidateJob.status,
          candidateJob.status,
          'ADMIN',
          senderId || null,
          {
            event: 'unauthorized_command_attempt',
            command: command || 'unknown',
            chatId,
            reason,
          }
        );
        return;
      } catch {
        // Fall through to structured log if FK cannot be satisfied
      }
    }
    console.warn(
      JSON.stringify({
        event: 'unauthorized_command_attempt',
        command: command || 'unknown',
        senderId,
        chatId,
        reason,
        ts: new Date().toISOString(),
      })
    );
  }

  private formatJobTag(job: QueueJobRecord): string {
    const shortUuid = escapeHtml(job.job_uuid.slice(0, 8));
    if (job.short_code) {
      return `<code>#${escapeHtml(job.short_code)}</code> (<code>#JOB-${shortUuid}</code>)`;
    }
    return `<code>#JOB-${shortUuid}</code>`;
  }

  private resolveTargetJob(
    explicitArg?: string,
    replyText?: string
  ): { job: QueueJobRecord | null; error?: string } {
    if (explicitArg) {
      const isTwoDigit = /^#?\d{1,2}$/.test(explicitArg.trim());
      if (isTwoDigit) {
        const found = this.queueRepo.getByShortUuid(explicitArg.trim());
        if (!found) {
          return { job: null, error: `No job found matching #${explicitArg.replace(/^#/, '').padStart(2, '0')}.` };
        }
        return { job: found };
      }
      if (/^#?JOB-/i.test(explicitArg) || /^[0-9a-f]{8}(?:-[0-9a-f-]{4,})?$/i.test(explicitArg)) {
        const shortId = explicitArg.replace(/^#?JOB-/i, '').trim();
        if (!shortId || !/^[0-9a-f-]{4,}$/i.test(shortId)) {
          return { job: null, error: 'Invalid ticket ID format. Expected #01 or #JOB-<hex-prefix>.' };
        }
        try {
          const found = this.queueRepo.getByShortUuid(shortId);
          if (!found) {
            return { job: null, error: `No job found matching #JOB-${shortId}.` };
          }
          return { job: found };
        } catch (err: any) {
          if (err instanceof ConflictError) {
            return { job: null, error: err.message };
          }
          return { job: null, error: err?.message || 'Failed to resolve ticket ID' };
        }
      }
    }

    if (replyText) {
      const bareMatch = replyText.match(/#JOB-([^\s<>"')]*)/i);
      if (bareMatch) {
        const candidatePrefix = bareMatch[1].trim();
        if (!/^[0-9a-f-]{4,}$/i.test(candidatePrefix)) {
          return { job: null, error: 'Invalid ticket ID in replied message.' };
        }
        try {
          const found = this.queueRepo.getByShortUuid(candidatePrefix);
          if (found) return { job: found };
        } catch (err: any) {
          return { job: null, error: err?.message || 'Ambiguous ticket ID in reply' };
        }
      }
      const codeMatch = replyText.match(/#(\d{2})\b/);
      if (codeMatch) {
        const found = this.queueRepo.getByShortUuid(codeMatch[1]);
        if (found) return { job: found };
      }
    }

    return { job: this.queueRepo.getActiveJob() };
  }

  private extractCheckpointFromText(text?: string): string | undefined {
    if (!text) return undefined;
    const m = text.match(/Checkpoint:\s*([A-Za-z0-9._:-]+)/i);
    return m ? m[1] : undefined;
  }

  private async archiveAbortedIfWorkspaceExists(job: QueueJobRecord, reason: string): Promise<void> {
    if (this.archiveBridge?.archiveAbortedEvidence) {
      await this.archiveBridge.archiveAbortedEvidence(job, reason).catch(() => null);
    }
    const wm = new WorkspaceManager(this.config.paths.workspaceRoot);
    const paths = wm.getWorkspacePaths(job.job_uuid);
    if (fs.existsSync(paths.workspaceDir)) {
      try {
        const abortedDir = `${this.config.paths.archiveDir}/aborted`;
        if (!fs.existsSync(abortedDir)) {
          fs.mkdirSync(abortedDir, { recursive: true, mode: 0o700 });
        }
        const evidenceZipPath = `${abortedDir}/${new Date().toISOString().slice(0, 10)}_${job.job_uuid.slice(0, 8)}_evidence.zip`;
        if (!fs.existsSync(evidenceZipPath)) {
          const { buildZipBuffer } = await import('../archiver/zipPackager.ts');
          const entries = new Map<string, Buffer>();
          entries.set(
            'abort_reason.json',
            Buffer.from(
              JSON.stringify(
                { job_uuid: job.job_uuid, status: job.status, reason, recorded_at: new Date().toISOString() },
                null,
                2
              ),
              'utf8'
            )
          );
          if (fs.existsSync(paths.stdoutLogPath)) {
            entries.set('logs/agy_stdout.log', fs.readFileSync(paths.stdoutLogPath));
          }
          if (fs.existsSync(paths.stderrLogPath)) {
            entries.set('logs/agy_stderr.log', fs.readFileSync(paths.stderrLogPath));
          }
          const zipBuf = buildZipBuffer(entries);
          fs.writeFileSync(evidenceZipPath, zipBuf, { mode: 0o600 });
        }
      } catch {
        // best-effort evidence archival
      }
      wm.cleanupWorkspace(job.job_uuid);
    }
  }

  async handleCallbackQuery(cb: TelegramCallbackQuery): Promise<SolverCommandResult> {
    const chatId = cb.message?.chat.id ?? 0;
    const senderId = cb.from?.id ?? 0;
    const senderUsername = cb.from?.username || cb.from?.first_name || 'Admin';
    const data = cb.data || '';

    const answer = async (text?: string, showAlert?: boolean): Promise<void> => {
      await this.botClient.answerCallbackQuery(cb.id, text, showAlert).catch(() => false);
    };

    const parts = data.split(':');
    const action = parts[0];
    const shortUuid = parts[1];
    const checkpointId = parts.length > 2 ? parts.slice(2).join(':') : undefined;

    if (!this.isAllowedSolverChat(chatId) || !this.isAuthorizedAdmin(senderId)) {
      this.logUnauthorizedAttempt(`cb:${action}`, senderId, chatId, 'Unauthorized callback in Solver');
      await answer();
      return { handled: true, command: `cb:${action}`, success: false, reason: 'Unauthorized', callbackAnswered: true };
    }

    if (!shortUuid || !/^[0-9a-f-]{4,}$/i.test(shortUuid)) {
      await answer('Invalid ticket reference');
      return { handled: true, command: `cb:${action}`, success: false, reason: 'Invalid ticket ID', callbackAnswered: true };
    }

    let targetJob: QueueJobRecord | null = null;
    try {
      targetJob = this.queueRepo.getByShortUuid(shortUuid);
    } catch (err: any) {
      await answer(err?.message || 'Ambiguous ticket reference');
      return { handled: true, command: `cb:${action}`, success: false, reason: 'Ambiguous ticket ID', callbackAnswered: true };
    }

    if (!targetJob) {
      await answer('Job not found');
      return { handled: true, command: `cb:${action}`, success: false, reason: 'Job not found', callbackAnswered: true };
    }

    const msgId = cb.message?.message_id;

    if (action === 'approve' || action === 'done') {
      const res = await this.executeDone(targetJob, senderId, senderUsername, chatId, msgId, checkpointId, msgId);
      await answer(res.success ? 'Submission authorized' : res.reason || 'Authorization rejected');
      return { ...res, callbackAnswered: true };
    }

    if (action === 'reject') {
      if (checkpointId && targetJob.checkpoint_id && targetJob.checkpoint_id !== checkpointId) {
        await answer('Stale checkpoint');
        return {
          handled: true,
          command: '/rejected',
          jobUuid: targetJob.job_uuid,
          success: false,
          reason: 'Checkpoint mismatch on reject callback',
          callbackAnswered: true,
        };
      }
      const res = await this.executeRejected(
        targetJob,
        senderId,
        senderUsername,
        chatId,
        msgId,
        'Rejected via inline Solver button'
      );
      await answer(res.success ? 'Application rejected' : res.reason || 'Reject failed');
      return { ...res, callbackAnswered: true };
    }

    if (action === 'resolve') {
      const refHint = targetJob.short_code
        ? `#${escapeHtml(targetJob.short_code)}`
        : `#JOB-${escapeHtml(targetJob.job_uuid.slice(0, 8))}`;
      await answer('Reply with your guidance');
      await this.botClient
        .sendMessage(
          chatId,
          `✏️ <b>Reply directly to this message</b> with instructions for ${this.formatJobTag(targetJob)} (or send <code>/resolve ${refHint} &lt;instructions&gt;</code>).`,
          msgId,
          { force_reply: true, selective: true } as unknown as InlineKeyboardMarkup
        )
        .catch(() =>
          this.sendMessageWithReplyFallback(
            chatId,
            `✏️ Reply directly to this message with instructions for ${this.formatJobTag(targetJob)} (or send <code>/resolve ${refHint} &lt;instructions&gt;</code>).`,
            msgId
          )
        );
      return { handled: true, command: '/resolve', jobUuid: targetJob.job_uuid, success: true, callbackAnswered: true };
    }

    if (action === 'skip_opt') {
      const res = await this.executeResolve(
        targetJob,
        senderId,
        senderUsername,
        chatId,
        msgId,
        'Skip any unanswered optional fields, proceed with verified profile fields + required entries only, capture verification screenshot, and emit checkpoint.'
      );
      await answer(res.success ? 'Skipping optional fields...' : res.reason || 'Failed');
      return { ...res, callbackAnswered: true };
    }

    if (action === 'reject_wait') {
      const res = await this.executeRejected(
        targetJob,
        senderId,
        senderUsername,
        chatId,
        msgId,
        'Rejected at human input prompt via inline button'
      );
      await answer(res.success ? 'Job aborted' : res.reason || 'Reject failed');
      return { ...res, callbackAnswered: true };
    }

    if (action === 'save_ans') {
      const history = this.queueRepo.getResolveGuidanceHistory(targetJob.job_uuid);
      const noteToSave = history[history.length - 1] ?? targetJob.resolution_notes ?? '';
      if (!noteToSave || !noteToSave.trim()) {
        await answer('No guidance found to save');
        return { handled: true, command: 'cb:save_ans', jobUuid: targetJob.job_uuid, success: false, callbackAnswered: true };
      }
      const { added, entries } = addLearnedAnswer(
        this.config.paths.configDir,
        noteToSave,
        targetJob.company_name
      );
      await answer(added ? `Saved! (${entries.length} total)` : 'Already saved');
      return { handled: true, command: 'cb:save_ans', jobUuid: targetJob.job_uuid, success: true, callbackAnswered: true };
    }

    if (action === 'inspect') {
      const res = await this.executeInspect(targetJob, chatId, msgId);
      await answer('Inspection posted');
      return { ...res, callbackAnswered: true };
    }

    if (action === 'confirm_submitted') {
      const res = await this.executeConfirmSubmitted(targetJob, senderId, senderUsername, chatId, msgId);
      await answer(res.success ? 'Confirmed submitted' : res.reason || 'Failed');
      return { ...res, callbackAnswered: true };
    }

    if (action === 'confirm_not_submitted') {
      const res = await this.executeConfirmNotSubmitted(targetJob, senderId, senderUsername, chatId, msgId);
      await answer(res.success ? 'Confirmed not submitted' : res.reason || 'Failed');
      return { ...res, callbackAnswered: true };
    }

    if (action === 'retry_archive') {
      const res = await this.executeRetryArchive(targetJob, chatId, msgId);
      await answer(res.success ? 'Archive retried' : res.reason || 'Archive retry failed');
      return { ...res, callbackAnswered: true };
    }

    await answer('Unknown action');
    return { handled: false, success: false, callbackAnswered: true };
  }

  /**
   * Handles incoming administrative command in the Solver Telegram Group.
   */
  async handleSolverMessage(msg: TelegramMessage): Promise<SolverCommandResult> {
    const text = msg.text?.trim() || '';
    const senderId = msg.from?.id || 0;
    const senderUsername = msg.from?.username || msg.from?.first_name || 'Admin';
    const chatId = msg.chat.id;

    const parsedSlash = parseSlashCommand(text);
    const replyText = msg.reply_to_message?.text || msg.reply_to_message?.caption;

    // 0. Zero-command reply UX: authorized admin replying with plain text to an active INPUT REQUIRED / VERIFICATION card
    if (!parsedSlash) {
      if (
        text &&
        !text.startsWith('/') &&
        replyText &&
        this.isAllowedSolverChat(chatId) &&
        this.isAuthorizedAdmin(senderId)
      ) {
        const hasJobRef = /#JOB-[0-9a-f-]{4,}|#\d{2}\b/i.test(replyText);
        if (hasJobRef) {
          const { job: repliedJob } = this.resolveTargetJob(undefined, replyText);
          if (
            repliedJob &&
            (repliedJob.status === CanonicalState.AWAITING_INPUT ||
              repliedJob.status === CanonicalState.PAUSED_WAITING_VERIFICATION ||
              repliedJob.status === CanonicalState.SUBMISSION_UNCERTAIN)
          ) {
            return this.executeResolve(
              repliedJob,
              senderId,
              senderUsername,
              chatId,
              msg.message_id,
              text
            );
          }
        }
      }
      return { handled: false, success: false };
    }

    const command = parsedSlash.command === '/review' ? '/resolve' : parsedSlash.command;

    // 1. Fail-closed Chat Binding & RBAC check: silent ignore + conditional audit log
    if (!this.isAllowedSolverChat(chatId)) {
      this.logUnauthorizedAttempt(command, senderId, chatId, 'Wrong chat ID for Solver command');
      return { handled: true, command, success: false, reason: 'Unauthorized chat' };
    }

    if (!this.isAuthorizedAdmin(senderId)) {
      this.logUnauthorizedAttempt(command, senderId, chatId, 'Unauthorized user ID for Solver command');
      return { handled: true, command, success: false, reason: 'Unauthorized user' };
    }

    // 2. Solver-global utility commands (require no target job)
    if (command === '/list' || command === '/jobs') {
      const jobs = this.queueRepo.listJobs(10, 0);
      if (jobs.length === 0) {
        await this.sendMessageWithReplyFallback(chatId, 'ℹ️ No jobs recorded yet.', msg.message_id);
        return { handled: true, command, success: true };
      }
      const lines = jobs.map((j) => {
        const tag = j.short_code ? `<code>#${escapeHtml(j.short_code)}</code>` : `<code>${escapeHtml(j.job_uuid.slice(0, 8))}</code>`;
        return `• ${tag} <b>${escapeHtml(scrubCardSecrets(j.company_name))}</b> — ${escapeHtml(scrubCardSecrets(j.role_title))} [<code>${escapeHtml(j.status)}</code>]`;
      });
      await this.sendMessageWithReplyFallback(
        chatId,
        `📋 <b>RECENT JOBS (Last ${jobs.length}):</b>\n${lines.join('\n')}\n\n💡 <i>Use 2-digit code with commands, e.g. <code>/done 01</code> or <code>/resolve 01 ...</code></i>`,
        msg.message_id
      );
      return { handled: true, command, success: true };
    }

    if (command === '/reset_ids') {
      const next = this.queueRepo.resetShortCodeSequence(1);
      await this.sendMessageWithReplyFallback(
        chatId,
        `🔄 <b>Job ID Counter Reset:</b> Next enqueued job will be assigned <code>#${String(next).padStart(2, '0')}</code> (active non-terminal IDs are preserved safely).`,
        msg.message_id
      );
      return { handled: true, command, success: true };
    }

    if (command === '/status') {
      const active = this.queueRepo.getActiveJob();
      const pending = (
        this.db.prepare("SELECT COUNT(*) as cnt FROM queue_jobs WHERE status = 'QUEUED'").get() as {
          cnt: number;
        }
      ).cnt;
      const telemetry = await new ResourceTelemetryProvider(
        this.config.telemetry,
        this.config.paths.workspaceRoot
      ).getMetrics();
      const swapPart = telemetry.freeSwapMb !== undefined ? ` | Swap: ${telemetry.freeSwapMb}/${telemetry.totalSwapMb}MB free` : '';
      const activeLine = active
        ? `${this.formatJobTag(active)} (${escapeHtml(scrubCardSecrets(active.company_name))} — <code>${escapeHtml(active.status)}</code>)`
        : 'IDLE (Unlocked)';
      await this.sendMessageWithReplyFallback(
        chatId,
        `📊 <b>JOBAUTOM STATUS:</b>\n• <b>Active:</b> ${activeLine}\n• <b>Pending Queue:</b> ${pending}\n• <b>Memory:</b> ${telemetry.freeRamMb}/${telemetry.totalRamMb}MB avail${swapPart}\n• <b>RSS Watchdog Cap:</b> ${this.config.telemetry.maxWorkerRssMb}MB (${this.config.telemetry.rssWatchdogGraceSec ?? 10}s grace)`,
        msg.message_id
      );
      return { handled: true, command, success: true };
    }

    if (command === '/remember') {
      const note = parsedSlash.argsText.trim();
      if (!note) {
        await this.sendMessageWithReplyFallback(
          chatId,
          '⚠️ Usage: <code>/remember Google Drive resume link: https://...</code>',
          msg.message_id
        );
        return { handled: true, command, success: false, reason: 'Empty note' };
      }
      const { entries } = addLearnedAnswer(this.config.paths.configDir, note);
      await this.sendMessageWithReplyFallback(
        chatId,
        `💾 <b>Saved Answer #${entries.length}:</b> Future forms will automatically see this answer.`,
        msg.message_id
      );
      return { handled: true, command, success: true };
    }

    if (command === '/learned') {
      const entries = loadLearnedAnswers(this.config.paths.configDir);
      if (entries.length === 0) {
        await this.sendMessageWithReplyFallback(
          chatId,
          'ℹ️ No saved reusable answers yet. Use <code>/remember &lt;fact&gt;</code> or tap 💾 after <code>/resolve</code>.',
          msg.message_id
        );
        return { handled: true, command, success: true };
      }
      const lines = entries.map((e, i) => `${i + 1}) ${escapeHtml(truncateLearned(scrubCardSecrets(e.note)))}`);
      await this.sendMessageWithReplyFallback(
        chatId,
        `🧠 <b>SAVED ANSWERS (${entries.length}):</b>\n${lines.join('\n')}\n\n<i>Remove any entry with <code>/forget &lt;number&gt;</code>.</i>`,
        msg.message_id
      );
      return { handled: true, command, success: true };
    }

    if (command === '/forget') {
      const idx = Number.parseInt(parsedSlash.argsText.trim(), 10);
      const removed = removeLearnedAnswer(this.config.paths.configDir, idx);
      if (!removed) {
        await this.sendMessageWithReplyFallback(
          chatId,
          '⚠️ Usage: <code>/forget &lt;number&gt;</code> (see <code>/learned</code>).',
          msg.message_id
        );
        return { handled: true, command, success: false, reason: 'Invalid index' };
      }
      await this.sendMessageWithReplyFallback(
        chatId,
        `🗑️ Forgot saved answer #${idx}.`,
        msg.message_id
      );
      return { handled: true, command, success: true };
    }

    const rawTokens = parsedSlash.argsText ? parsedSlash.argsText.split(/\s+/).filter(Boolean) : [];
    const confirmAbortFlag =
      command === '/confirm_not_submitted' &&
      rawTokens.some((tok) => tok.toLowerCase() === '--abort');
    const argsTokens =
      command === '/confirm_not_submitted'
        ? rawTokens.filter((tok) => tok.toLowerCase() !== '--abort')
        : rawTokens;
    const firstArg = argsTokens[0];
    const isStandardJobArg = Boolean(
      firstArg &&
        (/^#?JOB-/i.test(firstArg) ||
          /^[0-9a-f]{8}(?:-[0-9a-f-]{4,})?$/i.test(firstArg) ||
          /^#\d{1,2}$/.test(firstArg))
    );
    const isBareNumberId = Boolean(
      firstArg &&
        /^\d{1,2}$/.test(firstArg) &&
        (command !== '/resolve' ||
          (argsTokens.length > 1 && this.queueRepo.getByShortUuid(firstArg) !== null))
    );
    const hasExplicitTicketArg = isStandardJobArg || isBareNumberId;
    const remainingArgs = (hasExplicitTicketArg ? argsTokens.slice(1) : argsTokens).join(' ').trim();

    if (command === '/force_unlock') {
      if (!this.isMasterAdmin(senderId)) {
        this.logUnauthorizedAttempt(
          command,
          senderId,
          chatId,
          'Non-master admin attempted /force_unlock'
        );
        await this.sendMessageWithReplyFallback(
          chatId,
          '⛔ <b>Master Admin Required:</b> Only configured master administrators may run <code>/force_unlock</code>.',
          msg.message_id
        );
        return { handled: true, command, success: false, reason: 'Master admin required' };
      }

      const active = this.queueRepo.getActiveJob();
      if (!active) {
        await this.sendMessageWithReplyFallback(chatId, 'ℹ️ No active locking job found in queue.', msg.message_id);
        return { handled: true, command, success: true };
      }

      const ackUncertain = /\b--ack-uncertain\b/i.test(parsedSlash.argsText);
      const reasonText =
        parsedSlash.argsText.replace(/--ack-uncertain/gi, '').trim() ||
        'Emergency /force_unlock issued by master admin';

      try {
        const res = this.queueRepo.forceUnlock(active.job_uuid, senderId, reasonText, { ackUncertain });
        if (this.workerDaemon?.terminateActiveSession) {
          await this.workerDaemon.terminateActiveSession(active.job_uuid, res.orphanPid);
        } else {
          safeKillPid(res.orphanPid);
        }
        await this.sendMessageWithReplyFallback(
          chatId,
          `🔓 <b>Queue Unlocked:</b> Job <code>#JOB-${escapeHtml(active.job_uuid.slice(0, 8))}</code> transitioned to <code>${escapeHtml(res.status)}</code> and mutex released.`,
          msg.message_id
        );
        return { handled: true, command, jobUuid: active.job_uuid, success: true };
      } catch (err: any) {
        await this.sendMessageWithReplyFallback(
          chatId,
          `⚠️ <b>Force Unlock Refused:</b> ${escapeHtml(err?.message || String(err))}`,
          msg.message_id
        );
        return {
          handled: true,
          command,
          jobUuid: active.job_uuid,
          success: false,
          reason: err?.message || 'Force unlock refused',
        };
      }
    }

    const { job: targetJob, error: resolveError } = this.resolveTargetJob(
      hasExplicitTicketArg ? firstArg : undefined,
      replyText
    );

    if (resolveError) {
      await this.sendMessageWithReplyFallback(chatId, `⚠️ <b>Error:</b> ${escapeHtml(resolveError)}`, msg.message_id);
      return { handled: true, command, success: false, reason: resolveError };
    }

    if (!targetJob) {
      await this.sendMessageWithReplyFallback(
        chatId,
        '⚠️ <b>Error:</b> Could not match command to an active job. Reply to the verification card or include <code>#JOB-&lt;id&gt;</code>.',
        msg.message_id
      );
      return { handled: true, command, success: false, reason: 'Job unresolvable' };
    }

    if (command === '/inspect') {
      return this.executeInspect(targetJob, chatId, msg.message_id);
    }

    if (command === '/done') {
      const replyCheckpoint = this.extractCheckpointFromText(replyText);
      return this.executeDone(
        targetJob,
        senderId,
        senderUsername,
        chatId,
        msg.message_id,
        replyCheckpoint ?? targetJob.checkpoint_id ?? undefined,
        msg.reply_to_message?.message_id
      );
    }

    if (command === '/confirm_submitted') {
      return this.executeConfirmSubmitted(
        targetJob,
        senderId,
        senderUsername,
        chatId,
        msg.message_id,
        remainingArgs || undefined
      );
    }

    if (command === '/confirm_not_submitted') {
      return this.executeConfirmNotSubmitted(
        targetJob,
        senderId,
        senderUsername,
        chatId,
        msg.message_id,
        remainingArgs || undefined,
        confirmAbortFlag
      );
    }

    if (command === '/rejected') {
      return this.executeRejected(
        targetJob,
        senderId,
        senderUsername,
        chatId,
        msg.message_id,
        remainingArgs || 'Rejected by administrator'
      );
    }

    if (command === '/resolve') {
      return this.executeResolve(
        targetJob,
        senderId,
        senderUsername,
        chatId,
        msg.message_id,
        remainingArgs
      );
    }

    if (command === '/cancel') {
      const res = this.queueRepo.cancelJob({
        jobUuid: targetJob.job_uuid,
        reason: remainingArgs || 'Cancelled by administrator via Solver /cancel',
        operatorId: senderId,
        actor: 'ADMIN',
        allowActive: true,
      });
      if (!res.cancelled) {
        const ref = this.formatJobTag(targetJob);
        const hint =
          targetJob.status === CanonicalState.SUBMITTING
            ? ' Run <code>/force_unlock --ack-uncertain</code> first, then confirm submitted or not submitted.'
            : targetJob.status === CanonicalState.SUBMISSION_UNCERTAIN
              ? ` Use <code>/confirm_submitted ${ref}</code> or <code>/confirm_not_submitted ${ref}</code>.`
              : '';
        await this.sendMessageWithReplyFallback(
          chatId,
          `⚠️ Cannot cancel ${ref} in state <code>${escapeHtml(targetJob.status)}</code>.${hint}`,
          msg.message_id
        );
        return {
          handled: true,
          command,
          jobUuid: targetJob.job_uuid,
          success: false,
          reason: `Cannot cancel job in state ${targetJob.status}`,
        };
      }
      if (this.workerDaemon?.cancelActiveSession) {
        await this.workerDaemon.cancelActiveSession(targetJob.job_uuid, remainingArgs);
      } else if (this.workerDaemon?.terminateActiveSession) {
        await this.workerDaemon.terminateActiveSession(targetJob.job_uuid, res.orphanPid);
      } else {
        safeKillPid(res.orphanPid);
      }
      await this.sendMessageWithReplyFallback(
        chatId,
        `🚫 <b>Job Cancelled:</b> <code>#JOB-${escapeHtml(targetJob.job_uuid.slice(0, 8))}</code> aborted by @${escapeHtml(senderUsername)}.`,
        msg.message_id
      );
      return { handled: true, command, jobUuid: targetJob.job_uuid, success: true };
    }

    if (command === '/retry_archive') {
      return this.executeRetryArchive(targetJob, chatId, msg.message_id);
    }

    return { handled: false, success: false };
  }

  private async executeInspect(
    targetJob: QueueJobRecord,
    chatId: number,
    replyToMessageId?: number
  ): Promise<SolverCommandResult> {
    const safeError = targetJob.error_reason ? maskPiiValue('error', targetJob.error_reason) : 'None';
    const priorResolve = this.queueRepo.getResolveGuidanceHistory(targetJob.job_uuid);
    const debugInfo = [
      `🔍 <b>JOB INSPECTION:</b> ${this.formatJobTag(targetJob)}`,
      `• <b>Company:</b> ${escapeHtml(scrubCardSecrets(targetJob.company_name))}`,
      `• <b>Role:</b> ${escapeHtml(scrubCardSecrets(targetJob.role_title))}`,
      `• <b>Status:</b> <code>${escapeHtml(targetJob.status)}</code>`,
      `• <b>Leased By:</b> <code>${escapeHtml(targetJob.leased_by_worker || 'None')}</code>`,
      `• <b>Retries:</b> ${targetJob.retry_count}/${targetJob.max_retries}`,
      `• <b>Checkpoint:</b> <code>${escapeHtml(targetJob.checkpoint_id || 'None')}</code>`,
      `• <b>Prior /resolve Notes:</b> ${priorResolve.length}`,
      `• <b>Workspace:</b> <code>${escapeHtml(targetJob.workspace_dir || 'None')}</code>`,
      `• <b>Last Error:</b> <code>${escapeHtml(safeError)}</code>`,
    ].join('\n');

    await this.sendMessageWithReplyFallback(chatId, debugInfo, replyToMessageId);
    return { handled: true, command: '/inspect', jobUuid: targetJob.job_uuid, success: true };
  }

  private async executeDone(
    targetJob: QueueJobRecord,
    senderId: number,
    senderUsername: string,
    chatId: number,
    replyToMessageId?: number,
    providedCheckpointId?: string,
    repliedSolverMessageId?: number
  ): Promise<SolverCommandResult> {
    if (targetJob.status === CanonicalState.SUBMISSION_UNCERTAIN) {
      await this.sendMessageWithReplyFallback(
        chatId,
        `⚠️ Job <code>#JOB-${escapeHtml(targetJob.job_uuid.slice(0, 8))}</code> is in <code>SUBMISSION_UNCERTAIN</code>. Use <code>/confirm_submitted</code> or <code>/confirm_not_submitted</code> instead of <code>/done</code>.`,
        replyToMessageId
      );
      return {
        handled: true,
        command: '/done',
        jobUuid: targetJob.job_uuid,
        success: false,
        reason: 'Cannot use /done on SUBMISSION_UNCERTAIN',
      };
    }

    if (targetJob.status !== CanonicalState.PAUSED_WAITING_VERIFICATION) {
      await this.sendMessageWithReplyFallback(
        chatId,
        `⚠️ Job is in state <code>${escapeHtml(targetJob.status)}</code>, cannot authorize submit. Must be in <code>PAUSED_WAITING_VERIFICATION</code>.`,
        replyToMessageId
      );
      return {
        handled: true,
        command: '/done',
        jobUuid: targetJob.job_uuid,
        success: false,
        reason: `Invalid state ${targetJob.status} for /done`,
      };
    }

    if (
      repliedSolverMessageId !== undefined &&
      targetJob.solver_message_id !== null &&
      repliedSolverMessageId !== targetJob.solver_message_id
    ) {
      await this.sendMessageWithReplyFallback(
        chatId,
        '⚠️ <b>Stale Card Reply:</b> Reply to the latest verification card for this job.',
        replyToMessageId
      );
      return {
        handled: true,
        command: '/done',
        jobUuid: targetJob.job_uuid,
        success: false,
        reason: 'Stale solver_message_id',
      };
    }

    const expectedCheckpoint = targetJob.checkpoint_id;
    const effectiveCheckpoint = providedCheckpointId ?? expectedCheckpoint ?? undefined;
    if (!expectedCheckpoint || !effectiveCheckpoint || effectiveCheckpoint !== expectedCheckpoint) {
      await this.sendMessageWithReplyFallback(
        chatId,
        `⚠️ <b>Checkpoint Mismatch:</b> Approval rejected for <code>#JOB-${escapeHtml(targetJob.job_uuid.slice(0, 8))}</code>.`,
        replyToMessageId
      );
      return {
        handled: true,
        command: '/done',
        jobUuid: targetJob.job_uuid,
        success: false,
        reason: 'Checkpoint mismatch',
      };
    }

    const approvalNonceHash =
      targetJob.approval_nonce_hash !== null
        ? (this.workerDaemon?.getCheckpointNonceHash?.(targetJob.job_uuid, expectedCheckpoint) ??
          targetJob.approval_nonce_hash)
        : undefined;

    try {
      this.queueRepo.authorizeAndStartSubmission({
        jobUuid: targetJob.job_uuid,
        checkpointId: effectiveCheckpoint,
        approvalNonceHash,
        approvedBy: senderId,
        adminUsername: senderUsername,
        solverMessageId: targetJob.solver_message_id,
      });
    } catch (err: any) {
      await this.sendMessageWithReplyFallback(
        chatId,
        `⚠️ <b>Authorization Rejected:</b> ${escapeHtml(err?.message || String(err))}`,
        replyToMessageId
      );
      return {
        handled: true,
        command: '/done',
        jobUuid: targetJob.job_uuid,
        success: false,
        reason: err?.message || 'Authorization conflict',
      };
    }

    if (this.workerDaemon?.approveSubmission) {
      try {
        await this.workerDaemon.approveSubmission(targetJob.job_uuid, senderId, {
          checkpointId: effectiveCheckpoint,
          approvalNonceHash,
        });
      } catch (err: any) {
        // Because submission_intent_at is already durably persisted, mark SUBMISSION_UNCERTAIN rather than rolling back!
        const current = this.queueRepo.getByUuid(targetJob.job_uuid);
        if (current?.status === CanonicalState.SUBMITTING) {
          this.queueRepo.markSubmissionUncertain({
            jobUuid: targetJob.job_uuid,
            actor: 'SYSTEM',
            reason: `Worker dispatch error after submission intent: ${err?.message || String(err)}`,
          });
        }
        await this.sendMessageWithReplyFallback(
          chatId,
          `🚨 <b>Submission Outcome Uncertain:</b> Dispatch error after authorization for <code>#JOB-${escapeHtml(targetJob.job_uuid.slice(0, 8))}</code>: ${escapeHtml(err?.message || String(err))}. Verify portal and run <code>/confirm_submitted</code> or <code>/confirm_not_submitted</code>.`,
          replyToMessageId
        );
        return {
          handled: true,
          command: '/done',
          jobUuid: targetJob.job_uuid,
          success: false,
          reason: err?.message || 'Worker approval dispatch failed',
        };
      }
    }

    await this.sendMessageWithReplyFallback(
      chatId,
      `✅ <b>Submission Authorized:</b> Permission granted by @${escapeHtml(senderUsername)} for <code>#JOB-${escapeHtml(targetJob.job_uuid.slice(0, 8))}</code> (${escapeHtml(scrubCardSecrets(targetJob.company_name))}). Submitting...`,
      replyToMessageId
    );
    return { handled: true, command: '/done', jobUuid: targetJob.job_uuid, success: true };
  }

  private async executeConfirmSubmitted(
    targetJob: QueueJobRecord,
    senderId: number,
    senderUsername: string,
    chatId: number,
    replyToMessageId?: number,
    notes?: string
  ): Promise<SolverCommandResult> {
    if (targetJob.status !== CanonicalState.SUBMISSION_UNCERTAIN) {
      await this.sendMessageWithReplyFallback(
        chatId,
        `⚠️ Job <code>#JOB-${escapeHtml(targetJob.job_uuid.slice(0, 8))}</code> is in <code>${escapeHtml(targetJob.status)}</code>, not <code>SUBMISSION_UNCERTAIN</code>.`,
        replyToMessageId
      );
      return {
        handled: true,
        command: '/confirm_submitted',
        jobUuid: targetJob.job_uuid,
        success: false,
        reason: `Job not in SUBMISSION_UNCERTAIN (${targetJob.status})`,
      };
    }

    let updated: QueueJobRecord;
    try {
      updated = this.queueRepo.resolveUncertainOutcome({
        jobUuid: targetJob.job_uuid,
        outcome: 'confirmed_submitted',
        adminId: senderId,
        adminUsername: senderUsername,
        notes: notes || 'Admin confirmed external submission succeeded',
        candidateFingerprint: this.resolveCandidateFingerprint(),
      });
    } catch (err: any) {
      await this.sendMessageWithReplyFallback(
        chatId,
        `⚠️ <b>Confirmation Failed:</b> ${escapeHtml(err?.message || String(err))}`,
        replyToMessageId
      );
      return {
        handled: true,
        command: '/confirm_submitted',
        jobUuid: targetJob.job_uuid,
        success: false,
        reason: err?.message || 'Confirm submitted conflict',
      };
    }

    await this.sendMessageWithReplyFallback(
      chatId,
      `✅ <b>Submission Confirmed:</b> <code>#JOB-${escapeHtml(updated.job_uuid.slice(0, 8))}</code> recorded in submission ledger (<code>COMPLETING</code>). Archiving and finalizing to <code>DONE</code>...`,
      replyToMessageId
    );
    return { handled: true, command: '/confirm_submitted', jobUuid: updated.job_uuid, success: true };
  }

  private async executeConfirmNotSubmitted(
    targetJob: QueueJobRecord,
    senderId: number,
    senderUsername: string,
    chatId: number,
    replyToMessageId?: number,
    notes?: string,
    forceAbort: boolean = false
  ): Promise<SolverCommandResult> {
    if (targetJob.status !== CanonicalState.SUBMISSION_UNCERTAIN) {
      await this.sendMessageWithReplyFallback(
        chatId,
        `⚠️ Job <code>#JOB-${escapeHtml(targetJob.job_uuid.slice(0, 8))}</code> is in <code>${escapeHtml(targetJob.status)}</code>, not <code>SUBMISSION_UNCERTAIN</code>.`,
        replyToMessageId
      );
      return {
        handled: true,
        command: '/confirm_not_submitted',
        jobUuid: targetJob.job_uuid,
        success: false,
        reason: `Job not in SUBMISSION_UNCERTAIN (${targetJob.status})`,
      };
    }

    const abortRequested =
      forceAbort || Boolean(notes && /(?:^|\s)--abort(?:\s|$)/i.test(notes));
    const cleanedNotes = notes
      ? notes.replace(/(?:^|\s)--abort(?=\s|$)/gi, ' ').trim()
      : '';
    const reason = cleanedNotes || 'Admin confirmed external submission did not occur';

    let updated: QueueJobRecord;
    try {
      updated = this.queueRepo.resolveUncertainOutcome({
        jobUuid: targetJob.job_uuid,
        outcome: 'confirmed_not_submitted',
        adminId: senderId,
        adminUsername: senderUsername,
        notes: reason,
        retryIfPossible: !abortRequested,
      });
    } catch (err: any) {
      await this.sendMessageWithReplyFallback(
        chatId,
        `⚠️ <b>Confirmation Failed:</b> ${escapeHtml(err?.message || String(err))}`,
        replyToMessageId
      );
      return {
        handled: true,
        command: '/confirm_not_submitted',
        jobUuid: targetJob.job_uuid,
        success: false,
        reason: err?.message || 'Confirm not submitted conflict',
      };
    }

    const tag = this.formatJobTag(updated);
    if (updated.status === CanonicalState.QUEUED) {
      await this.sendMessageWithReplyFallback(
        chatId,
        `🔄 <b>Confirmed Not Submitted — Resolving:</b> ${tag} (attempt ${updated.retry_count}/${updated.max_retries}) did not submit externally and has been re-queued to resolve &amp; retry.\nUse <code>/rejected ${tag}</code> or <code>/confirm_not_submitted --abort ${tag}</code> to abort permanently.`,
        replyToMessageId
      );
      return { handled: true, command: '/confirm_not_submitted', jobUuid: updated.job_uuid, success: true };
    }

    await this.archiveAbortedIfWorkspaceExists(updated, reason);

    await this.sendMessageWithReplyFallback(
      chatId,
      `🚫 <b>Confirmed Not Submitted (Aborted):</b> ${tag} transitioned to <code>ABORTED</code> and queue lock released.`,
      replyToMessageId
    );
    return { handled: true, command: '/confirm_not_submitted', jobUuid: updated.job_uuid, success: true };
  }

  private async executeRejected(
    targetJob: QueueJobRecord,
    senderId: number,
    senderUsername: string,
    chatId: number,
    replyToMessageId?: number,
    reason: string = 'Rejected by administrator'
  ): Promise<SolverCommandResult> {
    if (
      targetJob.status === CanonicalState.SUBMISSION_UNCERTAIN ||
      targetJob.status === CanonicalState.SUBMITTING ||
      targetJob.status === CanonicalState.COMPLETING ||
      targetJob.status === CanonicalState.DONE ||
      targetJob.status === CanonicalState.REJECTED ||
      targetJob.status === CanonicalState.ABORTED
    ) {
      const ref = this.formatJobTag(targetJob);
      const hint =
        targetJob.status === CanonicalState.SUBMISSION_UNCERTAIN
          ? ` Use <code>/confirm_not_submitted --abort ${ref}</code> (aborts), <code>/confirm_not_submitted ${ref}</code> (retries), or <code>/confirm_submitted ${ref}</code>.`
          : targetJob.status === CanonicalState.SUBMITTING
            ? ` Run <code>/force_unlock --ack-uncertain</code> first, then <code>/confirm_not_submitted --abort ${ref}</code>.`
            : '';
      await this.sendMessageWithReplyFallback(
        chatId,
        `⚠️ Cannot reject job ${ref} in state <code>${escapeHtml(targetJob.status)}</code>.${hint}`,
        replyToMessageId
      );
      return {
        handled: true,
        command: '/rejected',
        jobUuid: targetJob.job_uuid,
        success: false,
        reason: `Cannot reject job in state ${targetJob.status}`,
      };
    }

    let updated: QueueJobRecord;
    try {
      updated = this.queueRepo.transition({
        jobUuid: targetJob.job_uuid,
        fromStatus: targetJob.status,
        toStatus: CanonicalState.REJECTED,
        actor: 'ADMIN',
        operatorId: senderId,
        reason,
        patch: {
          command: '/rejected',
          adminUsername: senderUsername,
          notes: reason,
        },
      });
    } catch (err: any) {
      await this.sendMessageWithReplyFallback(
        chatId,
        `⚠️ <b>Rejection Failed:</b> ${escapeHtml(err?.message || String(err))}`,
        replyToMessageId
      );
      return {
        handled: true,
        command: '/rejected',
        jobUuid: targetJob.job_uuid,
        success: false,
        reason: err?.message || 'Rejection failed',
      };
    }

    if (this.workerDaemon?.terminateActiveSession) {
      await this.workerDaemon.terminateActiveSession(targetJob.job_uuid, targetJob.worker_pid).catch(() => {});
    } else if (this.workerDaemon?.rejectSubmission) {
      await this.workerDaemon.rejectSubmission(targetJob.job_uuid, senderId, reason).catch(() => {});
    } else {
      safeKillPid(targetJob.worker_pid);
    }

    await this.archiveAbortedIfWorkspaceExists(updated, reason);

    await this.sendMessageWithReplyFallback(
      chatId,
      `❌ <b>Application Rejected:</b> Job <code>#JOB-${escapeHtml(targetJob.job_uuid.slice(0, 8))}</code> rejected by @${escapeHtml(senderUsername)}. Reason: <i>${escapeHtml(scrubCardSecrets(reason))}</i>. Queue lock released.`,
      replyToMessageId
    );
    return { handled: true, command: '/rejected', jobUuid: targetJob.job_uuid, success: true };
  }

  private async executeResolve(
    targetJob: QueueJobRecord,
    senderId: number,
    senderUsername: string,
    chatId: number,
    replyToMessageId?: number,
    notes: string = ''
  ): Promise<SolverCommandResult> {
    if (
      targetJob.status !== CanonicalState.PAUSED_WAITING_VERIFICATION &&
      targetJob.status !== CanonicalState.AWAITING_INPUT &&
      targetJob.status !== CanonicalState.SUBMISSION_UNCERTAIN
    ) {
      const ref = this.formatJobTag(targetJob);
      const hint =
        targetJob.status === CanonicalState.COMPLETING
          ? ' Use <code>/retry_archive</code> if archival failed.'
          : targetJob.status === CanonicalState.SUBMITTING
            ? ` Run <code>/force_unlock --ack-uncertain</code> if submission stalled, then resolve or confirm via <code>/confirm_submitted ${ref}</code> or <code>/confirm_not_submitted ${ref}</code>.`
            : '';
      await this.sendMessageWithReplyFallback(
        chatId,
        `⚠️ Job is in state <code>${escapeHtml(targetJob.status)}</code>; <code>/resolve</code> is valid only in <code>PAUSED_WAITING_VERIFICATION</code>, <code>AWAITING_INPUT</code>, or <code>SUBMISSION_UNCERTAIN</code>.${hint}`,
        replyToMessageId
      );
      return {
        handled: true,
        command: '/resolve',
        jobUuid: targetJob.job_uuid,
        success: false,
        reason: `Invalid state ${targetJob.status} for /resolve`,
      };
    }

    const trimmedNotes = notes.trim();
    if (!trimmedNotes) {
      await this.sendMessageWithReplyFallback(
        chatId,
        `⚠️ <b>Instructions Required:</b> Provide guidance, e.g. <code>/resolve #JOB-${escapeHtml(targetJob.job_uuid.slice(0, 8))} Set notice period to Immediate</code>.`,
        replyToMessageId
      );
      return {
        handled: true,
        command: '/resolve',
        jobUuid: targetJob.job_uuid,
        success: false,
        reason: 'Empty /resolve instructions',
      };
    }

    if (CONTRADICTORY_COMMAND_RE.test(trimmedNotes)) {
      await this.sendMessageWithReplyFallback(
        chatId,
        '⚠️ <b>Contradictory Instructions Rejected:</b> <code>/resolve</code> guidance cannot contain embedded control commands like <code>/done</code> or <code>/rejected</code>.',
        replyToMessageId
      );
      return {
        handled: true,
        command: '/resolve',
        jobUuid: targetJob.job_uuid,
        success: false,
        reason: 'Contradictory command token inside /resolve guidance',
      };
    }

    if (targetJob.status === CanonicalState.SUBMISSION_UNCERTAIN) {
      let retried: QueueJobRecord;
      try {
        retried = this.queueRepo.resolveUncertainOutcome({
          jobUuid: targetJob.job_uuid,
          outcome: 'confirmed_not_submitted',
          adminId: senderId,
          adminUsername: senderUsername,
          notes: trimmedNotes,
          command: '/resolve',
          retryIfPossible: true,
          incrementRetry: false,
          bypassRetryCap: true,
        });
      } catch (err: any) {
        await this.sendMessageWithReplyFallback(
          chatId,
          `⚠️ <b>Resolve Failed:</b> ${escapeHtml(err?.message || String(err))}`,
          replyToMessageId
        );
        return {
          handled: true,
          command: '/resolve',
          jobUuid: targetJob.job_uuid,
          success: false,
          reason: err?.message || 'Resolve from SUBMISSION_UNCERTAIN failed',
        };
      }

      const shortUuid = retried.job_uuid.slice(0, 8);
      await this.sendMessageWithReplyFallback(
        chatId,
        `✏️ <b>Resolution Queued:</b> Guidance applied for ${this.formatJobTag(retried)}. Re-queued to resolve &amp; retry immediately with your instructions.`,
        replyToMessageId,
        {
          inline_keyboard: [
            [
              {
                text: '💾 Save Answers for Future Forms',
                callback_data: `save_ans:${shortUuid}`,
              },
            ],
          ],
        }
      );
      return { handled: true, command: '/resolve', jobUuid: retried.job_uuid, success: true };
    }

    this.workerDaemon?.beginResuming?.(targetJob.job_uuid);

    try {
      this.queueRepo.transition({
        jobUuid: targetJob.job_uuid,
        fromStatus: targetJob.status,
        toStatus: CanonicalState.RUNNING,
        actor: 'ADMIN',
        operatorId: senderId,
        reason: trimmedNotes,
        patch: {
          command: '/resolve',
          adminUsername: senderUsername,
          notes: trimmedNotes,
          checkpointId: null,
          approvalNonceHash: null,
          approvalExpiresAt: null,
        },
      });
    } catch (err: any) {
      await this.sendMessageWithReplyFallback(
        chatId,
        `⚠️ <b>Resolve Failed:</b> ${escapeHtml(err?.message || String(err))}`,
        replyToMessageId
      );
      return {
        handled: true,
        command: '/resolve',
        jobUuid: targetJob.job_uuid,
        success: false,
        reason: err?.message || 'Resolve failed',
      };
    }

    if (this.workerDaemon?.forwardResolveGuidance) {
      let forwarded = false;
      let forwardError: string | undefined;
      try {
        forwarded = await this.workerDaemon.forwardResolveGuidance(targetJob.job_uuid, trimmedNotes);
      } catch (err: any) {
        forwardError = err?.message || String(err);
        console.error(`[solver] forwardResolveGuidance failed for ${targetJob.job_uuid}:`, err);
      }

      if (!forwarded) {
        try {
          const latest = this.queueRepo.getByUuid(targetJob.job_uuid);
          if (latest && latest.status === CanonicalState.RUNNING) {
            this.queueRepo.transition({
              jobUuid: targetJob.job_uuid,
              fromStatus: CanonicalState.RUNNING,
              toStatus: targetJob.status,
              actor: 'SYSTEM',
              reason: `Failed to resume worker after /resolve: ${forwardError || 'worker session unavailable'}`,
            });
          }
        } catch {
          // Best-effort rollback
        }
        await this.sendMessageWithReplyFallback(
          chatId,
          `⚠️ <b>Failed to Resume Worker:</b> <code>#JOB-${escapeHtml(targetJob.job_uuid.slice(0, 8))}</code> could not receive instructions (${escapeHtml(forwardError || 'no active session')}). Job remains in <code>${escapeHtml(targetJob.status)}</code>.`,
          replyToMessageId
        );
        return {
          handled: true,
          command: '/resolve',
          jobUuid: targetJob.job_uuid,
          success: false,
          reason: forwardError || 'Worker guidance dispatch failed',
        };
      }
    }

    const shortUuid = targetJob.job_uuid.slice(0, 8);
    await this.sendMessageWithReplyFallback(
      chatId,
      `✏️ <b>Instructions Injected:</b> Guidance applied for ${this.formatJobTag(targetJob)}. Agent will adjust fields and capture a fresh checkpoint.`,
      replyToMessageId,
      {
        inline_keyboard: [
          [
            {
              text: '💾 Save Answers for Future Forms',
              callback_data: `save_ans:${shortUuid}`,
            },
          ],
        ],
      }
    );
    return { handled: true, command: '/resolve', jobUuid: targetJob.job_uuid, success: true };
  }

  private async executeRetryArchive(
    targetJob: QueueJobRecord,
    chatId: number,
    replyToMessageId?: number
  ): Promise<SolverCommandResult> {
    if (targetJob.status !== CanonicalState.COMPLETING) {
      await this.sendMessageWithReplyFallback(
        chatId,
        `⚠️ <code>/retry_archive</code> requires job in <code>COMPLETING</code> state (currently <code>${escapeHtml(targetJob.status)}</code>).`,
        replyToMessageId
      );
      return {
        handled: true,
        command: '/retry_archive',
        jobUuid: targetJob.job_uuid,
        success: false,
        reason: `Job not in COMPLETING state (${targetJob.status})`,
      };
    }

    try {
      let archivePath: string | undefined;
      if (this.archiveBridge?.retryArchive) {
        const res = await this.archiveBridge.retryArchive(targetJob);
        if (!res.success) {
          throw new Error('Archive bridge retry returned success=false');
        }
        archivePath = res.archivePath;
      } else {
        const wm = new WorkspaceManager(this.config.paths.workspaceRoot);
        const paths = wm.getWorkspacePaths(targetJob.job_uuid);
        const payload = JSON.parse(targetJob.canonical_payload_json) as CanonicalJobPosting;
        const packager = new ZipPackager(this.db, this.config.paths.archiveDir);
        const res = await packager.packageAndVerifyArchive(targetJob, paths, payload);
        archivePath = res.archivePath;
        wm.cleanupWorkspace(targetJob.job_uuid);
      }

      await this.sendMessageWithReplyFallback(
        chatId,
        `💾 <b>Archive Completed:</b> <code>#JOB-${escapeHtml(targetJob.job_uuid.slice(0, 8))}</code> archived${archivePath ? ` to <code>${escapeHtml(archivePath)}</code>` : ''} and transitioned to <code>DONE</code>.`,
        replyToMessageId
      );
      return { handled: true, command: '/retry_archive', jobUuid: targetJob.job_uuid, success: true };
    } catch (err: any) {
      await this.sendMessageWithReplyFallback(
        chatId,
        `⚠️ <b>Archive Retry Failed:</b> ${escapeHtml(err?.message || String(err))}`,
        replyToMessageId
      );
      return {
        handled: true,
        command: '/retry_archive',
        jobUuid: targetJob.job_uuid,
        success: false,
        reason: err?.message || 'Archive retry failed',
      };
    }
  }
}
