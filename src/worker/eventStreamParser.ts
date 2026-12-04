import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import { StringDecoder } from 'node:string_decoder';

export interface StreamEvent {
  type: 'PROGRESS' | 'CHECKPOINT' | 'AWAITING_INPUT' | 'COMPLETED' | 'FATAL_ERROR' | 'LOG';
  payload?: string;
  rawText: string;
}

const PROGRESS_REGEX = /\[\[JOB_PROGRESS:\s*([^\]]+)\]\]/;
const AWAITING_INPUT_REGEX = /\[\[(?:JOB_)?AWAITING_INPUT:\s*([^\]]+)\]\]/;
const CHECKPOINT_REGEX = /\[\[JOB_CHECKPOINT_VERIFICATION_REQUIRED\]\]/;
const COMPLETED_REGEX = /\[\[JOB_COMPLETED_SUCCESSFULLY\]\]/;
const FATAL_ERROR_REGEX = /\[\[FATAL_ERROR:\s*([^\]]+)\]\]/;
const JOB_EVENT_PREFIX_REGEX = /^\[JOB_EVENT:([A-Za-z0-9_-]+)\]\s+(.*)$/;

function timingSafeNonceEquals(expected: string, actual: string): boolean {
  if (!expected || !actual) return false;
  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(actual, 'utf8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

export class EventStreamParser extends EventEmitter {
  private lineBuffer: string = '';
  private streamTextBuffer: string = '';
  private sawStreamDeltas: boolean = false;
  private readonly sessionNonce: string;
  private readonly decoder: StringDecoder;
  /** If true, all structural tokens must be prefixed at line start with the authenticated session nonce */
  private readonly requireNonce: boolean;

  constructor(sessionNonce: string = '', requireNonce: boolean = Boolean(sessionNonce)) {
    super();
    this.sessionNonce = sessionNonce;
    this.requireNonce = requireNonce;
    this.decoder = new StringDecoder('utf8');
  }

  /**
   * Process a raw Buffer chunk, decoding UTF-8 incrementally across chunk boundaries.
   */
  processBuffer(buf: Buffer): StreamEvent[] {
    return this.processChunk(buf);
  }

  /**
   * Flush any remaining bytes in the UTF-8 decoder and any trailing unterminated line at EOF.
   */
  flush(): StreamEvent[] {
    const remainingDecoded = this.decoder.end();
    this.lineBuffer += remainingDecoded;
    const events: StreamEvent[] = [];
    if (this.lineBuffer.length > 0) {
      const trailing = this.lineBuffer;
      this.lineBuffer = '';
      this.processSingleLine(trailing, events);
    }
    this.flushStreamTextBuffer(events);
    return events;
  }

  /**
   * Process a string or Buffer chunk, splitting on newlines and parsing authenticated tokens.
   */
  processChunk(chunk: string | Buffer): StreamEvent[] {
    const text = Buffer.isBuffer(chunk) ? this.decoder.write(chunk) : chunk;
    if (!text) return [];

    this.lineBuffer += text;
    const lines = this.lineBuffer.split('\n');
    this.lineBuffer = lines.pop() ?? '';

    const events: StreamEvent[] = [];
    for (const line of lines) {
      this.processSingleLine(line, events);
    }

    return events;
  }

  private authenticateLine(trimmed: string): { authenticated: boolean; content: string } {
    if (!this.requireNonce) {
      const prefixMatch = trimmed.match(JOB_EVENT_PREFIX_REGEX);
      return {
        authenticated: true,
        content: prefixMatch ? prefixMatch[2].trim() : trimmed,
      };
    }

    if (!this.sessionNonce) {
      return { authenticated: false, content: trimmed };
    }

    const prefixMatch = trimmed.match(JOB_EVENT_PREFIX_REGEX);
    if (prefixMatch) {
      if (timingSafeNonceEquals(this.sessionNonce, prefixMatch[1])) {
        return { authenticated: true, content: prefixMatch[2].trim() };
      }
      return { authenticated: false, content: trimmed };
    }

    // Legacy line-start bare nonce prefix: "<nonce> [[...]]"
    if (trimmed.startsWith(`${this.sessionNonce} `)) {
      return {
        authenticated: true,
        content: trimmed.slice(this.sessionNonce.length + 1).trim(),
      };
    }

    return { authenticated: false, content: trimmed };
  }

  private processSingleLine(rawLine: string, events: StreamEvent[]): void {
    const line = rawLine.replace(/\r$/, '');
    const trimmed = line.trim();
    if (trimmed.length === 0) return;

    if (trimmed.startsWith('{') && this.tryProcessStreamJsonLine(trimmed, events)) {
      return;
    }

    this.evaluateTextLine(line, trimmed, events);
  }

  private tryProcessStreamJsonLine(trimmed: string, events: StreamEvent[]): boolean {
    let parsed: Record<string, any>;
    try {
      const candidate = JSON.parse(trimmed);
      if (!candidate || typeof candidate !== 'object' || typeof candidate.event !== 'string') {
        return false;
      }
      parsed = candidate as Record<string, any>;
    } catch {
      return false;
    }

    if (parsed.event === 'init') {
      this.sawStreamDeltas = false;
      this.streamTextBuffer = '';
      if (typeof parsed.conversation_id === 'string' && parsed.conversation_id.trim()) {
        this.emit('conversation_id', parsed.conversation_id.trim());
      }
      return true;
    }

    if (parsed.event === 'step_update' && parsed.step_update && typeof parsed.step_update === 'object') {
      const su = parsed.step_update as Record<string, any>;
      if (
        su.step_type === 'agent_response' &&
        typeof su.text_delta === 'string' &&
        su.text_delta.length > 0
      ) {
        this.sawStreamDeltas = true;
        this.feedStreamText(su.text_delta, events);
      }
      return true;
    }

    if (parsed.event === 'result' && parsed.result && typeof parsed.result === 'object') {
      const res = parsed.result as Record<string, any>;
      if (!this.sawStreamDeltas && typeof res.response === 'string' && res.response.length > 0) {
        this.feedStreamText(res.response, events);
      }
      this.flushStreamTextBuffer(events);
      if (res.status === 'ERROR' && typeof res.error === 'string' && res.error.trim()) {
        this.emit('stream_error', res.error.trim());
      }
      return true;
    }

    return false;
  }

  private feedStreamText(textDelta: string, events: StreamEvent[]): void {
    this.streamTextBuffer += textDelta;
    const lines = this.streamTextBuffer.split('\n');
    this.streamTextBuffer = lines.pop() ?? '';
    for (const part of lines) {
      const clean = part.replace(/\r$/, '');
      const trimmed = clean.trim();
      if (trimmed.length > 0) {
        this.evaluateTextLine(clean, trimmed, events);
      }
    }
  }

  private flushStreamTextBuffer(events: StreamEvent[]): void {
    if (this.streamTextBuffer.length === 0) return;
    const trailing = this.streamTextBuffer.replace(/\r$/, '');
    this.streamTextBuffer = '';
    const trimmed = trailing.trim();
    if (trimmed.length > 0) {
      this.evaluateTextLine(trailing, trimmed, events);
    }
  }

  private evaluateTextLine(line: string, trimmed: string, events: StreamEvent[]): void {
    const { authenticated, content } = this.authenticateLine(trimmed);

    if (authenticated) {
      const progressMatch = content.match(PROGRESS_REGEX);
      if (progressMatch) {
        const ev: StreamEvent = { type: 'PROGRESS', payload: progressMatch[1].trim(), rawText: line };
        events.push(ev);
        this.emit('progress', ev.payload);
        return;
      }

      const awaitingMatch = content.match(AWAITING_INPUT_REGEX);
      if (awaitingMatch) {
        const ev: StreamEvent = {
          type: 'AWAITING_INPUT',
          payload: awaitingMatch[1].trim(),
          rawText: line,
        };
        events.push(ev);
        this.emit('awaiting_input', ev.payload);
        return;
      }

      if (CHECKPOINT_REGEX.test(content)) {
        const ev: StreamEvent = { type: 'CHECKPOINT', rawText: line };
        events.push(ev);
        this.emit('checkpoint');
        return;
      }

      if (COMPLETED_REGEX.test(content)) {
        const ev: StreamEvent = { type: 'COMPLETED', rawText: line };
        events.push(ev);
        this.emit('completed');
        return;
      }

      const fatalMatch = content.match(FATAL_ERROR_REGEX);
      if (fatalMatch) {
        const ev: StreamEvent = { type: 'FATAL_ERROR', payload: fatalMatch[1].trim(), rawText: line };
        events.push(ev);
        this.emit('fatal_error', ev.payload);
        return;
      }
    }

    events.push({ type: 'LOG', rawText: line });
    this.emit('log', line);
  }
}
