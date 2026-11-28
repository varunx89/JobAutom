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
}

export function cacheMessage(
  db: DatabaseSync,
  chatId: number,
  messageId: number,
  senderId: number,
  senderUsername: string | null,
  messageText: string,
  rawEntitiesJson: string | null = null,
  forwardFromChatId: number | null = null
): void {
  const stmt = db.prepare(`
    INSERT INTO message_history_cache (
      chat_id, message_id, sender_id, sender_username, message_text, raw_entities_json, forward_from_chat_id
    ) VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(chat_id, message_id) DO UPDATE SET
      message_text = excluded.message_text,
      raw_entities_json = excluded.raw_entities_json
  `);
  stmt.run(chatId, messageId, senderId, senderUsername, messageText, rawEntitiesJson, forwardFromChatId);
}

export function getCachedMessage(
  db: DatabaseSync,
  chatId: number,
  messageId: number
): CachedMessage | null {
  const stmt = db.prepare(`
    SELECT id, chat_id, message_id, sender_id, sender_username, message_text, raw_entities_json, forward_from_chat_id, captured_at
    FROM message_history_cache
    WHERE chat_id = ? AND message_id = ?
  `);
  const row = stmt.get(chatId, messageId);
  return (row as unknown as CachedMessage) || null;
}

export function pruneAgedMessages(db: DatabaseSync, olderThanDays: number = 7): number {
  const stmt = db.prepare(`
    DELETE FROM message_history_cache
    WHERE captured_at < datetime('now', '-' || ? || ' days')
  `);
  const result = stmt.run(olderThanDays);
  return Number(result.changes);
}
