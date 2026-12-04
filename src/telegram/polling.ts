import type { DatabaseSync } from 'node:sqlite';
import type { AppConfig } from '../config/types.ts';
import { QueueRepository } from '../db/queueRepo.ts';
import { TelegramBotClient, redactTelegramSecrets } from './client.ts';
import type { TelegramBotUser, TelegramCallbackQuery, TelegramMessage, TelegramUpdate } from './types.ts';

export type BotPollingRole = 'ingestion' | 'solver';

export interface IngestionServiceLike {
  handleIncomingMessage(
    msg: TelegramMessage,
    opts?: { isEdit?: boolean }
  ): Promise<{ handled: boolean; status: string; [key: string]: unknown }>;
  handleEditedMessage?(msg: TelegramMessage): Promise<unknown>;
  handleCallbackQuery?(
    cb: TelegramCallbackQuery
  ): Promise<{ handled?: boolean; callbackAnswered?: boolean; answerText?: string; [key: string]: unknown } | void>;
}

export interface SolverServiceLike {
  handleSolverMessage(
    msg: TelegramMessage
  ): Promise<{ handled: boolean; success: boolean; [key: string]: unknown }>;
  handleCallbackQuery?(
    cb: TelegramCallbackQuery
  ): Promise<{ handled?: boolean; success?: boolean; callbackAnswered?: boolean; answerText?: string; [key: string]: unknown } | void>;
}

export interface TelegramPollingLoopOptions {
  db: DatabaseSync;
  config: AppConfig;
  ingestionService: IngestionServiceLike;
  solverService: SolverServiceLike;
  ingestionClient?: TelegramBotClient;
  solverClient?: TelegramBotClient;
  pollTimeoutSec?: number;
  errorBackoffMs?: number;
  maxErrorBackoffMs?: number;
}

export interface BotVisibilityReport {
  ok: boolean;
  ingestion?: TelegramBotUser;
  solver?: TelegramBotUser;
  warnings: string[];
}

const OFFSET_KEYS: Record<BotPollingRole, string> = {
  ingestion: 'telegram_offset_ingestion',
  solver: 'telegram_offset_solver',
};

const MAX_RECENT_UPDATE_IDS = 2000;

export class TelegramPollingLoop {
  private config: AppConfig;
  private queueRepo: QueueRepository;
  private ingestionService: IngestionServiceLike;
  private solverService: SolverServiceLike;
  private ingestionClient?: TelegramBotClient;
  private solverClient?: TelegramBotClient;
  private pollTimeoutSec: number;
  private errorBackoffMs: number;
  private maxErrorBackoffMs: number;

  private running = false;
  private abortController?: AbortController;
  private loopPromises: Promise<void>[] = [];
  private processedIds: Record<BotPollingRole, Set<number>> = {
    ingestion: new Set<number>(),
    solver: new Set<number>(),
  };
  private processedOrder: Record<BotPollingRole, number[]> = {
    ingestion: [],
    solver: [],
  };

  constructor(options: TelegramPollingLoopOptions) {
    this.config = options.config;
    this.queueRepo = new QueueRepository(options.db);
    this.ingestionService = options.ingestionService;
    this.solverService = options.solverService;

    if (options.ingestionClient) {
      this.ingestionClient = options.ingestionClient;
    } else if (options.config.telegram.ingestionBotToken) {
      this.ingestionClient = new TelegramBotClient(
        options.config.telegram.ingestionBotToken,
        undefined,
        { apiBaseUrl: options.config.telegram.apiBaseUrl }
      );
    }

    if (options.solverClient) {
      this.solverClient = options.solverClient;
    } else if (options.config.telegram.solverBotToken) {
      this.solverClient = new TelegramBotClient(
        options.config.telegram.solverBotToken,
        undefined,
        { apiBaseUrl: options.config.telegram.apiBaseUrl }
      );
    }

    this.pollTimeoutSec =
      options.pollTimeoutSec ??
      options.config.telegram.pollingTimeoutSec ??
      20;
    this.errorBackoffMs = options.errorBackoffMs ?? 250;
    this.maxErrorBackoffMs = options.maxErrorBackoffMs ?? 5000;
  }

  /**
   * Startup preflight via Bot API `getMe` checking group visibility / privacy mode.
   */
  async verifyBotVisibility(): Promise<BotVisibilityReport> {
    const warnings: string[] = [];
    let ok = true;
    let ingestionUser: TelegramBotUser | undefined;
    let solverUser: TelegramBotUser | undefined;

    if (this.ingestionClient) {
      try {
        ingestionUser = await this.ingestionClient.getMe();
        if (ingestionUser.can_read_all_group_messages !== true) {
          ok = false;
          warnings.push(
            'Ingestion bot has Telegram Privacy Mode enabled (can_read_all_group_messages !== true); disable privacy mode via @BotFather so parent job posts can be cached.'
          );
        }
      } catch (err) {
        ok = false;
        warnings.push(
          `Ingestion bot getMe failed: ${redactTelegramSecrets(
            err instanceof Error ? err.message : String(err),
            this.config.telegram.ingestionBotToken
          )}`
        );
      }
    } else {
      warnings.push('Ingestion bot token not configured');
      ok = false;
    }

    if (this.solverClient) {
      try {
        solverUser = await this.solverClient.getMe();
      } catch (err) {
        ok = false;
        warnings.push(
          `Solver bot getMe failed: ${redactTelegramSecrets(
            err instanceof Error ? err.message : String(err),
            this.config.telegram.solverBotToken
          )}`
        );
      }
    } else {
      warnings.push('Solver bot token not configured');
      ok = false;
    }

    return {
      ok,
      ingestion: ingestionUser,
      solver: solverUser,
      warnings,
    };
  }

  checkBotPermissions = this.verifyBotVisibility;
  preflightCheck = this.verifyBotVisibility;

  getPersistedOffset(role: BotPollingRole): number | undefined {
    const raw = this.queueRepo.getSystemMetadata(OFFSET_KEYS[role]);
    if (!raw) return undefined;
    const parsed = Number.parseInt(raw, 10);
    return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : undefined;
  }

  private setPersistedOffset(role: BotPollingRole, nextOffset: number): void {
    const current = this.getPersistedOffset(role);
    if (current === undefined || nextOffset > current) {
      this.queueRepo.setSystemMetadata(OFFSET_KEYS[role], String(nextOffset));
    }
  }

  private recordProcessedUpdateId(role: BotPollingRole, updateId: number): void {
    const set = this.processedIds[role];
    const order = this.processedOrder[role];
    if (set.has(updateId)) return;
    set.add(updateId);
    order.push(updateId);
    if (order.length > MAX_RECENT_UPDATE_IDS) {
      const oldest = order.shift();
      if (oldest !== undefined) set.delete(oldest);
    }
  }

  async processUpdates(role: BotPollingRole, updates: TelegramUpdate[]): Promise<number> {
    if (!Array.isArray(updates) || updates.length === 0) return 0;

    const sorted = [...updates].sort((a, b) => a.update_id - b.update_id);
    const client = role === 'ingestion' ? this.ingestionClient : this.solverClient;
    let processedCount = 0;

    for (const update of sorted) {
      if (!this.running && this.abortController?.signal.aborted) {
        break;
      }

      const persistedOffset = this.getPersistedOffset(role);
      if (
        (persistedOffset !== undefined && update.update_id < persistedOffset) ||
        this.processedIds[role].has(update.update_id)
      ) {
        continue;
      }

      try {
        if (role === 'ingestion') {
          if (update.message) {
            await this.ingestionService.handleIncomingMessage(update.message);
          } else if (update.edited_message) {
            if (this.ingestionService.handleEditedMessage) {
              await this.ingestionService.handleEditedMessage(update.edited_message);
            } else {
              await this.ingestionService.handleIncomingMessage(update.edited_message, { isEdit: true });
            }
          } else if (update.callback_query) {
            const cb = update.callback_query;
            let res: { callbackAnswered?: boolean; answerText?: string } | void;
            if (this.ingestionService.handleCallbackQuery) {
              res = await this.ingestionService.handleCallbackQuery(cb);
            }
            if (client && !res?.callbackAnswered) {
              await client.answerCallbackQuery(cb.id, res?.answerText).catch(() => false);
            }
          }
        } else {
          if (update.message) {
            await this.solverService.handleSolverMessage(update.message);
          } else if (update.edited_message) {
            await this.solverService.handleSolverMessage(update.edited_message);
          } else if (update.callback_query) {
            const cb = update.callback_query;
            let res: { callbackAnswered?: boolean; answerText?: string } | void;
            if (this.solverService.handleCallbackQuery) {
              res = await this.solverService.handleCallbackQuery(cb);
            }
            if (client && !res?.callbackAnswered) {
              await client.answerCallbackQuery(cb.id, res?.answerText).catch(() => false);
            }
          }
        }
        processedCount++;
      } catch (err) {
        const token =
          role === 'ingestion'
            ? this.config.telegram.ingestionBotToken
            : this.config.telegram.solverBotToken;
        console.error(
          JSON.stringify({
            event: 'telegram_update_handler_error',
            role,
            update_id: update.update_id,
            error: redactTelegramSecrets(err instanceof Error ? err.message : String(err), token),
            ts: new Date().toISOString(),
          })
        );
        if (update.callback_query && client) {
          await client.answerCallbackQuery(update.callback_query.id).catch(() => false);
        }
      }

      this.recordProcessedUpdateId(role, update.update_id);
      this.setPersistedOffset(role, update.update_id + 1);
    }

    return processedCount;
  }

  private async runBotLoop(role: BotPollingRole, client: TelegramBotClient): Promise<void> {
    let consecutiveErrors = 0;

    while (this.running && !this.abortController?.signal.aborted) {
      try {
        const offset = this.getPersistedOffset(role);
        const updates = await client.getUpdates(
          offset,
          this.pollTimeoutSec,
          100,
          ['message', 'edited_message', 'callback_query'],
          this.abortController?.signal
        );
        consecutiveErrors = 0;

        if (updates.length > 0) {
          await this.processUpdates(role, updates);
        }
      } catch (err) {
        if (!this.running || this.abortController?.signal.aborted) {
          break;
        }
        consecutiveErrors++;
        if (consecutiveErrors === 1 || consecutiveErrors % 10 === 0) {
          const token =
            role === 'ingestion'
              ? this.config.telegram.ingestionBotToken
              : this.config.telegram.solverBotToken;
          console.error(
            JSON.stringify({
              event: 'telegram_polling_error',
              role,
              consecutiveErrors,
              error: redactTelegramSecrets(err instanceof Error ? err.message : String(err), token),
              ts: new Date().toISOString(),
            })
          );
        }
        const delayMs = Math.min(
          this.errorBackoffMs * Math.pow(2, Math.min(consecutiveErrors - 1, 5)),
          this.maxErrorBackoffMs
        );
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, delayMs);
          const onAbort = () => {
            clearTimeout(timer);
            resolve();
          };
          this.abortController?.signal.addEventListener('abort', onAbort, { once: true });
        });
      }
    }
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    this.abortController = new AbortController();
    this.loopPromises = [];

    if (this.ingestionClient) {
      this.loopPromises.push(this.runBotLoop('ingestion', this.ingestionClient));
    }
    if (this.solverClient) {
      this.loopPromises.push(this.runBotLoop('solver', this.solverClient));
    }
  }

  async stop(): Promise<void> {
    this.running = false;
    this.abortController?.abort();
    const pending = this.loopPromises;
    this.loopPromises = [];
    if (pending.length > 0) {
      await Promise.allSettled(pending);
    }
  }
}
