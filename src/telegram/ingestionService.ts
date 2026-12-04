import fs from 'node:fs';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type { AppConfig } from '../config/types.ts';
import { validateJobPosting, type UserInstructions } from '../config/schemas.ts';
import { recordAuditEvent } from '../db/auditRepo.ts';
import { QueueRepository } from '../db/queueRepo.ts';
import { DisambiguationRepo } from '../db/disambiguationRepo.ts';
import { SubmissionLedgerRepo } from '../db/submissionLedgerRepo.ts';
import { cacheMessage, getCachedMessage, pruneAgedMessages } from '../db/messageCacheRepo.ts';
import { computeProfileFingerprint, loadCandidateProfile } from '../domain/candidate.ts';
import { computeDedupHash, normalizeCanonicalUrl } from '../domain/payload.ts';
import { CanonicalState } from '../domain/states.ts';
import { isReplyTargetNotFoundError, TelegramBotClient, TELEGRAM_MAX_FILE_BYTES } from './client.ts';
import type {
  InlineKeyboardMarkup,
  TelegramCallbackQuery,
  TelegramForwardOrigin,
  TelegramMessage,
  TelegramMessageEntity,
} from './types.ts';
import {
  assembleCanonicalJobPosting,
  classifyUrlChannel,
  disambiguateJobPost,
  isApplyitCommand,
  isCancelCommand,
  parseApplyitCommand,
  parseSlashCommand,
  resolveCanonicalUrl,
  validateExternalUrl,
  type ApplyitCommand,
  type ExtractedJobSection,
  type SsrfOptions,
} from './parser.ts';
import { stageAttachment } from './attachmentVault.ts';
import { escapeHtml, formatDisambiguationCard, formatTicketCard } from './cards.ts';

export type IngestionStatus =
  | 'ENQUEUED'
  | 'DUPLICATE'
  | 'DISAMBIGUATION_REQUIRED'
  | 'BACKPRESSURE_REJECTED'
  | 'UNAUTHORIZED'
  | 'IGNORED'
  | 'CANCELLED'
  | 'ERROR';

export interface IngestionResult {
  handled: boolean;
  status: IngestionStatus;
  jobUuid?: string;
  errorMessage?: string;
  callbackAnswered?: boolean;
}

export interface IngestionServiceOptions {
  ssrfOptions?: SsrfOptions;
}

const SHORTENER_HOSTS = new Set([
  'bit.ly',
  'tinyurl.com',
  't.co',
  'lnkd.in',
  'rb.gy',
  'cutt.ly',
  'ow.ly',
  'is.gd',
  'goo.gl',
  'shorturl.at',
  'forms.gle',
]);

function shouldExpandRedirectUrl(rawUrl: string, ssrfOptions?: SsrfOptions): boolean {
  try {
    const parsed = new URL(rawUrl);
    if (ssrfOptions?.allowedOrigins?.some((o) => {
      try {
        return new URL(o).origin === parsed.origin;
      } catch {
        return o === parsed.origin;
      }
    })) {
      return true;
    }
    const host = parsed.hostname.toLowerCase();
    if (SHORTENER_HOSTS.has(host)) return true;
    if (/\/(short|redirect|r|go|track)\b/i.test(parsed.pathname)) return true;
    return false;
  } catch {
    return false;
  }
}

function extractDisambiguationCommandAndProvenance(rawJson: string): {
  command: ApplyitCommand;
  postSource: 'TELEGRAM_LIVE' | 'LOCAL_CACHE_FALLBACK';
  forwardOrigin: TelegramForwardOrigin | null;
} {
  try {
    const parsed = JSON.parse(rawJson) as Record<string, unknown>;
    const rawProv = parsed?._provenance as
      | { postSource?: unknown; forwardOrigin?: TelegramForwardOrigin | null }
      | undefined;
    const { _provenance: _ignored, ...rest } = parsed ?? {};
    const postSource =
      rawProv?.postSource === 'LOCAL_CACHE_FALLBACK' ? 'LOCAL_CACHE_FALLBACK' : 'TELEGRAM_LIVE';
    const forwardOrigin =
      rawProv && rawProv.forwardOrigin && typeof rawProv.forwardOrigin === 'object'
        ? rawProv.forwardOrigin
        : null;
    return {
      command: rest as unknown as ApplyitCommand,
      postSource,
      forwardOrigin,
    };
  } catch {
    return {
      command: parseApplyitCommand('/applyit'),
      postSource: 'TELEGRAM_LIVE',
      forwardOrigin: null,
    };
  }
}

export class IngestionService {
  private db: DatabaseSync;
  private config: AppConfig;
  private queueRepo: QueueRepository;
  private disambiguationRepo: DisambiguationRepo;
  private submissionLedgerRepo: SubmissionLedgerRepo;
  private botClient: TelegramBotClient;
  private ssrfOptions: SsrfOptions;
  private lastPrunedAtMs = 0;
  private userActionTimestamps = new Map<number, number[]>();

  constructor(
    db: DatabaseSync,
    config: AppConfig,
    botClient?: TelegramBotClient,
    options?: IngestionServiceOptions
  ) {
    this.db = db;
    this.config = config;
    this.queueRepo = new QueueRepository(db);
    this.disambiguationRepo = new DisambiguationRepo(db);
    this.submissionLedgerRepo = new SubmissionLedgerRepo(db);
    this.botClient =
      botClient ||
      new TelegramBotClient(config.telegram.ingestionBotToken, undefined, {
        apiBaseUrl: config.telegram.apiBaseUrl,
      });
    this.ssrfOptions = options?.ssrfOptions ?? {};
  }

  private maybePruneMaintenance(): void {
    const now = Date.now();
    if (now - this.lastPrunedAtMs < 60 * 60 * 1000) return;
    this.lastPrunedAtMs = now;
    try {
      pruneAgedMessages(this.db, 7);
      this.disambiguationRepo.expireStaleSessions(now);
    } catch {
      // non-fatal maintenance cleanup
    }
  }

  private isAuthorizedUser(userId: number): boolean {
    const admins = this.config.telegram.adminUserIds;
    return Array.isArray(admins) && admins.length > 0 && userId > 0 && admins.includes(userId);
  }

  private isAllowedPrimaryChat(chatId: number): boolean {
    const primary = this.config.telegram.primaryChatId;
    return primary !== 0 && chatId === primary;
  }

  private checkRateLimit(userId: number): boolean {
    const maxActions = this.config.telegram.perUserRateLimitMax ?? 10;
    const windowSec = this.config.telegram.perUserRateLimitWindowSec ?? 60;
    if (maxActions <= 0 || windowSec <= 0) return true;

    const now = Date.now();
    const cutoff = now - windowSec * 1000;
    const history = (this.userActionTimestamps.get(userId) ?? []).filter((ts) => ts > cutoff);
    if (history.length >= maxActions) {
      this.userActionTimestamps.set(userId, history);
      return false;
    }
    history.push(now);
    this.userActionTimestamps.set(userId, history);
    return true;
  }

  private resolveCandidateFingerprint(): string {
    try {
      const profile = loadCandidateProfile(this.config.paths.configDir);
      return computeProfileFingerprint(profile);
    } catch {
      return 'default_candidate';
    }
  }

  private persistTicketMessage(jobUuid: string, ticketChatId: number, ticketMessageId: number): void {
    this.db
      .prepare(
        'UPDATE queue_jobs SET ticket_chat_id = ?, ticket_message_id = ?, updated_at = CURRENT_TIMESTAMP WHERE job_uuid = ?'
      )
      .run(ticketChatId, ticketMessageId, jobUuid);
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

  async handleEditedMessage(msg: TelegramMessage): Promise<IngestionResult> {
    return this.handleIncomingMessage(msg, { isEdit: true });
  }

  /**
   * Main entry point when a Telegram message is received in the primary ingestion channel.
   */
  async handleIncomingMessage(
    msg: TelegramMessage,
    opts?: { isEdit?: boolean }
  ): Promise<IngestionResult> {
    const chatId = msg.chat.id;
    const text = msg.text || msg.caption || '';
    const senderId = msg.from?.id || 0;
    const senderUsername = msg.from?.username || msg.from?.first_name || 'User';

    // 1. Strict chat binding (silently ignore messages from wrong groups or DMs)
    if (!this.isAllowedPrimaryChat(chatId)) {
      return { handled: false, status: 'IGNORED' };
    }

    // 2. Snapshot into message history cache (preserving entities & edits)
    const rawEntities = msg.entities || msg.caption_entities;
    const forwardFromChatId =
      msg.forward_from_chat?.id ?? msg.forward_origin?.chat?.id ?? null;

    cacheMessage(
      this.db,
      chatId,
      msg.message_id,
      senderId,
      senderUsername,
      text,
      rawEntities ? JSON.stringify(rawEntities) : null,
      forwardFromChatId,
      { isEdit: Boolean(opts?.isEdit) }
    );
    this.maybePruneMaintenance();

    // Edits of non-command posts only refresh the cache without re-triggering
    const isApply = isApplyitCommand(text);
    const isCancel = isCancelCommand(text);
    if (opts?.isEdit && !isApply && !isCancel) {
      return { handled: true, status: 'IGNORED' };
    }

    if (!isApply && !isCancel) {
      return { handled: false, status: 'IGNORED' };
    }

    // 3. Fail-closed RBAC check: silent ignore (zero reply noise, zero queue_jobs FK pollution)
    if (!this.isAuthorizedUser(senderId)) {
      console.warn(
        JSON.stringify({
          event: 'unauthorized_ingestion_attempt',
          chatId,
          senderId,
          command: parseSlashCommand(text)?.command ?? 'unknown',
          ts: new Date().toISOString(),
        })
      );
      return { handled: true, status: 'UNAUTHORIZED' };
    }

    // 4. Per-user rate limiting
    if (!this.checkRateLimit(senderId)) {
      await this.sendMessageWithReplyFallback(
        chatId,
        '⚠️ <b>Rate Limit Exceeded:</b> Too many requests in a short window. Please wait a moment.',
        msg.message_id
      );
      return { handled: true, status: 'BACKPRESSURE_REJECTED', errorMessage: 'Rate limit exceeded' };
    }

    // 5. Handle /cancel command
    if (isCancel) {
      return this.handleCancelCommand(msg, text, chatId, senderId);
    }

    // 6. Parse /applyit command flags
    const command = parseApplyitCommand(text);
    if (command.parseErrors.length > 0) {
      await this.sendMessageWithReplyFallback(
        chatId,
        `⚠️ <b>Invalid Command Flags:</b> ${escapeHtml(command.parseErrors.join('; '))}`,
        msg.message_id
      );
      return { handled: true, status: 'ERROR', errorMessage: command.parseErrors.join('; ') };
    }

    // 7. Handle active disambiguation text shortcut (/applyit <idx> without reply)
    if (!msg.reply_to_message && command.subIndex !== undefined) {
      const activeSession = this.disambiguationRepo.findActiveForUser(chatId, senderId);
      if (activeSession) {
        return this.completeDisambiguationSelection(
          activeSession.token,
          command.subIndex,
          senderId,
          senderUsername,
          chatId,
          msg.message_id,
          command,
          msg.document
        );
      }
    }

    // 8. Must be a reply to a job post
    const parentMsg = msg.reply_to_message;
    if (!parentMsg) {
      await this.sendMessageWithReplyFallback(
        chatId,
        '⚠️ <b>Error:</b> Please reply directly to a job posting message with <code>/applyit</code>.',
        msg.message_id
      );
      return { handled: true, status: 'ERROR', errorMessage: 'No reply target' };
    }

    // 9. Extract parent job post text/entities/forward origin, falling back to 7-day SQLite cache
    let parentText = parentMsg.text || parentMsg.caption || '';
    let parentEntities: TelegramMessageEntity[] | undefined =
      parentMsg.entities || parentMsg.caption_entities;
    let forwardOrigin: TelegramForwardOrigin | null =
      parentMsg.forward_origin ??
      (parentMsg.forward_from_chat
        ? { type: 'chat', chat: parentMsg.forward_from_chat, date: parentMsg.forward_date }
        : null);
    let postSource: 'TELEGRAM_LIVE' | 'LOCAL_CACHE_FALLBACK' = 'TELEGRAM_LIVE';

    if (!parentText.trim()) {
      const cached = getCachedMessage(this.db, chatId, parentMsg.message_id);
      if (cached && cached.message_text.trim()) {
        parentText = cached.message_text;
        postSource = 'LOCAL_CACHE_FALLBACK';
        if (!parentEntities && cached.raw_entities_json) {
          try {
            const parsedEnt = JSON.parse(cached.raw_entities_json);
            if (Array.isArray(parsedEnt)) parentEntities = parsedEnt;
          } catch {
            // ignore malformed cached entities
          }
        }
        if (!forwardOrigin && cached.forward_from_chat_id) {
          forwardOrigin = {
            type: 'chat',
            chat: { id: cached.forward_from_chat_id, type: 'channel' },
          };
        }
      }
    }

    if (!parentText.trim()) {
      await this.sendMessageWithReplyFallback(
        chatId,
        '⚠️ <b>Error:</b> Could not retrieve the parent job posting text. The message may have been deleted before caching.',
        msg.message_id
      );
      return { handled: true, status: 'ERROR', errorMessage: 'Parent text unavailable' };
    }

    // 10. Disambiguate multi-job posts (CONF-06 / TC-02)
    const disambiguation = disambiguateJobPost(parentText, command, parentEntities);
    if (disambiguation.invalidSelectionError) {
      await this.sendMessageWithReplyFallback(
        chatId,
        `⚠️ <b>Invalid Selection:</b> ${escapeHtml(disambiguation.invalidSelectionError)}`,
        msg.message_id
      );
      return { handled: true, status: 'ERROR', errorMessage: disambiguation.invalidSelectionError };
    }

    if (disambiguation.needsUserChoice) {
      const session = this.disambiguationRepo.createSession({
        chatId,
        userId: senderId,
        messageId: msg.message_id,
        parentMessageId: parentMsg.message_id,
        rawPostText: parentText,
        candidatesJson: JSON.stringify(disambiguation.candidateJobs),
        commandOptionsJson: JSON.stringify({
          ...command,
          _provenance: {
            postSource,
            forwardOrigin,
          },
        }),
        ttlMs: 10 * 60 * 1000,
      });
      const card = formatDisambiguationCard(disambiguation.candidateJobs, session.token);
      const promptMsg = await this.sendMessageWithReplyFallback(chatId, card.text, msg.message_id, card.keyboard);
      this.disambiguationRepo.setPromptMessageId(session.token, promptMsg.message_id);
      return { handled: true, status: 'DISAMBIGUATION_REQUIRED' };
    }

    const selectedJobSection = disambiguation.selectedJob!;
    return this.processSelectedJobSection({
      selectedJobSection,
      command,
      parentText,
      parentMessageId: parentMsg.message_id,
      forwardOrigin,
      postSource,
      isMultiJob: disambiguation.isMultiJob,
      chatId,
      triggerMessageId: msg.message_id,
      replyTriggerText: text,
      senderId,
      senderUsername,
      document: msg.document,
    });
  }

  private async handleCancelCommand(
    msg: TelegramMessage,
    text: string,
    chatId: number,
    senderId: number
  ): Promise<IngestionResult> {
    const slash = parseSlashCommand(text);
    const arg = slash?.argsText.split(/\s+/)[0] || '';
    const replyText = msg.reply_to_message?.text || msg.reply_to_message?.caption || '';

    let targetJob = null;
    if (arg) {
      const isTwoDigit = /^#?\d{1,2}$/.test(arg);
      const shortId = arg.replace(/^#?JOB-/i, '').trim();
      if (!isTwoDigit && !/^[0-9a-f-]{4,}$/i.test(shortId)) {
        await this.sendMessageWithReplyFallback(
          chatId,
          '⚠️ <b>Invalid Ticket ID:</b> Usage: <code>/cancel 01</code> or <code>/cancel #JOB-&lt;id&gt;</code>',
          msg.message_id
        );
        return { handled: true, status: 'ERROR', errorMessage: 'Invalid ticket ID' };
      }
      try {
        targetJob = this.queueRepo.getByShortUuid(isTwoDigit ? arg : shortId);
      } catch (err: any) {
        await this.sendMessageWithReplyFallback(
          chatId,
          `⚠️ <b>Ambiguous Ticket ID:</b> ${escapeHtml(err?.message || 'Specify more characters')}`,
          msg.message_id
        );
        return { handled: true, status: 'ERROR', errorMessage: 'Ambiguous ticket ID' };
      }
    } else if (replyText.includes('#JOB-')) {
      const m = replyText.match(/#JOB-([a-f0-9-]{4,36})/i);
      if (m) {
        targetJob = this.queueRepo.getByShortUuid(m[1]);
      }
    } else if (/#\d{2}\b/.test(replyText)) {
      const m = replyText.match(/#(\d{2})\b/);
      if (m) {
        targetJob = this.queueRepo.getByShortUuid(m[1]);
      }
    } else {
      // Cancel active disambiguation session if user has one pending
      const activeDisambig = this.disambiguationRepo.findActiveForUser(chatId, senderId);
      if (activeDisambig) {
        this.disambiguationRepo.cancelSession(activeDisambig.token);
        await this.sendMessageWithReplyFallback(
          chatId,
          '🚫 Pending job selection cancelled.',
          msg.message_id
        );
        return { handled: true, status: 'CANCELLED' };
      }
    }

    if (!targetJob) {
      await this.sendMessageWithReplyFallback(
        chatId,
        '⚠️ <b>Ticket Not Found:</b> Provide a valid ticket ID e.g. <code>/cancel #JOB-1234abcd</code>.',
        msg.message_id
      );
      return { handled: true, status: 'ERROR', errorMessage: 'Ticket not found' };
    }

    const cancelled = this.queueRepo.cancelQueued(
      targetJob.job_uuid,
      'Cancelled by applicant via /cancel',
      senderId
    );
    if (!cancelled) {
      await this.sendMessageWithReplyFallback(
        chatId,
        `⚠️ Cannot cancel <code>#JOB-${escapeHtml(targetJob.job_uuid.slice(0, 8))}</code>: job is currently <code>${escapeHtml(targetJob.status)}</code>.`,
        msg.message_id
      );
      return {
        handled: true,
        status: 'ERROR',
        jobUuid: targetJob.job_uuid,
        errorMessage: `Job in state ${targetJob.status} cannot be cancelled via primary /cancel`,
      };
    }

    await this.sendMessageWithReplyFallback(
      chatId,
      `🚫 <b>Application Cancelled:</b> Ticket <code>#JOB-${escapeHtml(targetJob.job_uuid.slice(0, 8))}</code> (${escapeHtml(targetJob.company_name)}) removed from queue.`,
      msg.message_id
    );
    return { handled: true, status: 'CANCELLED', jobUuid: targetJob.job_uuid };
  }

  /**
   * Handles inline keyboard callbacks in the primary ingestion channel (`select_job:<token>:<idx>`).
   */
  async handleCallbackQuery(cb: TelegramCallbackQuery): Promise<IngestionResult> {
    const chatId = cb.message?.chat.id ?? 0;
    const senderId = cb.from?.id ?? 0;
    const senderUsername = cb.from?.username || cb.from?.first_name || 'User';

    const answer = async (text?: string, showAlert?: boolean): Promise<void> => {
      await this.botClient.answerCallbackQuery(cb.id, text, showAlert).catch(() => false);
    };

    if (!this.isAllowedPrimaryChat(chatId) || !this.isAuthorizedUser(senderId)) {
      await answer();
      return { handled: true, status: 'UNAUTHORIZED', callbackAnswered: true };
    }

    const data = cb.data || '';
    if (!data.startsWith('select_job:')) {
      await answer('Unsupported action');
      return { handled: false, status: 'IGNORED', callbackAnswered: true };
    }

    const parts = data.split(':');
    let token: string | undefined;
    let selectedIndex: number;

    if (parts.length >= 3) {
      token = parts[1];
      selectedIndex = Number.parseInt(parts[2], 10);
    } else {
      selectedIndex = Number.parseInt(parts[1], 10);
      const active = this.disambiguationRepo.findActiveForUser(chatId, senderId);
      token = active?.token;
    }

    if (!token || !Number.isInteger(selectedIndex)) {
      await answer('Invalid or expired selection');
      return { handled: true, status: 'ERROR', errorMessage: 'Invalid selection callback', callbackAnswered: true };
    }

    const session = this.disambiguationRepo.getByToken(token);
    if (!session) {
      await answer('Selection session not found');
      return { handled: true, status: 'ERROR', errorMessage: 'Disambiguation session not found', callbackAnswered: true };
    }

    if (session.user_id !== senderId && !this.isAuthorizedUser(senderId)) {
      await answer('Only the requesting applicant can select this job');
      return { handled: true, status: 'UNAUTHORIZED', callbackAnswered: true };
    }

    const { command: parsedCmd } = extractDisambiguationCommandAndProvenance(
      session.command_options_json
    );

    await answer('Processing selection...');
    const res = await this.completeDisambiguationSelection(
      token,
      selectedIndex,
      senderId,
      senderUsername,
      chatId,
      cb.message?.message_id ?? session.message_id,
      parsedCmd,
      undefined
    );
    return { ...res, callbackAnswered: true };
  }

  private async completeDisambiguationSelection(
    token: string,
    selectedIndex: number,
    senderId: number,
    senderUsername: string,
    chatId: number,
    triggerMessageId: number,
    command: ApplyitCommand,
    document?: TelegramMessage['document']
  ): Promise<IngestionResult> {
    const resolved = this.disambiguationRepo.resolveSession(token, selectedIndex, null);
    if (!resolved.ok || !resolved.session) {
      const reasonMsg =
        resolved.status === 'EXPIRED'
          ? 'This job selection expired (10-minute TTL). Please reply /applyit again.'
          : resolved.status === 'ALREADY_RESOLVED'
            ? 'This job selection was already processed.'
            : `Selection failed (${resolved.status}).`;
      await this.sendMessageWithReplyFallback(chatId, `⚠️ ${escapeHtml(reasonMsg)}`, triggerMessageId);
      return { handled: true, status: 'ERROR', errorMessage: reasonMsg };
    }

    let candidates: ExtractedJobSection[] = [];
    try {
      candidates = JSON.parse(resolved.session.candidates_json) as ExtractedJobSection[];
    } catch {
      return { handled: true, status: 'ERROR', errorMessage: 'Corrupted disambiguation candidates' };
    }

    const chosen =
      candidates.find((c) => c.index === selectedIndex) ??
      (selectedIndex >= 1 && selectedIndex <= candidates.length ? candidates[selectedIndex - 1] : undefined);
    if (!chosen) {
      return { handled: true, status: 'ERROR', errorMessage: 'Selected job index not found' };
    }

    const { postSource, forwardOrigin } = extractDisambiguationCommandAndProvenance(
      resolved.session.command_options_json
    );

    const res = await this.processSelectedJobSection({
      selectedJobSection: chosen,
      command,
      parentText: resolved.session.raw_post_text,
      parentMessageId: resolved.session.parent_message_id,
      forwardOrigin,
      postSource,
      isMultiJob: true,
      chatId,
      triggerMessageId,
      replyTriggerText: command.rawCommand,
      senderId,
      senderUsername,
      document,
    });

    if (res.jobUuid) {
      this.db
        .prepare('UPDATE disambiguation_sessions SET resolved_job_uuid = ? WHERE token = ?')
        .run(res.jobUuid, token);
    }
    return res;
  }

  private async processSelectedJobSection(input: {
    selectedJobSection: ExtractedJobSection;
    command: ApplyitCommand;
    parentText: string;
    parentMessageId: number;
    forwardOrigin: TelegramForwardOrigin | null;
    postSource: 'TELEGRAM_LIVE' | 'LOCAL_CACHE_FALLBACK';
    isMultiJob: boolean;
    chatId: number;
    triggerMessageId: number;
    replyTriggerText: string;
    senderId: number;
    senderUsername: string;
    document?: TelegramMessage['document'];
  }): Promise<IngestionResult> {
    const {
      selectedJobSection,
      command,
      parentText,
      parentMessageId,
      forwardOrigin,
      postSource,
      isMultiJob,
      chatId,
      triggerMessageId,
      replyTriggerText,
      senderId,
      senderUsername,
      document,
    } = input;

    // 1. Apply clarification overrides (--company, --url)
    const effectiveSection: ExtractedJobSection = {
      ...selectedJobSection,
      company: command.companyOverride?.trim() || selectedJobSection.company,
      applyUrl: command.urlOverride?.trim() || selectedJobSection.applyUrl,
    };

    const canonicalPayload = assembleCanonicalJobPosting(
      effectiveSection,
      chatId,
      parentMessageId,
      isMultiJob,
      { forwardOrigin, postSource }
    );

    // 2. MALFORMED_INPUT gate (before SSRF fetch, DB writes, or downloads)
    const validation = validateJobPosting(canonicalPayload);
    if (!validation.valid) {
      const hint =
        'Reply with clarification flags, e.g. <code>/applyit --company "Company Name" --url "https://..."</code>.';
      await this.sendMessageWithReplyFallback(
        chatId,
        `⚠️ <b>MALFORMED_INPUT:</b> Could not extract a complete job posting (${escapeHtml(validation.errors.join('; '))}).\n${hint}`,
        triggerMessageId
      );
      return {
        handled: true,
        status: 'ERROR',
        errorMessage: `MALFORMED_INPUT: ${validation.errors.join('; ')}`,
      };
    }

    // 3. SSRF validation & redirect resolution (before DB writes or downloads)
    if (canonicalPayload.application_target.web_url) {
      const rawUrl = canonicalPayload.application_target.web_url;
      const ssrfCheck = await validateExternalUrl(rawUrl, this.ssrfOptions);
      if (!ssrfCheck.safe) {
        const reason = ssrfCheck.reason || 'SSRF_BLOCKED: Unsafe application URL';
        await this.sendMessageWithReplyFallback(
          chatId,
          `⛔ <b>Blocked Unsafe URL:</b> ${escapeHtml(reason)}`,
          triggerMessageId
        );
        return { handled: true, status: 'ERROR', errorMessage: reason };
      }

      let resolvedUrl = ssrfCheck.normalizedUrl ?? normalizeCanonicalUrl(rawUrl);
      if (shouldExpandRedirectUrl(rawUrl, this.ssrfOptions)) {
        try {
          resolvedUrl = await resolveCanonicalUrl(rawUrl, {
            ...this.ssrfOptions,
            timeoutMs: this.ssrfOptions.timeoutMs ?? 2000,
          });
        } catch (err: any) {
          const errMsg = err instanceof Error ? err.message : String(err);
          const isSecurityOrLoopError = /ssrf|redirect|unsafe|blocked|forbidden|metadata|loop/i.test(errMsg);
          if (isSecurityOrLoopError) {
            await this.sendMessageWithReplyFallback(
              chatId,
              `⛔ <b>Blocked Unsafe URL:</b> ${escapeHtml(errMsg)}`,
              triggerMessageId
            );
            return { handled: true, status: 'ERROR', errorMessage: errMsg };
          }
          // Offline network fallback for already SSRF-validated non-local URLs
        }
      }

      canonicalPayload.application_target.web_url = resolvedUrl;
      canonicalPayload.channel_type = classifyUrlChannel(
        resolvedUrl,
        Boolean(canonicalPayload.application_target.email_target)
      );
    }

    // 4. Deduplication & external submission ledger check BEFORE attachment download
    const targetUrl =
      canonicalPayload.application_target.web_url ||
      canonicalPayload.application_target.email_target?.to_address ||
      'no_target';
    const profileFingerprint = this.resolveCandidateFingerprint();
    const dedupHash = computeDedupHash(
      profileFingerprint,
      targetUrl,
      canonicalPayload.company_name,
      canonicalPayload.role_title
    );

    if (!command.force) {
      const ledgerHit = this.submissionLedgerRepo.findDuplicate({
        dedupHash,
        canonicalUrl: targetUrl,
        companyName: canonicalPayload.company_name,
        roleTitle: canonicalPayload.role_title,
        candidateFingerprint: profileFingerprint,
      });

      if (ledgerHit) {
        await this.sendMessageWithReplyFallback(
          chatId,
          `⚠️ <b>Job Already Tracked:</b> Confirmed prior submission found for <b>${escapeHtml(ledgerHit.company_name)}</b> — ${escapeHtml(ledgerHit.role_title)} (<code>#JOB-${escapeHtml(ledgerHit.job_uuid.slice(0, 8))}</code>). Use <code>/applyit --force</code> to re-apply intentionally.`,
          triggerMessageId
        );
        return { handled: true, status: 'DUPLICATE', jobUuid: ledgerHit.job_uuid };
      }

      const activeDup = this.db
        .prepare(
          `SELECT job_uuid, company_name, status FROM queue_jobs
           WHERE dedup_hash = ? AND status NOT IN ('ABORTED', 'REJECTED') AND force_reapply = 0
           ORDER BY queue_id DESC LIMIT 1`
        )
        .get(dedupHash) as { job_uuid: string; company_name: string; status: string } | undefined;

      if (activeDup) {
        await this.sendMessageWithReplyFallback(
          chatId,
          `⚠️ <b>Job Already Tracked:</b> This role at <b>${escapeHtml(activeDup.company_name)}</b> was already enqueued (<code>#JOB-${escapeHtml(activeDup.job_uuid.slice(0, 8))}</code>, Status: <code>${escapeHtml(activeDup.status)}</code>). Use <code>/applyit --force</code> to override.`,
          triggerMessageId
        );
        return { handled: true, status: 'DUPLICATE', jobUuid: activeDup.job_uuid };
      }
    }

    // 5. Backpressure check BEFORE attachment download
    const counts = this.queueRepo.countByStatus();
    const pendingCount = counts['QUEUED'] || 0;
    if (pendingCount >= this.config.queue.maxPendingQueueSize) {
      await this.sendMessageWithReplyFallback(
        chatId,
        `⚠️ <b>Queue Saturated:</b> The application queue is currently at capacity (${pendingCount}/${this.config.queue.maxPendingQueueSize}). Please try again later.`,
        triggerMessageId
      );
      return { handled: true, status: 'BACKPRESSURE_REJECTED' };
    }

    // 6. Post-dedup attachment download & security validation (PDF / LATEX_ZIP)
    let stagedAttachmentPath: string | null = null;
    let stagedAttachmentType: 'PDF' | 'LATEX_ZIP' | null = null;

    if (document) {
      if (typeof document.file_size === 'number' && document.file_size > TELEGRAM_MAX_FILE_BYTES) {
        const errText = `CORRUPTED_ATTACHMENT: File size (${document.file_size} bytes) exceeds 20MB Telegram limit`;
        await this.sendMessageWithReplyFallback(
          chatId,
          `⚠️ <b>Attachment Rejected:</b> ${escapeHtml(errText)}`,
          triggerMessageId
        );
        return { handled: true, status: 'ERROR', errorMessage: errText };
      }

      try {
        const fileBuf = await this.botClient.downloadFile(document.file_id);
        const stagingDir = path.join(this.config.paths.dataDir, 'staging');
        const stageRes = stageAttachment(
          fileBuf,
          document.file_name || 'attachment.pdf',
          stagingDir
        );
        if (!stageRes.valid || !stageRes.attachment) {
          const errStr = stageRes.errors.join('; ');
          await this.sendMessageWithReplyFallback(
            chatId,
            `⚠️ <b>Attachment Rejected:</b> ${escapeHtml(errStr)}`,
            triggerMessageId
          );
          return { handled: true, status: 'ERROR', errorMessage: errStr };
        }
        stagedAttachmentPath = stageRes.attachment.stagedPath;
        stagedAttachmentType = stageRes.attachment.type;
      } catch (err: any) {
        const errStr = err instanceof Error ? err.message : String(err);
        await this.sendMessageWithReplyFallback(
          chatId,
          `⚠️ <b>Attachment Download Failed:</b> ${escapeHtml(errStr)}`,
          triggerMessageId
        );
        return { handled: true, status: 'ERROR', errorMessage: errStr };
      }
    }

    // 7. Build UserInstructions & atomic enqueue
    const userInstructions: UserInstructions = {
      job_uuid: canonicalPayload.job_uuid,
      target_sub_index: effectiveSection.index,
      template_override: command.templateOverride,
      model_tier: command.modelTier,
      custom_notes: command.customNotes,
      resume_attachment_type:
        stagedAttachmentType === 'PDF'
          ? 'PDF_OVERRIDE'
          : stagedAttachmentType === 'LATEX_ZIP'
            ? 'LATEX_ARCHIVE'
            : 'NONE',
      staged_attachment_path: stagedAttachmentPath ?? undefined,
    };

    const enqueueRes = this.queueRepo.enqueue({
      jobUuid: canonicalPayload.job_uuid,
      telegramChatId: chatId,
      telegramMessageId: triggerMessageId,
      telegramUserId: senderId,
      telegramUsername: senderUsername,
      rawJobPostText: parentText,
      replyTriggerText,
      forwardOriginJson: forwardOrigin ? JSON.stringify(forwardOrigin) : null,
      userInstructionsJson: JSON.stringify(userInstructions),
      stagedAttachmentPath,
      stagedAttachmentType,
      dedupHash,
      forceReapply: command.force,
      companyName: canonicalPayload.company_name,
      roleTitle: canonicalPayload.role_title,
      location: canonicalPayload.location?.city,
      applicationUrl:
        canonicalPayload.application_target.web_url ||
        canonicalPayload.application_target.email_target?.to_address,
      channelType: canonicalPayload.channel_type,
      canonicalPayloadJson: JSON.stringify(canonicalPayload),
      maxRetries: this.config.queue.maxRetries,
    });

    if (!enqueueRes.success) {
      // Concurrent duplicate race: remove orphaned newly staged file if unreferenced
      if (stagedAttachmentPath && fs.existsSync(stagedAttachmentPath)) {
        const refRow = this.db
          .prepare('SELECT COUNT(*) as cnt FROM queue_jobs WHERE staged_attachment_path = ?')
          .get(stagedAttachmentPath) as { cnt: number };
        if (Number(refRow.cnt) === 0) {
          fs.rmSync(stagedAttachmentPath, { force: true });
        }
      }

      const existing = enqueueRes.duplicateOf!;
      await this.sendMessageWithReplyFallback(
        chatId,
        `⚠️ <b>Job Already Tracked:</b> This role at <b>${escapeHtml(existing.company_name)}</b> was already enqueued (<code>#JOB-${escapeHtml(existing.job_uuid.slice(0, 8))}</code>, Status: <code>${escapeHtml(existing.status)}</code>).`,
        triggerMessageId
      );
      return { handled: true, status: 'DUPLICATE', jobUuid: existing.job_uuid };
    }

    if (postSource === 'LOCAL_CACHE_FALLBACK') {
      recordAuditEvent(
        this.db,
        canonicalPayload.job_uuid,
        enqueueRes.job?.status ?? CanonicalState.QUEUED,
        enqueueRes.job?.status ?? CanonicalState.QUEUED,
        'SYSTEM',
        senderId,
        {
          event: 'LOCAL_CACHE_FALLBACK',
          post_source: 'LOCAL_CACHE_FALLBACK',
          parent_message_id: parentMessageId,
          chat_id: chatId,
        }
      );
    }

    // 8. Send ticket card & persist ticket_chat_id + ticket_message_id
    const pos = enqueueRes.queuePosition || 1;
    const perJobWait = this.config.queue.estimatedWaitMinutesPerJob ?? 8.5;
    const estimatedWait = Math.round(pos * perJobWait * 10) / 10;

    const cardText = formatTicketCard(
      canonicalPayload.job_uuid,
      canonicalPayload.company_name,
      canonicalPayload.role_title,
      canonicalPayload.channel_type,
      pos,
      estimatedWait,
      enqueueRes.job?.short_code
    );

    const ticketMsg = await this.sendMessageWithReplyFallback(chatId, cardText, triggerMessageId);
    if (ticketMsg?.message_id) {
      this.persistTicketMessage(canonicalPayload.job_uuid, chatId, ticketMsg.message_id);
    }

    return {
      handled: true,
      status: 'ENQUEUED',
      jobUuid: canonicalPayload.job_uuid,
    };
  }
}
