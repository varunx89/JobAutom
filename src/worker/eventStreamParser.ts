import { EventEmitter } from 'node:events';

export interface StreamEvent {
  type: 'PROGRESS' | 'CHECKPOINT' | 'COMPLETED' | 'FATAL_ERROR' | 'LOG';
  payload?: string;
  rawText: string;
}

/**
 * Regex patterns matching structured tokens emitted by the agent stream.
 */
const PROGRESS_REGEX = /\[\[JOB_PROGRESS:\s*([^\]]+)\]\]/;
const CHECKPOINT_REGEX = /\[\[JOB_CHECKPOINT_VERIFICATION_REQUIRED\]\]/;
const COMPLETED_REGEX = /\[\[JOB_COMPLETED_SUCCESSFULLY\]\]/;
const FATAL_ERROR_REGEX = /\[\[FATAL_ERROR:\s*([^\]]+)\]\]/;

export class EventStreamParser extends EventEmitter {
  private lineBuffer: string = '';

  processChunk(chunk: string): StreamEvent[] {
    this.lineBuffer += chunk;
    const lines = this.lineBuffer.split('\n');
    // Keep incomplete trailing line in buffer
    this.lineBuffer = lines.pop() || '';

    const events: StreamEvent[] = [];
    for (const line of lines) {
      const trimmed = line.trim();

      const progressMatch = trimmed.match(PROGRESS_REGEX);
      if (progressMatch) {
        const ev: StreamEvent = { type: 'PROGRESS', payload: progressMatch[1].trim(), rawText: line };
        events.push(ev);
        this.emit('progress', ev.payload);
        continue;
      }

      if (CHECKPOINT_REGEX.test(trimmed)) {
        const ev: StreamEvent = { type: 'CHECKPOINT', rawText: line };
        events.push(ev);
        this.emit('checkpoint');
        continue;
      }

      if (COMPLETED_REGEX.test(trimmed)) {
        const ev: StreamEvent = { type: 'COMPLETED', rawText: line };
        events.push(ev);
        this.emit('completed');
        continue;
      }

      const fatalMatch = trimmed.match(FATAL_ERROR_REGEX);
      if (fatalMatch) {
        const ev: StreamEvent = { type: 'FATAL_ERROR', payload: fatalMatch[1].trim(), rawText: line };
        events.push(ev);
        this.emit('fatal_error', ev.payload);
        continue;
      }

      if (trimmed.length > 0) {
        events.push({ type: 'LOG', rawText: line });
        this.emit('log', line);
      }
    }

    return events;
  }
}
