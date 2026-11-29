import type {
  TelegramBotUser,
  TelegramMessage,
  TelegramUpdate,
  InlineKeyboardMarkup,
} from './types.ts';

export const TELEGRAM_MAX_FILE_BYTES = 20 * 1024 * 1024; // 20 MiB Bot API getFile limit (CONF-13)

export interface TelegramClientTransport {
  sendMessage(
    chatId: number,
    text: string,
    replyToMessageId?: number,
    replyMarkup?: InlineKeyboardMarkup
  ): Promise<TelegramMessage>;
  editMessageText(
    chatId: number,
    messageId: number,
    text: string,
    replyMarkup?: InlineKeyboardMarkup
  ): Promise<boolean>;
  sendPhoto(
    chatId: number,
    photoBuffer: Buffer,
    caption: string,
    replyToMessageId?: number,
    replyMarkup?: InlineKeyboardMarkup
  ): Promise<TelegramMessage>;
  downloadFile(fileId: string): Promise<Buffer>;
  getMe?(signal?: AbortSignal): Promise<TelegramBotUser>;
  getUpdates?(
    offset?: number,
    timeoutSec?: number,
    limit?: number,
    allowedUpdates?: string[],
    signal?: AbortSignal
  ): Promise<TelegramUpdate[]>;
  answerCallbackQuery?(
    callbackQueryId: string,
    text?: string,
    showAlert?: boolean
  ): Promise<boolean>;
}

export interface TelegramClientOptions {
  apiBaseUrl?: string;
  requestTimeoutMs?: number;
  maxFileSizeBytes?: number;
  maxRetries?: number;
}

export function redactTelegramSecrets(input: string, botToken?: string): string {
  let out = input.replace(/\/bot[^/\s]+\//gi, '/bot[REDACTED]/');
  out = out.replace(/\b\d{6,}(?::|%3A)[A-Za-z0-9_-]{20,}\b/gi, '[REDACTED_BOT_TOKEN]');
  if (botToken && botToken.trim().length > 0) {
    out = out.split(botToken).join('[REDACTED_BOT_TOKEN]');
    const encodedToken = encodeURIComponent(botToken);
    if (encodedToken !== botToken) {
      out = out.split(encodedToken).join('[REDACTED_BOT_TOKEN]');
    }
  }
  return out;
}

export class TelegramApiError extends Error {
  readonly statusCode: number;
  readonly errorCode: number;
  readonly description: string;
  readonly retryAfterSec?: number;

  constructor(
    message: string,
    statusCode: number,
    errorCode: number,
    description: string,
    retryAfterSec?: number,
    botToken?: string
  ) {
    super(redactTelegramSecrets(message, botToken));
    this.name = 'TelegramApiError';
    this.statusCode = statusCode;
    this.errorCode = errorCode;
    this.description = redactTelegramSecrets(description, botToken);
    this.retryAfterSec = retryAfterSec;
  }
}

const REPLY_TARGET_NOT_FOUND_RE =
  /message_id_invalid|message to be replied not found|reply message not found|replied message not found/i;

export function isReplyTargetNotFoundError(err: unknown): boolean {
  if (!err || typeof err !== 'object') {
    return typeof err === 'string' && REPLY_TARGET_NOT_FOUND_RE.test(err);
  }
  const maybeStatus = (err as { statusCode?: unknown; status?: unknown }).statusCode ?? (err as { status?: unknown }).status;
  if (typeof maybeStatus === 'number' && maybeStatus !== 400) {
    return false;
  }
  const maybeErrorCode = (err as { errorCode?: unknown; error_code?: unknown }).errorCode ?? (err as { error_code?: unknown }).error_code;
  if (typeof maybeErrorCode === 'number' && maybeErrorCode !== 400) {
    return false;
  }
  const description =
    typeof (err as { description?: unknown }).description === 'string'
      ? (err as { description: string }).description
      : '';
  const message =
    err instanceof Error
      ? err.message
      : typeof (err as { message?: unknown }).message === 'string'
        ? (err as { message: string }).message
        : '';
  return REPLY_TARGET_NOT_FOUND_RE.test(`${description} ${message}`);
}

function sleepWithAbort(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(signal.reason instanceof Error ? signal.reason : new Error('Aborted'));
  }
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      cleanup();
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      cleanup();
      reject(signal?.reason instanceof Error ? signal.reason : new Error('Aborted'));
    };
    const cleanup = () => {
      signal?.removeEventListener('abort', onAbort);
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function combineSignals(timeoutMs: number, externalSignal?: AbortSignal): AbortSignal {
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  if (!externalSignal) return timeoutSignal;
  if (typeof AbortSignal.any === 'function') {
    return AbortSignal.any([externalSignal, timeoutSignal]);
  }
  return externalSignal;
}

/**
 * Standard implementation communicating via Telegram HTTP Bot API or controlled mock transport.
 */
export class TelegramBotClient {
  private botToken: string;
  private customTransport?: TelegramClientTransport;
  private apiBaseUrl: string;
  private requestTimeoutMs: number;
  private maxFileSizeBytes: number;
  private maxRetries: number;

  constructor(
    botToken: string,
    customTransport?: TelegramClientTransport,
    options?: TelegramClientOptions
  ) {
    this.botToken = botToken;
    this.customTransport = customTransport;
    const rawBase =
      options?.apiBaseUrl ||
      process.env.TELEGRAM_API_BASE_URL ||
      'https://api.telegram.org';
    this.apiBaseUrl = rawBase.replace(/\/+$/, '');
    this.requestTimeoutMs = options?.requestTimeoutMs ?? 15000;
    this.maxFileSizeBytes = options?.maxFileSizeBytes ?? TELEGRAM_MAX_FILE_BYTES;
    this.maxRetries = options?.maxRetries ?? 3;
  }

  private async callBotApi<T>(
    method: string,
    init: {
      httpMethod?: 'GET' | 'POST';
      jsonBody?: Record<string, unknown>;
      formData?: FormData;
      query?: Record<string, string>;
      timeoutMs?: number;
      signal?: AbortSignal;
    } = {}
  ): Promise<T> {
    const urlObj = new URL(`${this.apiBaseUrl}/bot${encodeURIComponent(this.botToken)}/${method}`);
    if (init.query) {
      for (const [k, v] of Object.entries(init.query)) {
        urlObj.searchParams.set(k, v);
      }
    }
    const url = urlObj.toString();
    const timeoutMs = init.timeoutMs ?? this.requestTimeoutMs;

    let attempt = 0;
    while (true) {
      if (init.signal?.aborted) {
        throw init.signal.reason instanceof Error ? init.signal.reason : new Error('Aborted');
      }

      try {
        const fetchInit: RequestInit = {
          method: init.httpMethod ?? 'POST',
          signal: combineSignals(timeoutMs, init.signal),
        };
        if (init.formData) {
          fetchInit.body = init.formData;
        } else if (init.jsonBody && (init.httpMethod ?? 'POST') === 'POST') {
          fetchInit.headers = { 'Content-Type': 'application/json' };
          fetchInit.body = JSON.stringify(init.jsonBody);
        }

        const res = await fetch(url, fetchInit);
        let json: any = null;
        const textBody = await res.text();
        try {
          json = textBody ? JSON.parse(textBody) : {};
        } catch {
          json = { ok: false, error_code: res.status, description: textBody.slice(0, 200) };
        }

        if (res.status === 429) {
          const retryAfterRaw =
            json?.parameters?.retry_after ??
            Number(res.headers.get('retry-after') ?? '1');
          const retryAfterSec = Number.isFinite(Number(retryAfterRaw)) && Number(retryAfterRaw) > 0
            ? Number(retryAfterRaw)
            : 1;
          if (attempt < this.maxRetries) {
            attempt++;
            const delayMs = Math.min(Math.max(retryAfterSec * 1000, 50), 60000);
            await sleepWithAbort(delayMs, init.signal);
            continue;
          }
          throw new TelegramApiError(
            `Telegram API ${method} rate limited (429): ${json?.description || 'Too Many Requests'}`,
            429,
            429,
            String(json?.description || 'Too Many Requests'),
            retryAfterSec,
            this.botToken
          );
        }

        if (res.status >= 500) {
          if (attempt < this.maxRetries) {
            attempt++;
            await sleepWithAbort(100 * Math.pow(2, attempt - 1), init.signal);
            continue;
          }
          throw new TelegramApiError(
            `Telegram API ${method} HTTP ${res.status}: ${json?.description || 'Server error'}`,
            res.status,
            Number(json?.error_code ?? res.status),
            String(json?.description || 'Server error'),
            undefined,
            this.botToken
          );
        }

        if (!res.ok || !json?.ok) {
          throw new TelegramApiError(
            `Telegram API ${method} error (${res.status}): ${json?.description || 'Unknown error'}`,
            res.status,
            Number(json?.error_code ?? res.status),
            String(json?.description || 'Unknown error'),
            undefined,
            this.botToken
          );
        }

        return json.result as T;
      } catch (err: any) {
        if (err instanceof TelegramApiError) {
          throw err;
        }
        if (init.signal?.aborted) {
          throw err;
        }
        if (attempt < this.maxRetries) {
          attempt++;
          await sleepWithAbort(100 * Math.pow(2, attempt - 1), init.signal);
          continue;
        }
        const safeMsg = redactTelegramSecrets(
          err instanceof Error ? err.message : String(err),
          this.botToken
        );
        throw new Error(`Telegram API ${method} request failed: ${safeMsg}`);
      }
    }
  }

  async getMe(signal?: AbortSignal): Promise<TelegramBotUser> {
    if (this.customTransport?.getMe) {
      return this.customTransport.getMe(signal);
    }
    return this.callBotApi<TelegramBotUser>('getMe', {
      httpMethod: 'GET',
      signal,
    });
  }

  async getUpdates(
    offset?: number,
    timeoutSec: number = 20,
    limit: number = 100,
    allowedUpdates: string[] = ['message', 'edited_message', 'callback_query'],
    signal?: AbortSignal
  ): Promise<TelegramUpdate[]> {
    if (this.customTransport?.getUpdates) {
      return this.customTransport.getUpdates(offset, timeoutSec, limit, allowedUpdates, signal);
    }
    const jsonBody: Record<string, unknown> = {
      timeout: timeoutSec,
      limit,
      allowed_updates: allowedUpdates,
    };
    if (offset !== undefined) {
      jsonBody.offset = offset;
    }
    return this.callBotApi<TelegramUpdate[]>('getUpdates', {
      httpMethod: 'POST',
      jsonBody,
      timeoutMs: Math.max(this.requestTimeoutMs, (timeoutSec + 10) * 1000),
      signal,
    });
  }

  async answerCallbackQuery(
    callbackQueryId: string,
    text?: string,
    showAlert?: boolean
  ): Promise<boolean> {
    if (this.customTransport?.answerCallbackQuery) {
      return this.customTransport.answerCallbackQuery(callbackQueryId, text, showAlert);
    }
    if (this.customTransport) {
      return true;
    }
    const jsonBody: Record<string, unknown> = {
      callback_query_id: callbackQueryId,
    };
    if (text !== undefined) jsonBody.text = text;
    if (showAlert !== undefined) jsonBody.show_alert = showAlert;

    const result = await this.callBotApi<boolean>('answerCallbackQuery', {
      httpMethod: 'POST',
      jsonBody,
    });
    return Boolean(result);
  }

  async sendMessage(
    chatId: number,
    text: string,
    replyToMessageId?: number,
    replyMarkup?: InlineKeyboardMarkup
  ): Promise<TelegramMessage> {
    if (this.customTransport) {
      return this.customTransport.sendMessage(chatId, text, replyToMessageId, replyMarkup);
    }

    const body: Record<string, unknown> = {
      chat_id: chatId,
      text,
      parse_mode: 'HTML',
    };
    if (replyToMessageId) body.reply_to_message_id = replyToMessageId;
    if (replyMarkup) body.reply_markup = replyMarkup;

    return this.callBotApi<TelegramMessage>('sendMessage', {
      httpMethod: 'POST',
      jsonBody: body,
    });
  }

  async editMessageText(
    chatId: number,
    messageId: number,
    text: string,
    replyMarkup?: InlineKeyboardMarkup
  ): Promise<boolean> {
    if (this.customTransport) {
      return this.customTransport.editMessageText(chatId, messageId, text, replyMarkup);
    }

    const body: Record<string, unknown> = {
      chat_id: chatId,
      message_id: messageId,
      text,
      parse_mode: 'HTML',
    };
    if (replyMarkup) body.reply_markup = replyMarkup;

    try {
      await this.callBotApi<TelegramMessage | boolean>('editMessageText', {
        httpMethod: 'POST',
        jsonBody: body,
      });
      return true;
    } catch {
      return false;
    }
  }

  async sendPhoto(
    chatId: number,
    photoBuffer: Buffer,
    caption: string,
    replyToMessageId?: number,
    replyMarkup?: InlineKeyboardMarkup
  ): Promise<TelegramMessage> {
    if (this.customTransport) {
      return this.customTransport.sendPhoto(chatId, photoBuffer, caption, replyToMessageId, replyMarkup);
    }

    const formData = new FormData();
    formData.append('chat_id', String(chatId));
    formData.append('caption', caption);
    formData.append('parse_mode', 'HTML');
    if (replyToMessageId) formData.append('reply_to_message_id', String(replyToMessageId));
    if (replyMarkup) formData.append('reply_markup', JSON.stringify(replyMarkup));
    formData.append('photo', new Blob([new Uint8Array(photoBuffer)], { type: 'image/png' }), 'verification.png');

    return this.callBotApi<TelegramMessage>('sendPhoto', {
      httpMethod: 'POST',
      formData,
    });
  }

  async downloadFile(fileId: string, signal?: AbortSignal): Promise<Buffer> {
    if (this.customTransport) {
      return this.customTransport.downloadFile(fileId);
    }

    const fileMeta = await this.callBotApi<{
      file_id: string;
      file_path?: string;
      file_size?: number;
    }>('getFile', {
      httpMethod: 'GET',
      query: { file_id: fileId },
      signal,
    });

    if (!fileMeta?.file_path) {
      throw new Error(`Failed to resolve file path for file_id: ${fileId}`);
    }
    if (typeof fileMeta.file_size === 'number' && fileMeta.file_size > this.maxFileSizeBytes) {
      throw new Error(
        `OVERSIZE_PAYLOAD: Telegram file size (${fileMeta.file_size} bytes) exceeds 20 MiB cap (${this.maxFileSizeBytes} bytes)`
      );
    }

    const cleanFilePath = fileMeta.file_path.replace(/^\/+/, '');
    const downloadUrl = `${this.apiBaseUrl}/file/bot${encodeURIComponent(this.botToken)}/${cleanFilePath}`;

    let attempt = 0;
    let fileRes: Response;
    while (true) {
      if (signal?.aborted) {
        throw signal.reason instanceof Error ? signal.reason : new Error('Aborted');
      }
      try {
        fileRes = await fetch(downloadUrl, {
          method: 'GET',
          signal: combineSignals(this.requestTimeoutMs, signal),
        });

        if (fileRes.status === 429) {
          let retryAfterSec = 1;
          const headerRetryAfter = fileRes.headers.get('retry-after');
          if (headerRetryAfter && Number.isFinite(Number(headerRetryAfter)) && Number(headerRetryAfter) > 0) {
            retryAfterSec = Number(headerRetryAfter);
          }
          try {
            const errJson = (await fileRes.json()) as any;
            const bodyRetryAfter = errJson?.parameters?.retry_after;
            if (bodyRetryAfter && Number.isFinite(Number(bodyRetryAfter)) && Number(bodyRetryAfter) > 0) {
              retryAfterSec = Number(bodyRetryAfter);
            }
          } catch {
            await fileRes.body?.cancel().catch(() => {});
          }
          if (attempt < this.maxRetries) {
            attempt++;
            await sleepWithAbort(Math.min(Math.max(retryAfterSec * 1000, 50), 60000), signal);
            continue;
          }
          throw new TelegramApiError(
            `Telegram downloadFile rate limited (429)`,
            429,
            429,
            'Too Many Requests',
            retryAfterSec,
            this.botToken
          );
        }

        if (fileRes.status >= 500) {
          await fileRes.body?.cancel().catch(() => {});
          if (attempt < this.maxRetries) {
            attempt++;
            await sleepWithAbort(100 * Math.pow(2, attempt - 1), signal);
            continue;
          }
          throw new TelegramApiError(
            `Telegram downloadFile failed with HTTP ${fileRes.status}`,
            fileRes.status,
            fileRes.status,
            `HTTP ${fileRes.status}`,
            undefined,
            this.botToken
          );
        }

        if (!fileRes.ok) {
          await fileRes.body?.cancel().catch(() => {});
          throw new TelegramApiError(
            `Telegram downloadFile failed with HTTP ${fileRes.status}`,
            fileRes.status,
            fileRes.status,
            `HTTP ${fileRes.status}`,
            undefined,
            this.botToken
          );
        }

        break;
      } catch (err) {
        if (err instanceof TelegramApiError) throw err;
        if (signal?.aborted) throw err;
        if (attempt < this.maxRetries) {
          attempt++;
          await sleepWithAbort(100 * Math.pow(2, attempt - 1), signal);
          continue;
        }
        throw new Error(
          `Telegram downloadFile failed: ${redactTelegramSecrets(
            err instanceof Error ? err.message : String(err),
            this.botToken
          )}`
        );
      }
    }

    const contentLengthHeader = fileRes.headers.get('content-length');
    const declaredLen =
      contentLengthHeader !== null && /^\d+$/.test(contentLengthHeader.trim())
        ? Number.parseInt(contentLengthHeader.trim(), 10)
        : null;

    if (declaredLen !== null && declaredLen > this.maxFileSizeBytes) {
      await fileRes.body?.cancel().catch(() => {});
      throw new Error(
        `OVERSIZE_PAYLOAD: Content-Length (${declaredLen} bytes) exceeds 20 MiB cap (${this.maxFileSizeBytes} bytes)`
      );
    }

    if (!fileRes.body) {
      const buf = Buffer.from(await fileRes.arrayBuffer());
      if (buf.length > this.maxFileSizeBytes) {
        throw new Error(`OVERSIZE_PAYLOAD: Downloaded payload (${buf.length} bytes) exceeds cap`);
      }
      if (declaredLen !== null && buf.length !== declaredLen) {
        throw new Error(
          `CONTENT_LENGTH_MISMATCH: expected ${declaredLen} bytes, received ${buf.length} bytes`
        );
      }
      if (buf.length === 0) {
        throw new Error('CORRUPTED_ATTACHMENT: Downloaded file is empty (0 bytes)');
      }
      return buf;
    }

    const reader = fileRes.body.getReader();
    const chunks: Buffer[] = [];
    let receivedBytes = 0;

    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value) {
          const chunkBuf = Buffer.from(value);
          receivedBytes += chunkBuf.length;
          if (receivedBytes > this.maxFileSizeBytes) {
            await reader.cancel().catch(() => {});
            throw new Error(
              `OVERSIZE_PAYLOAD: Streamed payload exceeds 20 MiB cap (${this.maxFileSizeBytes} bytes)`
            );
          }
          chunks.push(chunkBuf);
        }
      }
    } catch (err) {
      const msg = redactTelegramSecrets(
        err instanceof Error ? err.message : String(err),
        this.botToken
      );
      if (msg.includes('OVERSIZE_PAYLOAD')) throw err;
      throw new Error(`TRUNCATE_STREAM: File stream interrupted during download (${msg})`);
    }

    if (receivedBytes === 0) {
      throw new Error('CORRUPTED_ATTACHMENT: Downloaded file is empty (0 bytes)');
    }
    if (declaredLen !== null && receivedBytes !== declaredLen) {
      throw new Error(
        `CONTENT_LENGTH_MISMATCH: expected ${declaredLen} bytes, received ${receivedBytes} bytes`
      );
    }

    return Buffer.concat(chunks, receivedBytes);
  }
}
