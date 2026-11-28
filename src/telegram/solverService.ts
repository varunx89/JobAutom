import type { DatabaseSync } from 'node:sqlite';
import type { AppConfig } from '../config/types.ts';
import { QueueRepository } from '../db/queueRepo.ts';
import { CanonicalState } from '../domain/states.ts';
import { TelegramBotClient } from './client.ts';
import type { TelegramMessage } from './types.ts';
import type { WorkerDaemon } from '../worker/workerDaemon.ts';

export class SolverService {
  private db: DatabaseSync;
  private config: AppConfig;
  private queueRepo: QueueRepository;
  private botClient: TelegramBotClient;
  private workerDaemon?: WorkerDaemon;

  constructor(
    db: DatabaseSync,
    config: AppConfig,
    botClient?: TelegramBotClient,
    workerDaemon?: WorkerDaemon
  ) {
    this.db = db;
    this.config = config;
    this.queueRepo = new QueueRepository(db);
    this.botClient = botClient || new TelegramBotClient(config.telegram.solverBotToken);
    this.workerDaemon = workerDaemon;
  }

  setWorkerDaemon(daemon: WorkerDaemon): void {
    this.workerDaemon = daemon;
  }

  /**
   * Handles incoming administrative command in the Solver Telegram Group.
   */
  async handleSolverMessage(msg: TelegramMessage): Promise<{
    handled: boolean;
    command?: string;
    jobUuid?: string;
    success: boolean;
    reason?: string;
  }> {
    const text = msg.text?.trim() || '';
    const senderId = msg.from?.id || 0;
    const senderUsername = msg.from?.username || msg.from?.first_name || 'Admin';
    const chatId = msg.chat.id;

    // RBAC whitelist check: Only authorized admins can execute Solver commands
    if (this.config.telegram.adminUserIds.length > 0 && !this.config.telegram.adminUserIds.includes(senderId)) {
      await this.botClient.sendMessage(chatId, '⛔ <b>Unauthorized:</b> You do not have administrator permissions.', msg.message_id);
      return { handled: true, success: false, reason: 'Unauthorized user' };
    }

    if (!text.startsWith('/')) {
      return { handled: false, success: false };
    }

    const tokens = text.split(/\s+/);
    const command = tokens[0].toLowerCase();
    const arg = tokens[1]; // optional ticket reference e.g. #JOB-a1b2c3d4 or a1b2c3d4

    // Resolve target job UUID: from command arg, reply-to text, or active job
    let targetJob = this.resolveTargetJob(arg, msg.reply_to_message?.text || msg.reply_to_message?.caption);

    if (command === '/inspect') {
      if (!targetJob) {
        await this.botClient.sendMessage(chatId, '⚠️ No active job to inspect. Specify ticket e.g. <code>/inspect #JOB-1234abcd</code>.', msg.message_id);
        return { handled: true, command: '/inspect', success: false };
      }
      const debugInfo = [
        `🔍 <b>JOB INSPECTION:</b> <code>#JOB-${targetJob.job_uuid.slice(0, 8)}</code>`,
        `• <b>Company:</b> ${targetJob.company_name}`,
        `• <b>Role:</b> ${targetJob.role_title}`,
        `• <b>Status:</b> <code>${targetJob.status}</code>`,
        `• <b>Leased By:</b> <code>${targetJob.leased_by_worker || 'None'}</code>`,
        `• <b>Retries:</b> ${targetJob.retry_count}/${targetJob.max_retries}`,
        `• <b>Workspace:</b> <code>${targetJob.workspace_dir || 'None'}</code>`,
      ].join('\n');
      await this.botClient.sendMessage(chatId, debugInfo, msg.message_id);
      return { handled: true, command: '/inspect', jobUuid: targetJob.job_uuid, success: true };
    }

    if (command === '/force_unlock') {
      const active = this.queueRepo.getActiveJob();
      if (!active) {
        await this.botClient.sendMessage(chatId, 'ℹ️ No active locking job found in queue.', msg.message_id);
        return { handled: true, command: '/force_unlock', success: true };
      }
      this.queueRepo.forceUnlock(active.job_uuid, senderId, 'Emergency /force_unlock issued by admin');
      await this.botClient.sendMessage(chatId, `🔓 <b>Queue Unlocked:</b> Stuck job <code>#JOB-${active.job_uuid.slice(0, 8)}</code> aborted and mutex released.`, msg.message_id);
      return { handled: true, command: '/force_unlock', jobUuid: active.job_uuid, success: true };
    }

    if (!targetJob) {
      await this.botClient.sendMessage(
        chatId,
        '⚠️ <b>Error:</b> Could not match command to an active job. Reply to the verification card or include <code>#JOB-&lt;id&gt;</code>.',
        msg.message_id
      );
      return { handled: true, success: false, reason: 'Job unresolvable' };
    }

    // Human Gate Actions
    if (command === '/done') {
      if (targetJob.status !== CanonicalState.PAUSED_WAITING_VERIFICATION && targetJob.status !== CanonicalState.SUBMISSION_UNCERTAIN) {
        await this.botClient.sendMessage(
          chatId,
          `⚠️ Job is in state <code>${targetJob.status}</code>, cannot authorize submit. Must be in <code>PAUSED_WAITING_VERIFICATION</code> or <code>SUBMISSION_UNCERTAIN</code>.`,
          msg.message_id
        );
        return { handled: true, command: '/done', jobUuid: targetJob.job_uuid, success: false };
      }

      if (this.workerDaemon) {
        await this.workerDaemon.approveSubmission(targetJob.job_uuid, senderId);
      } else {
        this.queueRepo.transition(targetJob.job_uuid, CanonicalState.COMPLETING, 'ADMIN', senderId, {
          command: '/done',
          adminUsername: senderUsername,
          submissionIntent: true,
        });
      }

      await this.botClient.sendMessage(
        chatId,
        `✅ <b>Submission Authorized:</b> Permission granted by @${senderUsername} for <code>#JOB-${targetJob.job_uuid.slice(0, 8)}</code> (${targetJob.company_name}). Finalizing...`,
        msg.message_id
      );
      return { handled: true, command: '/done', jobUuid: targetJob.job_uuid, success: true };
    }

    if (command === '/rejected') {
      const reason = tokens.slice(arg?.startsWith('#JOB-') ? 2 : 1).join(' ') || 'Rejected by administrator';

      if (this.workerDaemon) {
        await this.workerDaemon.rejectSubmission(targetJob.job_uuid, senderId, reason);
      } else {
        this.queueRepo.transition(targetJob.job_uuid, CanonicalState.REJECTED, 'ADMIN', senderId, {
          command: '/rejected',
          adminUsername: senderUsername,
          notes: reason,
        });
      }

      await this.botClient.sendMessage(
        chatId,
        `❌ <b>Application Rejected:</b> Job <code>#JOB-${targetJob.job_uuid.slice(0, 8)}</code> rejected by @${senderUsername}. Reason: <i>${reason}</i>. Queue lock released.`,
        msg.message_id
      );
      return { handled: true, command: '/rejected', jobUuid: targetJob.job_uuid, success: true };
    }

    if (command === '/resolve') {
      const notes = tokens.slice(arg?.startsWith('#JOB-') ? 2 : 1).join(' ');
      this.queueRepo.transition(targetJob.job_uuid, CanonicalState.RUNNING, 'ADMIN', senderId, {
        command: '/resolve',
        adminUsername: senderUsername,
        notes,
      });

      await this.botClient.sendMessage(
        chatId,
        `✏️ <b>Instructions Injected:</b> Guidance applied for <code>#JOB-${targetJob.job_uuid.slice(0, 8)}</code>. Agent will adjust fields and capture fresh screenshot.`,
        msg.message_id
      );
      return { handled: true, command: '/resolve', jobUuid: targetJob.job_uuid, success: true };
    }

    return { handled: false, success: false };
  }

  private resolveTargetJob(arg?: string, replyText?: string): any {
    // Check explicit ticket argument
    if (arg && arg.includes('#JOB-')) {
      const shortId = arg.replace(/.*#JOB-/, '').trim();
      const all = this.queueRepo.listJobs(100);
      return all.find((j) => j.job_uuid.startsWith(shortId)) || null;
    }

    // Check reply message text
    if (replyText && replyText.includes('#JOB-')) {
      const match = replyText.match(/#JOB-([a-f0-9]{8})/i);
      if (match) {
        const shortId = match[1];
        const all = this.queueRepo.listJobs(100);
        return all.find((j) => j.job_uuid.startsWith(shortId)) || null;
      }
    }

    // Default to currently active job holding queue lock
    return this.queueRepo.getActiveJob();
  }
}
