import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type { AppConfig } from '../config/types.ts';
import { QueueRepository } from '../db/queueRepo.ts';
import { cacheMessage, getCachedMessage } from '../db/messageCacheRepo.ts';
import { computeDedupHash } from '../domain/payload.ts';
import { TelegramBotClient } from './client.ts';
import type { TelegramMessage } from './types.ts';
import {
  parseApplyitCommand,
  disambiguateJobPost,
  assembleCanonicalJobPosting,
} from './parser.ts';
import { stageAttachment } from './attachmentVault.ts';
import {
  formatTicketCard,
  formatDisambiguationCard,
} from './cards.ts';

export class IngestionService {
  private db: DatabaseSync;
  private config: AppConfig;
  private queueRepo: QueueRepository;
  private botClient: TelegramBotClient;

  constructor(
    db: DatabaseSync,
    config: AppConfig,
    botClient?: TelegramBotClient
  ) {
    this.db = db;
    this.config = config;
    this.queueRepo = new QueueRepository(db);
    this.botClient = botClient || new TelegramBotClient(config.telegram.ingestionBotToken);
  }

  /**
   * Main entry point when a Telegram message is received.
   */
  async handleIncomingMessage(msg: TelegramMessage): Promise<{
    handled: boolean;
    status: 'ENQUEUED' | 'DUPLICATE' | 'DISAMBIGUATION_REQUIRED' | 'BACKPRESSURE_REJECTED' | 'UNAUTHORIZED' | 'IGNORED' | 'ERROR';
    jobUuid?: string;
    errorMessage?: string;
  }> {
    const text = msg.text || msg.caption || '';
    const chatId = msg.chat.id;
    const senderId = msg.from?.id || 0;
    const senderUsername = msg.from?.username || msg.from?.first_name || 'User';

    // 1. Snapshot into message history cache
    cacheMessage(
      this.db,
      chatId,
      msg.message_id,
      senderId,
      senderUsername,
      text,
      null,
      msg.forward_from_chat?.id
    );

    // 2. Check if this is an /applyit trigger
    if (!text.trim().startsWith('/applyit')) {
      return { handled: false, status: 'IGNORED' };
    }

    // 3. User Authorization Whitelist check
    if (this.config.telegram.adminUserIds.length > 0 && !this.config.telegram.adminUserIds.includes(senderId)) {
      await this.botClient.sendMessage(chatId, '⛔ <b>Access Denied:</b> You are not authorized to trigger applications.', msg.message_id);
      return { handled: true, status: 'UNAUTHORIZED' };
    }

    // 4. Must be a reply to a job post
    const parentMsg = msg.reply_to_message;
    if (!parentMsg) {
      await this.botClient.sendMessage(
        chatId,
        '⚠️ <b>Error:</b> Please reply directly to a job posting message with <code>/applyit</code>.',
        msg.message_id
      );
      return { handled: true, status: 'ERROR', errorMessage: 'No reply target' };
    }

    // Fetch parent message text from reply or historical cache
    let parentText = parentMsg.text || parentMsg.caption || '';
    if (!parentText.trim()) {
      const cached = getCachedMessage(this.db, chatId, parentMsg.message_id);
      if (cached) {
        parentText = cached.message_text;
      }
    }

    if (!parentText.trim()) {
      await this.botClient.sendMessage(
        chatId,
        '⚠️ <b>Error:</b> Could not retrieve the parent job posting text. The message may have been deleted before caching.',
        msg.message_id
      );
      return { handled: true, status: 'ERROR', errorMessage: 'Parent text unavailable' };
    }

    // 5. Check Backpressure / Queue capacity
    const counts = this.queueRepo.countByStatus();
    const pendingCount = counts['QUEUED'] || 0;
    if (pendingCount >= this.config.queue.maxPendingQueueSize) {
      await this.botClient.sendMessage(
        chatId,
        `⚠️ <b>Queue Saturated:</b> The application queue is currently at capacity (${pendingCount}/${this.config.queue.maxPendingQueueSize}). Please try again later.`,
        msg.message_id
      );
      return { handled: true, status: 'BACKPRESSURE_REJECTED' };
    }

    // 6. Parse command and disambiguate multi-job posts
    const command = parseApplyitCommand(text);
    const disambiguation = disambiguateJobPost(parentText, command);

    if (disambiguation.needsUserChoice) {
      const card = formatDisambiguationCard(disambiguation.candidateJobs);
      await this.botClient.sendMessage(chatId, card.text, msg.message_id, card.keyboard);
      return { handled: true, status: 'DISAMBIGUATION_REQUIRED' };
    }

    const selectedJobSection = disambiguation.selectedJob!;
    const canonicalPayload = assembleCanonicalJobPosting(
      selectedJobSection,
      chatId,
      parentMsg.message_id,
      disambiguation.isMultiJob
    );

    // 7. Handle Attachments (PDF / ZIP)
    let stagedAttachmentPath: string | undefined;
    if (msg.document) {
      try {
        const fileBuf = await this.botClient.downloadFile(msg.document.file_id);
        const stagingDir = path.join(this.config.paths.dataDir, 'staging');
        const validation = stageAttachment(fileBuf, msg.document.file_name || 'attachment.pdf', stagingDir);
        if (!validation.valid) {
          await this.botClient.sendMessage(
            chatId,
            `⚠️ <b>Attachment Rejected:</b> ${validation.errors.join('; ')}`,
            msg.message_id
          );
          return { handled: true, status: 'ERROR', errorMessage: validation.errors.join('; ') };
        }
        stagedAttachmentPath = validation.attachment?.stagedPath;
      } catch (err: any) {
        await this.botClient.sendMessage(
          chatId,
          `⚠️ <b>Attachment Download Failed:</b> ${err.message}`,
          msg.message_id
        );
        return { handled: true, status: 'ERROR', errorMessage: err.message };
      }
    }

    // 8. Deduplication check
    const targetUrl = canonicalPayload.application_target.web_url || canonicalPayload.application_target.email_target?.to_address || 'no_target';
    const dedupHash = computeDedupHash(senderId, targetUrl, canonicalPayload.company_name, canonicalPayload.role_title);

    // 9. Enqueue into SQLite
    const enqueueRes = this.queueRepo.enqueue({
      jobUuid: canonicalPayload.job_uuid,
      telegramChatId: chatId,
      telegramMessageId: msg.message_id,
      telegramUserId: senderId,
      telegramUsername: senderUsername,
      replyTriggerText: text,
      dedupHash,
      companyName: canonicalPayload.company_name,
      roleTitle: canonicalPayload.role_title,
      location: canonicalPayload.location?.city,
      applicationUrl: canonicalPayload.application_target.web_url || canonicalPayload.application_target.email_target?.to_address,
      channelType: canonicalPayload.channel_type,
      canonicalPayloadJson: JSON.stringify(canonicalPayload),
    });

    if (!enqueueRes.success) {
      // Duplicate collision
      const existing = enqueueRes.duplicateOf!;
      await this.botClient.sendMessage(
        chatId,
        `⚠️ <b>Job Already Tracked:</b> This role at <b>${existing.company_name}</b> was already enqueued (#JOB-${existing.job_uuid.slice(0, 8)}, Status: <code>${existing.status}</code>).`,
        msg.message_id
      );
      return { handled: true, status: 'DUPLICATE', jobUuid: existing.job_uuid };
    }

    // 10. Send Confirmation Ticket Card
    const cardText = formatTicketCard(
      canonicalPayload.job_uuid,
      canonicalPayload.company_name,
      canonicalPayload.role_title,
      canonicalPayload.channel_type,
      enqueueRes.queuePosition || 1,
      (enqueueRes.queuePosition || 1) * 10
    );

    const ticketMsg = await this.botClient.sendMessage(chatId, cardText, msg.message_id);

    return {
      handled: true,
      status: 'ENQUEUED',
      jobUuid: canonicalPayload.job_uuid,
    };
  }
}
