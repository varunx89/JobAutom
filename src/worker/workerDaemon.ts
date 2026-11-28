import fs from 'node:fs';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type { AppConfig } from '../config/types.ts';
import { QueueRepository, type QueueJobRecord } from '../db/queueRepo.ts';
import { CanonicalState } from '../domain/states.ts';
import { WorkspaceManager, type WorkspacePaths } from './workspaceManager.ts';
import { buildSystemPrompt } from './promptBuilder.ts';
import { EventStreamParser } from './eventStreamParser.ts';
import type { AgySessionAdapter, AgySessionInstance } from '../adapters/cli/types.ts';
import { SubprocessAgyAdapter } from '../adapters/cli/agyAdapter.ts';
import { FakeAgyAdapter } from '../adapters/cli/fakeAgyAdapter.ts';
import { TelegramBotClient } from '../telegram/client.ts';
import { formatProgressCard, formatSolverCard } from '../telegram/cards.ts';
import type { CanonicalJobPosting, CandidateMasterProfile } from '../config/schemas.ts';

export class WorkerDaemon {
  private db: DatabaseSync;
  private config: AppConfig;
  private queueRepo: QueueRepository;
  private workspaceManager: WorkspaceManager;
  private cliAdapter: AgySessionAdapter;
  private botClient: TelegramBotClient;
  private isRunning: boolean = false;
  private loopInterval?: NodeJS.Timeout;
  private activeSession?: {
    job: QueueJobRecord;
    instance: AgySessionInstance;
    paths: WorkspacePaths;
    startTime: number;
  };

  constructor(
    db: DatabaseSync,
    config: AppConfig,
    cliAdapter?: AgySessionAdapter,
    botClient?: TelegramBotClient
  ) {
    this.db = db;
    this.config = config;
    this.queueRepo = new QueueRepository(db);
    this.workspaceManager = new WorkspaceManager(config.paths.workspaceRoot);

    if (cliAdapter) {
      this.cliAdapter = cliAdapter;
    } else if (config.agy.launchAdapter === 'fake') {
      this.cliAdapter = new FakeAgyAdapter();
    } else {
      this.cliAdapter = new SubprocessAgyAdapter();
    }

    this.botClient = botClient || new TelegramBotClient(config.telegram.solverBotToken);
  }

  /**
   * Starts the persistent execution loop.
   */
  start(pollIntervalMs: number = 2000): void {
    if (this.isRunning) return;
    this.isRunning = true;

    // Run first step immediately
    this.step().catch((err) => console.error('Worker loop step error:', err));

    this.loopInterval = setInterval(() => {
      this.step().catch((err) => console.error('Worker loop step error:', err));
    }, pollIntervalMs);
  }

  /**
   * Stops the execution loop gracefully.
   */
  async stop(): Promise<void> {
    this.isRunning = false;
    if (this.loopInterval) {
      clearInterval(this.loopInterval);
      this.loopInterval = undefined;
    }
    if (this.activeSession) {
      await this.cliAdapter.terminateSession(this.activeSession.instance);
      this.activeSession = undefined;
    }
  }

  /**
   * Single iteration of worker loop:
   * 1. Reclaim stale leases
   * 2. Heartbeat active job & enforce session timeout watchdog
   * 3. Dequeue next job if no active job holds lock
   */
  async step(): Promise<void> {
    // 1. Reclaim any stale leases from previous crashed workers
    this.queueRepo.reclaimStaleLeases();

    // 2. Heartbeat & timeout check on active session
    if (this.activeSession) {
      const elapsed = (Date.now() - this.activeSession.startTime) / 1000;
      this.queueRepo.heartbeat(this.activeSession.job.job_uuid, this.config.queue.workerInstanceId);

      if (elapsed > this.config.agy.sessionTimeoutSec) {
        console.warn(`Session timeout (${elapsed}s > ${this.config.agy.sessionTimeoutSec}s) for job ${this.activeSession.job.job_uuid}`);
        await this.handleSessionTimeout(this.activeSession.job);
        return;
      }

      // Session is currently active
      return;
    }

    // 3. Dequeue next job if idle
    const job = this.queueRepo.dequeueNext(this.config.queue.workerInstanceId, this.config.queue.leaseDurationSec);
    if (!job) {
      return; // Queue is empty, paused, or locked by another state
    }

    await this.executeJob(job);
  }

  /**
   * Executes a leased job.
   */
  private async executeJob(job: QueueJobRecord): Promise<void> {
    try {
      const canonicalPayload: CanonicalJobPosting = JSON.parse(job.canonical_payload_json);

      // Load master candidate profile (or mock default)
      const candidateProfile: CandidateMasterProfile = {
        factual_identity: {
          full_legal_name: 'Varun Sharma',
          first_name: 'Varun',
          last_name: 'Sharma',
          citizenship: 'Indian',
        },
        contact: {
          primary_email: 'varun@example.com',
          phone_number: '+919876543210',
          current_city: 'Gurugram',
          country: 'India',
        },
        factual_education: [
          {
            institution: 'Indian Institute of Technology',
            degree: 'Bachelor of Technology',
            field_of_study: 'Computer Science',
            graduation_year: 2025,
          },
        ],
        factual_experience: [
          {
            company: 'Tech Innovators',
            role: 'Software Engineer Intern',
            start_date: '2024-01-01',
            end_date: '2024-07-01',
            is_current: false,
            verified_bullets: ['Built automated backend data ingestion pipelines in TypeScript.'],
          },
        ],
        skills: {
          primary_technical: ['TypeScript', 'Node.js', 'Python', 'SQL', 'CDP'],
        },
      };

      // Provision workspace
      const paths = this.workspaceManager.provisionWorkspace(
        job.job_uuid,
        canonicalPayload,
        job.reply_trigger_text || '',
        candidateProfile,
        { job_uuid: job.job_uuid, custom_notes: job.reply_trigger_text || undefined }
      );

      // Build tailored system prompt
      const promptContent = buildSystemPrompt(
        canonicalPayload,
        candidateProfile,
        { job_uuid: job.job_uuid, custom_notes: job.reply_trigger_text || undefined },
        job.reply_trigger_text || '',
        this.config.skills.browserCdpEndpoint,
        this.config.skills.agenticleafEndpoint
      );
      fs.writeFileSync(paths.systemPromptPath, promptContent);

      // Transition to RUNNING
      this.queueRepo.transition(job.job_uuid, CanonicalState.RUNNING, 'WORKER', null, {
        workspaceDir: paths.workspaceDir,
      });

      // Spawn CLI session via adapter
      const parser = new EventStreamParser();
      const stdoutStream = fs.createWriteStream(paths.stdoutLogPath, { flags: 'a' });
      const stderrStream = fs.createWriteStream(paths.stderrLogPath, { flags: 'a' });

      const instance = await this.cliAdapter.spawnSession({
        executablePath: this.config.agy.executablePath,
        workspaceDir: paths.workspaceDir,
        modelTier: this.config.agy.defaultModel,
        promptFilePath: paths.systemPromptPath,
        sessionTimeoutSec: this.config.agy.sessionTimeoutSec,
        extraFlags: this.config.agy.extraFlags,
      });

      this.activeSession = {
        job,
        instance,
        paths,
        startTime: Date.now(),
      };

      instance.events.on('stdout', (chunk: string) => {
        stdoutStream.write(chunk);
        parser.processChunk(chunk);
      });

      instance.events.on('stderr', (chunk: string) => {
        stderrStream.write(chunk);
      });

      // Handle stream events
      parser.on('progress', async (msg: string) => {
        // Send in-place progress update to primary group if message id available
        if (job.telegram_chat_id && job.telegram_message_id) {
          const cardText = formatProgressCard(job.job_uuid, job.company_name, job.role_title, 2, 5, msg, 40);
          await this.botClient.editMessageText(job.telegram_chat_id, job.telegram_message_id, cardText).catch(() => {});
        }
      });

      parser.on('checkpoint', async () => {
        await this.handleCheckpoint(job, paths);
      });

      parser.on('fatal_error', async (reason: string) => {
        await this.handleFatalError(job, reason);
      });
    } catch (err: any) {
      console.error(`Failed to execute job ${job.job_uuid}:`, err);
      this.queueRepo.transition(job.job_uuid, CanonicalState.FAILED_RETRYABLE, 'SYSTEM', null, {
        notes: `Prep error: ${err.message}`,
        retryCountIncrement: true,
      });
      this.activeSession = undefined;
    }
  }

  /**
   * Pre-submission checkpoint reached:
   * 1. Sets SQLite state to PAUSED_WAITING_VERIFICATION
   * 2. Sends verification card & fullpage screenshot to Solver group
   */
  private async handleCheckpoint(job: QueueJobRecord, paths: WorkspacePaths): Promise<void> {
    this.queueRepo.transition(job.job_uuid, CanonicalState.PAUSED_WAITING_VERIFICATION, 'WORKER');

    // Read summary JSON if available
    let summary: Record<string, unknown> = {};
    if (fs.existsSync(paths.preSubmissionSummaryPath)) {
      try {
        summary = JSON.parse(fs.readFileSync(paths.preSubmissionSummaryPath, 'utf8'));
      } catch {
        // ignore
      }
    }

    const { text, keyboard } = formatSolverCard(
      job.job_uuid,
      job.company_name,
      job.role_title,
      job.channel_type,
      job.application_url || undefined,
      summary
    );

    let screenshotBuffer: Buffer | undefined;
    if (fs.existsSync(paths.verificationScreenshotPath)) {
      screenshotBuffer = fs.readFileSync(paths.verificationScreenshotPath);
    }

    if (screenshotBuffer && this.config.telegram.solverChatId) {
      await this.botClient.sendPhoto(this.config.telegram.solverChatId, screenshotBuffer, text, undefined, keyboard).catch(() => {});
    } else if (this.config.telegram.solverChatId) {
      await this.botClient.sendMessage(this.config.telegram.solverChatId, text, undefined, keyboard).catch(() => {});
    }
  }

  /**
   * Handles human approval signal (/done) from Solver Bot:
   * Worker instructs agent to click final submit button, verifies receipt,
   * transitions to COMPLETING.
   */
  async approveSubmission(jobUuid: string, adminId: number): Promise<void> {
    if (!this.activeSession || this.activeSession.job.job_uuid !== jobUuid) {
      throw new Error(`Active session not found for job: ${jobUuid}`);
    }

    // Set submission intent timestamp
    this.queueRepo.transition(jobUuid, CanonicalState.COMPLETING, 'ADMIN', adminId, {
      command: '/done',
      submissionIntent: true,
    });

    // Send submit signal to agent subprocess
    await this.activeSession.instance.sendInput('APPROVE_SUBMISSION');
  }

  /**
   * Handles human rejection signal (/rejected) from Solver Bot.
   */
  async rejectSubmission(jobUuid: string, adminId: number, reason: string): Promise<void> {
    if (this.activeSession && this.activeSession.job.job_uuid === jobUuid) {
      await this.cliAdapter.terminateSession(this.activeSession.instance);
      this.workspaceManager.cleanupWorkspace(jobUuid);
      this.activeSession = undefined;
    }
    this.queueRepo.transition(jobUuid, CanonicalState.REJECTED, 'ADMIN', adminId, {
      command: '/rejected',
      notes: reason,
    });
  }

  /**
   * Handles fatal error during session.
   */
  private async handleFatalError(job: QueueJobRecord, reason: string): Promise<void> {
    if (this.activeSession) {
      await this.cliAdapter.terminateSession(this.activeSession.instance);
      this.activeSession = undefined;
    }
    this.queueRepo.transition(job.job_uuid, CanonicalState.ABORTED, 'SYSTEM', null, {
      notes: `Fatal agent error: ${reason}`,
    });
  }

  /**
   * Handles session timeout.
   */
  private async handleSessionTimeout(job: QueueJobRecord): Promise<void> {
    if (this.activeSession) {
      await this.cliAdapter.terminateSession(this.activeSession.instance);
      this.activeSession = undefined;
    }
    this.queueRepo.transition(job.job_uuid, CanonicalState.FAILED_RETRYABLE, 'TIMEOUT', null, {
      notes: `Session exceeded timeout limit of ${this.config.agy.sessionTimeoutSec}s`,
      retryCountIncrement: true,
    });
  }
}
