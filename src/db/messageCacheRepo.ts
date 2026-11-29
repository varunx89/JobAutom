import { DatabaseSync } from 'node:sqlite';

export interface CachedMessage {
  id: number;
  chat_id: number;
  message_id: number;
  sender_id: number;
  sender_username: string | null;
  message_text: string;
  raw_entities_json: string | null;
  forward_from_chat_id: number | null;
  captured_at: string;
  original_message_text: string | null;
  edited_at: string | null;
}

export interface CacheMessageOptions {
  isEdit?: boolean;
  forwardOriginJson?: string | null;
}

export function cacheMessage(
  db: DatabaseSync,
  chatId: number,
  messageId: number,
  senderId: number,
  senderUsername: string | null,
  messageText: string,
  rawEntitiesJson: string | null = null,
  forwardFromChatId: number | null = null,
  options: CacheMessageOptions = {}
): void {
  const isEditFlag = options.isEdit ? 1 : 0;
  const stmt = db.prepare(`
    INSERT INTO message_history_cache (
      chat_id, message_id, sender_id, sender_username, message_text, raw_entities_json, forward_from_chat_id
    ) VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(chat_id, message_id) DO UPDATE SET
      original_message_text = CASE
        WHEN excluded.message_text != message_history_cache.message_text OR ? = 1
        THEN COALESCE(message_history_cache.original_message_text, message_history_cache.message_text)
        ELSE message_history_cache.original_message_text
      END,
      message_text = excluded.message_text,
      raw_entities_json = COALESCE(excluded.raw_entities_json, message_history_cache.raw_entities_json),
      forward_from_chat_id = COALESCE(excluded.forward_from_chat_id, message_history_cache.forward_from_chat_id),
      edited_at = CASE
        WHEN excluded.message_text != message_history_cache.message_text OR ? = 1
        THEN CURRENT_TIMESTAMP
        ELSE message_history_cache.edited_at
      END
  `);
  stmt.run(
    chatId,
    messageId,
    senderId,
    senderUsername,
    messageText,
    rawEntitiesJson,
    forwardFromChatId,
    isEditFlag,
    isEditFlag
  );
}

export function getCachedMessage(
  db: DatabaseSync,
  chatId: number,
  messageId: number
): CachedMessage | null {
  const stmt = db.prepare(`
    SELECT
      id, chat_id, message_id, sender_id, sender_username, message_text,
      raw_entities_json, forward_from_chat_id, captured_at,
      original_message_text, edited_at
    FROM message_history_cache
    WHERE chat_id = ? AND message_id = ?
  `);
  const row = stmt.get(chatId, messageId);
  return (row as unknown as CachedMessage) || null;
}

export function pruneAgedMessages(db: DatabaseSync, olderThanDays: number = 7): number {
  if (!Number.isInteger(olderThanDays) || olderThanDays < 0) {
    throw new RangeError(`olderThanDays must be a non-negative integer, received: ${olderThanDays}`);
  }
  const stmt = db.prepare(`
    DELETE FROM message_history_cache
    WHERE captured_at < datetime('now', '-' || ? || ' days')
  `);
  const result = stmt.run(olderThanDays);
  return Number(result.changes);
}
