import crypto from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';

export type DisambiguationStatus =
  | 'AWAITING_DISAMBIGUATION'
  | 'RESOLVED'
  | 'EXPIRED'
  | 'CANCELLED';

export interface DisambiguationSessionRecord {
  token: string;
  chat_id: number;
  user_id: number;
  message_id: number;
  parent_message_id: number;
  raw_post_text: string;
  candidates_json: string;
  command_options_json: string;
  status: DisambiguationStatus;
  created_at_ms: number;
  expires_at_ms: number;
  resolved_job_uuid: string | null;
  prompt_message_id: number | null;
  selected_index: number | null;
  resolved_at: string | null;
}

export interface CreateDisambiguationSessionParams {
  token?: string;
  chatId: number;
  userId: number;
  messageId: number;
  parentMessageId: number;
  rawPostText: string;
  candidatesJson: string;
  commandOptionsJson?: string;
  promptMessageId?: number | null;
  ttlMs?: number;
  nowMs?: number;
}

export interface ResolveDisambiguationResult {
  ok: boolean;
  status: 'RESOLVED' | 'EXPIRED' | 'ALREADY_RESOLVED' | 'INVALID_INDEX' | 'NOT_FOUND' | 'CANCELLED';
  session?: DisambiguationSessionRecord;
}

export const DEFAULT_DISAMBIGUATION_TTL_MS = 10 * 60 * 1000;

export class DisambiguationRepo {
  private db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.db = db;
  }

  private withImmediateTx<T>(fn: () => T): T {
    this.db.exec('BEGIN IMMEDIATE;');
    try {
      const result = fn();
      this.db.exec('COMMIT;');
      return result;
    } catch (err) {
      try {
        this.db.exec('ROLLBACK;');
      } catch {
        // ignore rollback error
      }
      throw err;
    }
  }

  createSession(params: CreateDisambiguationSessionParams): DisambiguationSessionRecord {
    const token = params.token ?? crypto.randomBytes(8).toString('hex');
    const nowMs = params.nowMs ?? Date.now();
    const ttlMs = params.ttlMs ?? DEFAULT_DISAMBIGUATION_TTL_MS;
    const expiresAtMs = nowMs + ttlMs;

    const stmt = this.db.prepare(`
      INSERT INTO disambiguation_sessions (
        token, chat_id, user_id, message_id, parent_message_id,
        raw_post_text, candidates_json, command_options_json,
        status, created_at_ms, expires_at_ms, prompt_message_id
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'AWAITING_DISAMBIGUATION', ?, ?, ?)
    `);

    stmt.run(
      token,
      params.chatId,
      params.userId,
      params.messageId,
      params.parentMessageId,
      params.rawPostText,
      params.candidatesJson,
      params.commandOptionsJson ?? '{}',
      nowMs,
      expiresAtMs,
      params.promptMessageId ?? null
    );

    return this.getByToken(token)!;
  }

  setPromptMessageId(token: string, promptMessageId: number): boolean {
    const stmt = this.db.prepare(`
      UPDATE disambiguation_sessions
      SET prompt_message_id = ?
      WHERE token = ?
    `);
    const res = stmt.run(promptMessageId, token);
    return Number(res.changes) > 0;
  }

  getByToken(token: string): DisambiguationSessionRecord | null {
    const stmt = this.db.prepare(`
      SELECT
        token, chat_id, user_id, message_id, parent_message_id,
        raw_post_text, candidates_json, command_options_json,
        status, created_at_ms, expires_at_ms, resolved_job_uuid,
        prompt_message_id, selected_index, resolved_at
      FROM disambiguation_sessions
      WHERE token = ?
    `);
    const row = stmt.get(token);
    return (row as unknown as DisambiguationSessionRecord) || null;
  }

  findActiveForUser(chatId: number, userId: number, nowMs: number = Date.now()): DisambiguationSessionRecord | null {
    const stmt = this.db.prepare(`
      SELECT
        token, chat_id, user_id, message_id, parent_message_id,
        raw_post_text, candidates_json, command_options_json,
        status, created_at_ms, expires_at_ms, resolved_job_uuid,
        prompt_message_id, selected_index, resolved_at
      FROM disambiguation_sessions
      WHERE chat_id = ?
        AND user_id = ?
        AND status = 'AWAITING_DISAMBIGUATION'
        AND expires_at_ms > ?
      ORDER BY created_at_ms DESC
      LIMIT 1
    `);
    const row = stmt.get(chatId, userId, nowMs);
    return (row as unknown as DisambiguationSessionRecord) || null;
  }

  /**
   * Atomically resolves a disambiguation session using CAS.
   * When candidates_json holds objects with a numeric `.index`, `selectedIndex` matches `candidate.index`.
   * Otherwise `selectedIndex` is validated as a 0-based array index.
   */
  resolveSession(
    token: string,
    selectedIndex: number,
    resolvedJobUuid: string | null = null,
    nowMs: number = Date.now()
  ): ResolveDisambiguationResult {
    return this.withImmediateTx(() => {
      const session = this.getByToken(token);
      if (!session) {
        return { ok: false, status: 'NOT_FOUND' };
      }

      if (session.status === 'RESOLVED') {
        return { ok: false, status: 'ALREADY_RESOLVED', session };
      }

      if (session.status === 'CANCELLED') {
        return { ok: false, status: 'CANCELLED', session };
      }

      if (session.status === 'EXPIRED' || nowMs >= session.expires_at_ms) {
        if (session.status === 'AWAITING_DISAMBIGUATION') {
          this.db
            .prepare(`
              UPDATE disambiguation_sessions
              SET status = 'EXPIRED'
              WHERE token = ? AND status = 'AWAITING_DISAMBIGUATION'
            `)
            .run(token);
        }
        return { ok: false, status: 'EXPIRED', session: this.getByToken(token) ?? session };
      }

      let candidates: unknown[];
      try {
        const parsed = JSON.parse(session.candidates_json);
        if (!Array.isArray(parsed)) {
          return { ok: false, status: 'INVALID_INDEX', session };
        }
        candidates = parsed;
      } catch {
        return { ok: false, status: 'INVALID_INDEX', session };
      }

      if (!Number.isInteger(selectedIndex)) {
        return { ok: false, status: 'INVALID_INDEX', session };
      }

      const hasExplicitIndices = candidates.some(
        (c) => typeof c === 'object' && c !== null && typeof (c as { index?: unknown }).index === 'number'
      );

      const isValidSelection = hasExplicitIndices
        ? candidates.some((c) => typeof c === 'object' && c !== null && (c as { index?: unknown }).index === selectedIndex)
        : selectedIndex >= 0 && selectedIndex < candidates.length;

      if (!isValidSelection) {
        return { ok: false, status: 'INVALID_INDEX', session };
      }

      const updateRes = this.db
        .prepare(`
          UPDATE disambiguation_sessions
          SET status = 'RESOLVED',
              selected_index = ?,
              resolved_job_uuid = ?,
              resolved_at = CURRENT_TIMESTAMP
          WHERE token = ? AND status = 'AWAITING_DISAMBIGUATION'
        `)
        .run(selectedIndex, resolvedJobUuid, token);

      if (Number(updateRes.changes) === 0) {
        const latest = this.getByToken(token);
        if (latest?.status === 'RESOLVED') {
          return { ok: false, status: 'ALREADY_RESOLVED', session: latest };
        }
        return { ok: false, status: 'EXPIRED', session: latest ?? session };
      }

      return { ok: true, status: 'RESOLVED', session: this.getByToken(token)! };
    });
  }

  cancelSession(token: string): boolean {
    const res = this.db
      .prepare(`
        UPDATE disambiguation_sessions
        SET status = 'CANCELLED',
            resolved_at = CURRENT_TIMESTAMP
        WHERE token = ? AND status = 'AWAITING_DISAMBIGUATION'
      `)
      .run(token);
    return Number(res.changes) > 0;
  }

  expireStaleSessions(nowMs: number = Date.now()): number {
    const res = this.db
      .prepare(`
        UPDATE disambiguation_sessions
        SET status = 'EXPIRED'
        WHERE status = 'AWAITING_DISAMBIGUATION'
          AND expires_at_ms <= ?
      `)
      .run(nowMs);
    return Number(res.changes);
  }

  pruneExpiredSessions(olderThanMs: number = 24 * 60 * 60 * 1000, nowMs: number = Date.now()): number {
    if (!Number.isFinite(olderThanMs) || olderThanMs < 0) {
      throw new RangeError(`olderThanMs must be non-negative, received: ${olderThanMs}`);
    }
    const cutoffMs = nowMs - olderThanMs;
    const res = this.db
      .prepare(`
        DELETE FROM disambiguation_sessions
        WHERE status IN ('EXPIRED', 'RESOLVED', 'CANCELLED')
          AND expires_at_ms < ?
      `)
      .run(cutoffMs);
    return Number(res.changes);
  }
}
