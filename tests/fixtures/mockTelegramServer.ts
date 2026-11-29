import http from 'node:http';
import { isValidPngBuffer } from './attachmentGenerator.ts';
import { TEST_IDS } from './jobAndProfileFixtures.ts';

export type TelegramBotRole = 'ingestion' | 'solver';

export type TelegramFault =
  | { kind: '429'; retryAfterSec?: number }
  | { kind: '500'; description?: string }
  | { kind: '502'; description?: string }
  | { kind: 'MESSAGE_ID_INVALID' }
  | { kind: 'TRUNCATE_STREAM'; sendBytes?: number }
  | { kind: 'CONTENT_LENGTH_MISMATCH'; declaredBytes?: number; actualBytes?: number }
  | { kind: 'OVERSIZE_PAYLOAD'; sizeBytes?: number };

export interface RegisteredTelegramFile {
  fileId: string;
  fileUniqueId: string;
  filePath: string;
  content: Buffer;
  declaredSize?: number;
}

export interface RecordedTelegramMessage {
  botRole: TelegramBotRole;
  token: string;
  message_id: number;
  chat_id: number;
  text: string;
  parse_mode?: string;
  reply_to_message_id?: number;
  reply_markup?: unknown;
  edits: Array<{ text: string; reply_markup?: unknown; editedAt: string }>;
}

export interface RecordedTelegramPhoto {
  botRole: TelegramBotRole;
  token: string;
  message_id: number;
  chat_id: number;
  caption: string;
  parse_mode?: string;
  reply_to_message_id?: number;
  reply_markup?: unknown;
  photoBytes: Buffer;
}

export interface RecordedCallbackAnswer {
  botRole: TelegramBotRole;
  callback_query_id: string;
  text?: string;
  show_alert?: boolean;
}

export interface MockTelegramServerOptions {
  ingestionToken?: string;
  solverToken?: string;
  ingestionCanReadAllGroupMessages?: boolean;
  solverCanReadAllGroupMessages?: boolean;
}

export interface MockTelegramServer {
  port: number;
  baseUrl: string;
  ingestionToken: string;
  solverToken: string;
  sentMessages: RecordedTelegramMessage[];
  sentPhotos: RecordedTelegramPhoto[];
  answeredCallbacks: RecordedCallbackAnswer[];
  callLog: Array<{ method: string; botRole: TelegramBotRole | 'unknown'; status: number; path: string }>;
  setBotPrivacy(role: TelegramBotRole, canReadAllGroupMessages: boolean): void;
  pushUpdate(role: TelegramBotRole, updatePayload: Record<string, unknown>): number;
  registerFile(file: { fileId: string; filePath?: string; content: Buffer; declaredSize?: number }): RegisteredTelegramFile;
  enqueueFault(endpoint: string | '*', fault: TelegramFault): void;
  clearFaults(): void;
  close(): Promise<void>;
}

const ALLOWED_TELEGRAM_HTML_TAGS = new Set([
  'b',
  'strong',
  'i',
  'em',
  'u',
  'ins',
  's',
  'strike',
  'del',
  'code',
  'pre',
  'a',
  'blockquote',
  'tg-spoiler',
]);

/**
 * Validates Telegram HTML formatting strictly:
 * - Rejects raw unescaped `<` (not part of a recognized HTML tag)
 * - Rejects disallowed tags like `<script>`, `<img>`, `<iframe...>`
 * - Rejects unclosed or mismatched tags
 */
export function validateTelegramHtml(input: string): { ok: true } | { ok: false; reason: string } {
  const stack: string[] = [];
  let i = 0;

  while (i < input.length) {
    const ch = input[i];
    if (ch === '<') {
      const closeIdx = input.indexOf('>', i + 1);
      if (closeIdx === -1) {
        return { ok: false, reason: "Bad Request: can't parse entities: Unclosed '<' character" };
      }
      const tagContent = input.slice(i + 1, closeIdx).trim();
      if (!tagContent) {
        return { ok: false, reason: "Bad Request: can't parse entities: Empty tag" };
      }
      const isClosing = tagContent.startsWith('/');
      const rawName = (isClosing ? tagContent.slice(1) : tagContent).split(/[\s/]/)[0].toLowerCase();
      if (!ALLOWED_TELEGRAM_HTML_TAGS.has(rawName)) {
        return {
          ok: false,
          reason: `Bad Request: can't parse entities: Unsupported start tag "${rawName}"`,
        };
      }
      if (isClosing) {
        const expected = stack.pop();
        if (expected !== rawName) {
          return {
            ok: false,
            reason: `Bad Request: can't parse entities: Unexpected end tag "</${rawName}>"`,
          };
        }
      } else {
        const isSelfClosing = tagContent === `${rawName}/` || /\s\/$/.test(tagContent);
        if (!isSelfClosing) {
          stack.push(rawName);
        }
      }
      i = closeIdx + 1;
      continue;
    }
    i += 1;
  }

  if (stack.length > 0) {
    return {
      ok: false,
      reason: `Bad Request: can't parse entities: Unclosed tag "<${stack[stack.length - 1]}>"`,
    };
  }
  return { ok: true };
}

function parseMultipartFormData(
  body: Buffer,
  contentType: string
): { fields: Record<string, string>; files: Record<string, { filename: string; data: Buffer }> } {
  const match = contentType.match(/boundary=(?:"([^"]+)"|([^;\s]+))/i);
  if (!match) {
    throw new Error('Missing multipart boundary');
  }
  const boundary = match[1] || match[2];
  const delimiter = Buffer.from(`--${boundary}`, 'latin1');

  const fields: Record<string, string> = {};
  const files: Record<string, { filename: string; data: Buffer }> = {};

  let pos = body.indexOf(delimiter);
  while (pos !== -1) {
    const partStart = pos + delimiter.length;
    // Check closing '--'
    if (body.subarray(partStart, partStart + 2).toString('latin1') === '--') {
      break;
    }
    const afterBoundary =
      body[partStart] === 0x0d && body[partStart + 1] === 0x0a ? partStart + 2 : partStart;
    const nextBoundary = body.indexOf(delimiter, afterBoundary);
    if (nextBoundary === -1) break;

    let partBuf = body.subarray(afterBoundary, nextBoundary);
    if (partBuf.length >= 2 && partBuf[partBuf.length - 2] === 0x0d && partBuf[partBuf.length - 1] === 0x0a) {
      partBuf = partBuf.subarray(0, partBuf.length - 2);
    }

    const headerSep = partBuf.indexOf(Buffer.from('\r\n\r\n', 'latin1'));
    if (headerSep !== -1) {
      const headerStr = partBuf.subarray(0, headerSep).toString('utf8');
      const contentBuf = partBuf.subarray(headerSep + 4);
      const nameMatch = headerStr.match(/name="([^"]+)"/i);
      const filenameMatch = headerStr.match(/filename="([^"]+)"/i);
      if (nameMatch) {
        const fieldName = nameMatch[1];
        if (filenameMatch) {
          files[fieldName] = { filename: filenameMatch[1], data: Buffer.from(contentBuf) };
        } else {
          fields[fieldName] = contentBuf.toString('utf8');
        }
      }
    }

    pos = nextBoundary;
  }

  return { fields, files };
}

function readRequestBody(req: http.IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function sendJson(res: http.ServerResponse, status: number, payload: unknown): void {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json',
    'Content-Length': String(Buffer.byteLength(body)),
  });
  res.end(body);
}

export async function startMockTelegramServer(
  options: MockTelegramServerOptions = {}
): Promise<MockTelegramServer> {
  const ingestionToken = options.ingestionToken ?? TEST_IDS.INGESTION_TOKEN;
  const solverToken = options.solverToken ?? TEST_IDS.SOLVER_TOKEN;

  const botPrivacy: Record<TelegramBotRole, boolean> = {
    ingestion: options.ingestionCanReadAllGroupMessages ?? true,
    solver: options.solverCanReadAllGroupMessages ?? true,
  };

  let nextMessageId = 1000;
  let nextUpdateId: Record<TelegramBotRole, number> = { ingestion: 1, solver: 1 };
  const pendingUpdates: Record<TelegramBotRole, Array<Record<string, unknown> & { update_id: number }>> = {
    ingestion: [],
    solver: [],
  };
  const knownCallbackIds = new Set<string>();
  const answeredCallbackIds = new Set<string>();

  const sentMessages: RecordedTelegramMessage[] = [];
  const sentPhotos: RecordedTelegramPhoto[] = [];
  const answeredCallbacks: RecordedCallbackAnswer[] = [];
  const callLog: Array<{ method: string; botRole: TelegramBotRole | 'unknown'; status: number; path: string }> = [];

  const messageOwners = new Map<number, { token: string; chatId: number; record: RecordedTelegramMessage }>();
  const registeredFiles = new Map<string, RegisteredTelegramFile>();
  const filesByPath = new Map<string, RegisteredTelegramFile>();
  const faultQueues = new Map<string, TelegramFault[]>();

  function resolveRole(token: string): TelegramBotRole | null {
    if (token === ingestionToken) return 'ingestion';
    if (token === solverToken) return 'solver';
    return null;
  }

  function dequeueFault(endpoint: string): TelegramFault | undefined {
    const specific = faultQueues.get(endpoint);
    if (specific && specific.length > 0) {
      return specific.shift();
    }
    const wildcard = faultQueues.get('*');
    if (wildcard && wildcard.length > 0) {
      return wildcard.shift();
    }
    return undefined;
  }

  function applyStandardFault(
    res: http.ServerResponse,
    fault: TelegramFault,
    method: string,
    botRole: TelegramBotRole | 'unknown',
    reqPath: string
  ): boolean {
    if (fault.kind === '429') {
      const retry = fault.retryAfterSec ?? 1;
      callLog.push({ method, botRole, status: 429, path: reqPath });
      sendJson(res, 429, {
        ok: false,
        error_code: 429,
        description: `Too Many Requests: retry after ${retry}`,
        parameters: { retry_after: retry },
      });
      return true;
    }
    if (fault.kind === '500' || fault.kind === '502') {
      const code = Number(fault.kind);
      callLog.push({ method, botRole, status: code, path: reqPath });
      sendJson(res, code, {
        ok: false,
        error_code: code,
        description: fault.description ?? `Internal Telegram mock error (${code})`,
      });
      return true;
    }
    if (fault.kind === 'MESSAGE_ID_INVALID') {
      callLog.push({ method, botRole, status: 400, path: reqPath });
      sendJson(res, 400, {
        ok: false,
        error_code: 400,
        description: 'Bad Request: MESSAGE_ID_INVALID',
      });
      return true;
    }
    return false;
  }

  const server = http.createServer(async (req, res) => {
    const rawUrl = req.url ?? '/';
    const parsedUrl = new URL(rawUrl, 'http://127.0.0.1');
    const pathname = parsedUrl.pathname;

    // Handle file download: /file/bot<token>/<file_path>
    const fileMatch = pathname.match(/^\/file\/bot([^/]+)\/(.+)$/);
    if (fileMatch) {
      const token = decodeURIComponent(fileMatch[1]);
      const filePath = decodeURIComponent(fileMatch[2]);
      const role = resolveRole(token);
      if (!role) {
        callLog.push({ method: 'downloadFile', botRole: 'unknown', status: 401, path: pathname });
        sendJson(res, 401, { ok: false, error_code: 401, description: 'Unauthorized' });
        return;
      }

      const fault = dequeueFault('downloadFile');
      if (fault) {
        if (applyStandardFault(res, fault, 'downloadFile', role, pathname)) return;
        if (fault.kind === 'TRUNCATE_STREAM') {
          callLog.push({ method: 'downloadFile', botRole: role, status: 200, path: pathname });
          const partial = Buffer.from('%PDF-1.4\n1 0 obj\n', 'latin1').subarray(0, fault.sendBytes ?? 12);
          res.writeHead(200, {
            'Content-Type': 'application/octet-stream',
            'Content-Length': '1024',
          });
          res.write(partial);
          setTimeout(() => {
            res.socket?.destroy();
          }, 5);
          return;
        }
        if (fault.kind === 'CONTENT_LENGTH_MISMATCH') {
          callLog.push({ method: 'downloadFile', botRole: role, status: 200, path: pathname });
          const declared = fault.declaredBytes ?? 4096;
          const actual = Buffer.alloc(fault.actualBytes ?? 128, 0x41);
          res.writeHead(200, {
            'Content-Type': 'application/octet-stream',
            'Content-Length': String(declared),
          });
          res.write(actual);
          setTimeout(() => {
            res.socket?.destroy();
          }, 5);
          return;
        }
        if (fault.kind === 'OVERSIZE_PAYLOAD') {
          callLog.push({ method: 'downloadFile', botRole: role, status: 200, path: pathname });
          const sizeBytes = fault.sizeBytes ?? 21 * 1024 * 1024;
          const chunk = Buffer.alloc(1024 * 1024, 0x41);
          res.writeHead(200, {
            'Content-Type': 'application/octet-stream',
            'Content-Length': String(sizeBytes),
          });
          let remaining = sizeBytes;
          while (remaining > 0) {
            const slice = remaining >= chunk.length ? chunk : chunk.subarray(0, remaining);
            res.write(slice);
            remaining -= slice.length;
          }
          res.end();
          return;
        }
      }

      const file = filesByPath.get(filePath);
      if (!file) {
        callLog.push({ method: 'downloadFile', botRole: role, status: 404, path: pathname });
        sendJson(res, 404, { ok: false, error_code: 404, description: 'Not Found' });
        return;
      }

      callLog.push({ method: 'downloadFile', botRole: role, status: 200, path: pathname });
      res.writeHead(200, {
        'Content-Type': 'application/octet-stream',
        'Content-Length': String(file.content.length),
      });
      res.end(file.content);
      return;
    }

    // Handle Bot API: /bot<token>/<method>
    const apiMatch = pathname.match(/^\/bot([^/]+)\/([A-Za-z0-9_]+)$/);
    if (!apiMatch) {
      callLog.push({ method: 'unknown', botRole: 'unknown', status: 404, path: pathname });
      sendJson(res, 404, { ok: false, error_code: 404, description: 'Not Found' });
      return;
    }

    const token = decodeURIComponent(apiMatch[1]);
    const method = apiMatch[2];
    const role = resolveRole(token);

    if (!role) {
      callLog.push({ method, botRole: 'unknown', status: 401, path: pathname });
      sendJson(res, 401, { ok: false, error_code: 401, description: 'Unauthorized' });
      return;
    }

    const bodyBuf = await readRequestBody(req);
    const contentType = String(req.headers['content-type'] ?? '');

    const fault = dequeueFault(method);
    if (fault && applyStandardFault(res, fault, method, role, pathname)) {
      return;
    }

    let jsonParams: Record<string, unknown> = {};
    if (req.method === 'GET' || !contentType.includes('multipart/form-data')) {
      for (const [k, v] of parsedUrl.searchParams.entries()) {
        jsonParams[k] = v;
      }
      if (bodyBuf.length > 0 && contentType.includes('application/json')) {
        try {
          jsonParams = { ...jsonParams, ...(JSON.parse(bodyBuf.toString('utf8')) as Record<string, unknown>) };
        } catch {
          callLog.push({ method, botRole: role, status: 400, path: pathname });
          sendJson(res, 400, { ok: false, error_code: 400, description: 'Bad Request: invalid JSON' });
          return;
        }
      }
    }

    if (method === 'getMe') {
      callLog.push({ method, botRole: role, status: 200, path: pathname });
      sendJson(res, 200, {
        ok: true,
        result: {
          id: role === 'ingestion' ? 111111111 : 222222222,
          is_bot: true,
          first_name: role === 'ingestion' ? 'JobAutomIngestionBot' : 'JobAutomSolverBot',
          username: role === 'ingestion' ? 'jobautom_ingest_test_bot' : 'jobautom_solver_test_bot',
          can_join_groups: true,
          can_read_all_group_messages: botPrivacy[role],
          supports_inline_queries: false,
        },
      });
      return;
    }

    if (method === 'getUpdates') {
      const offsetRaw = jsonParams.offset !== undefined ? Number(jsonParams.offset) : undefined;
      if (offsetRaw !== undefined && Number.isFinite(offsetRaw)) {
        pendingUpdates[role] = pendingUpdates[role].filter((u) => u.update_id >= offsetRaw);
      }

      const limitRaw = jsonParams.limit !== undefined ? Number(jsonParams.limit) : 100;
      const limit = Number.isFinite(limitRaw) && limitRaw > 0 ? Math.min(100, limitRaw) : 100;
      let updates = pendingUpdates[role].slice(0, limit);

      const timeoutSec = jsonParams.timeout !== undefined ? Number(jsonParams.timeout) : 0;
      if (updates.length === 0 && Number.isFinite(timeoutSec) && timeoutSec > 0) {
        // Short non-blocking wait so long-poll tests execute quickly while exercising real polling path
        await new Promise((r) => setTimeout(r, Math.min(40, timeoutSec * 1000)));
        updates = pendingUpdates[role].slice(0, limit);
      }

      callLog.push({ method, botRole: role, status: 200, path: pathname });
      sendJson(res, 200, { ok: true, result: updates });
      return;
    }

    if (method === 'sendMessage') {
      const chatId = Number(jsonParams.chat_id);
      const text = String(jsonParams.text ?? '');
      const parseMode = jsonParams.parse_mode !== undefined ? String(jsonParams.parse_mode) : undefined;
      const replyToId =
        jsonParams.reply_to_message_id !== undefined ? Number(jsonParams.reply_to_message_id) : undefined;

      if (!Number.isFinite(chatId) || text.length === 0) {
        callLog.push({ method, botRole: role, status: 400, path: pathname });
        sendJson(res, 400, { ok: false, error_code: 400, description: 'Bad Request: chat_id and text required' });
        return;
      }

      if (text.length > 4096) {
        callLog.push({ method, botRole: role, status: 400, path: pathname });
        sendJson(res, 400, { ok: false, error_code: 400, description: 'Bad Request: message is too long' });
        return;
      }

      if (parseMode === 'HTML') {
        const check = validateTelegramHtml(text);
        if (!check.ok) {
          callLog.push({ method, botRole: role, status: 400, path: pathname });
          sendJson(res, 400, { ok: false, error_code: 400, description: check.reason });
          return;
        }
      }

      const msgId = nextMessageId++;
      const record: RecordedTelegramMessage = {
        botRole: role,
        token,
        message_id: msgId,
        chat_id: chatId,
        text,
        parse_mode: parseMode,
        reply_to_message_id: replyToId,
        reply_markup: jsonParams.reply_markup,
        edits: [],
      };
      sentMessages.push(record);
      messageOwners.set(msgId, { token, chatId, record });

      callLog.push({ method, botRole: role, status: 200, path: pathname });
      sendJson(res, 200, {
        ok: true,
        result: {
          message_id: msgId,
          chat: { id: chatId, type: 'supergroup' },
          date: Math.floor(Date.now() / 1000),
          text,
        },
      });
      return;
    }

    if (method === 'editMessageText') {
      const chatId = Number(jsonParams.chat_id);
      const messageId = Number(jsonParams.message_id);
      const text = String(jsonParams.text ?? '');
      const parseMode = jsonParams.parse_mode !== undefined ? String(jsonParams.parse_mode) : undefined;

      const owner = messageOwners.get(messageId);
      if (!owner || owner.token !== token || owner.chatId !== chatId) {
        callLog.push({ method, botRole: role, status: 400, path: pathname });
        sendJson(res, 400, {
          ok: false,
          error_code: 400,
          description: "Bad Request: message can't be edited",
        });
        return;
      }

      if (text.length > 4096) {
        callLog.push({ method, botRole: role, status: 400, path: pathname });
        sendJson(res, 400, { ok: false, error_code: 400, description: 'Bad Request: message is too long' });
        return;
      }

      if (parseMode === 'HTML') {
        const check = validateTelegramHtml(text);
        if (!check.ok) {
          callLog.push({ method, botRole: role, status: 400, path: pathname });
          sendJson(res, 400, { ok: false, error_code: 400, description: check.reason });
          return;
        }
      }

      owner.record.text = text;
      owner.record.reply_markup = jsonParams.reply_markup;
      owner.record.edits.push({
        text,
        reply_markup: jsonParams.reply_markup,
        editedAt: new Date().toISOString(),
      });

      callLog.push({ method, botRole: role, status: 200, path: pathname });
      sendJson(res, 200, {
        ok: true,
        result: {
          message_id: messageId,
          chat: { id: chatId, type: 'supergroup' },
          date: Math.floor(Date.now() / 1000),
          edit_date: Math.floor(Date.now() / 1000),
          text,
        },
      });
      return;
    }

    if (method === 'sendPhoto') {
      if (!contentType.includes('multipart/form-data')) {
        callLog.push({ method, botRole: role, status: 400, path: pathname });
        sendJson(res, 400, { ok: false, error_code: 400, description: 'Bad Request: multipart/form-data expected' });
        return;
      }

      let parsed: ReturnType<typeof parseMultipartFormData>;
      try {
        parsed = parseMultipartFormData(bodyBuf, contentType);
      } catch (err) {
        callLog.push({ method, botRole: role, status: 400, path: pathname });
        sendJson(res, 400, { ok: false, error_code: 400, description: (err as Error).message });
        return;
      }

      const chatId = Number(parsed.fields.chat_id);
      const caption = parsed.fields.caption ?? '';
      const parseMode = parsed.fields.parse_mode;
      const replyToId = parsed.fields.reply_to_message_id
        ? Number(parsed.fields.reply_to_message_id)
        : undefined;
      let replyMarkup: unknown = undefined;
      if (parsed.fields.reply_markup) {
        try {
          replyMarkup = JSON.parse(parsed.fields.reply_markup);
        } catch {
          replyMarkup = parsed.fields.reply_markup;
        }
      }

      if (!Number.isFinite(chatId)) {
        callLog.push({ method, botRole: role, status: 400, path: pathname });
        sendJson(res, 400, { ok: false, error_code: 400, description: 'Bad Request: chat_id is required' });
        return;
      }

      if (caption.length > 1024) {
        callLog.push({ method, botRole: role, status: 400, path: pathname });
        sendJson(res, 400, {
          ok: false,
          error_code: 400,
          description: 'Bad Request: message caption is too long',
        });
        return;
      }

      if (parseMode === 'HTML' && caption.length > 0) {
        const check = validateTelegramHtml(caption);
        if (!check.ok) {
          callLog.push({ method, botRole: role, status: 400, path: pathname });
          sendJson(res, 400, { ok: false, error_code: 400, description: check.reason });
          return;
        }
      }

      const photoFile = parsed.files.photo;
      if (!photoFile || photoFile.data.length === 0 || !isValidPngBuffer(photoFile.data)) {
        callLog.push({ method, botRole: role, status: 400, path: pathname });
        sendJson(res, 400, {
          ok: false,
          error_code: 400,
          description: 'Bad Request: Image_process_failed (invalid or empty PNG payload)',
        });
        return;
      }

      const msgId = nextMessageId++;
      sentPhotos.push({
        botRole: role,
        token,
        message_id: msgId,
        chat_id: chatId,
        caption,
        parse_mode: parseMode,
        reply_to_message_id: replyToId,
        reply_markup: replyMarkup,
        photoBytes: photoFile.data,
      });

      callLog.push({ method, botRole: role, status: 200, path: pathname });
      sendJson(res, 200, {
        ok: true,
        result: {
          message_id: msgId,
          chat: { id: chatId, type: 'supergroup' },
          date: Math.floor(Date.now() / 1000),
          caption,
          photo: [
            {
              file_id: `photo_${msgId}`,
              file_unique_id: `uniq_photo_${msgId}`,
              width: 1,
              height: 1,
              file_size: photoFile.data.length,
            },
          ],
        },
      });
      return;
    }

    if (method === 'answerCallbackQuery') {
      const cbId = String(jsonParams.callback_query_id ?? '');
      if (!cbId || !knownCallbackIds.has(cbId) || answeredCallbackIds.has(cbId)) {
        callLog.push({ method, botRole: role, status: 400, path: pathname });
        sendJson(res, 400, {
          ok: false,
          error_code: 400,
          description: 'Bad Request: query is too old and response timeout expired or query ID is invalid',
        });
        return;
      }
      answeredCallbackIds.add(cbId);
      answeredCallbacks.push({
        botRole: role,
        callback_query_id: cbId,
        text: jsonParams.text !== undefined ? String(jsonParams.text) : undefined,
        show_alert: jsonParams.show_alert !== undefined ? Boolean(jsonParams.show_alert) : undefined,
      });
      callLog.push({ method, botRole: role, status: 200, path: pathname });
      sendJson(res, 200, { ok: true, result: true });
      return;
    }

    if (method === 'getFile') {
      const fileId = String(jsonParams.file_id ?? '');
      const reg = registeredFiles.get(fileId);
      if (!reg) {
        callLog.push({ method, botRole: role, status: 400, path: pathname });
        sendJson(res, 400, { ok: false, error_code: 400, description: 'Bad Request: invalid file_id' });
        return;
      }

      const fileSize = reg.declaredSize ?? reg.content.length;
      callLog.push({ method, botRole: role, status: 200, path: pathname });
      sendJson(res, 200, {
        ok: true,
        result: {
          file_id: reg.fileId,
          file_unique_id: reg.fileUniqueId,
          file_size: fileSize,
          file_path: reg.filePath,
        },
      });
      return;
    }

    callLog.push({ method, botRole: role, status: 404, path: pathname });
    sendJson(res, 404, { ok: false, error_code: 404, description: `Unknown Bot API method: ${method}` });
  });

  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve());
  });

  const addr = server.address();
  if (!addr || typeof addr === 'string') {
    throw new Error('Failed to bind mock Telegram server');
  }

  return {
    port: addr.port,
    baseUrl: `http://127.0.0.1:${addr.port}`,
    ingestionToken,
    solverToken,
    sentMessages,
    sentPhotos,
    answeredCallbacks,
    callLog,
    setBotPrivacy(role, canReadAllGroupMessages) {
      botPrivacy[role] = canReadAllGroupMessages;
    },
    pushUpdate(role, updatePayload) {
      const updateId =
        typeof updatePayload.update_id === 'number'
          ? updatePayload.update_id
          : nextUpdateId[role]++;
      if (updateId >= nextUpdateId[role]) {
        nextUpdateId[role] = updateId + 1;
      }
      const cb = updatePayload.callback_query as { id?: string } | undefined;
      if (cb?.id) {
        knownCallbackIds.add(cb.id);
      }
      pendingUpdates[role].push({ ...updatePayload, update_id: updateId });
      return updateId;
    },
    registerFile(file) {
      const filePath = file.filePath ?? `documents/${file.fileId}`;
      const reg: RegisteredTelegramFile = {
        fileId: file.fileId,
        fileUniqueId: `uniq_${file.fileId}`,
        filePath,
        content: file.content,
        declaredSize: file.declaredSize,
      };
      registeredFiles.set(file.fileId, reg);
      filesByPath.set(filePath, reg);
      return reg;
    },
    enqueueFault(endpoint, fault) {
      const list = faultQueues.get(endpoint) ?? [];
      list.push(fault);
      faultQueues.set(endpoint, list);
    },
    clearFaults() {
      faultQueues.clear();
    },
    async close() {
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
