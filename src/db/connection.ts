import { DatabaseSync } from 'node:sqlite';
import path from 'node:path';
import fs from 'node:fs';

const fileConnections = new Map<string, DatabaseSync>();
const memoryConnections = new Set<DatabaseSync>();

function isMemoryDbPath(dbPath: string): boolean {
  return dbPath === ':memory:' || dbPath.startsWith('file::memory:') || dbPath.includes('mode=memory');
}

function applyPragmas(db: DatabaseSync): void {
  // Set busy_timeout first so WAL mode negotiation waits instead of failing immediately with SQLITE_BUSY.
  db.exec('PRAGMA busy_timeout = 5000;');
  db.exec('PRAGMA journal_mode = WAL;');
  db.exec('PRAGMA synchronous = NORMAL;');
  db.exec('PRAGMA foreign_keys = ON;');
}

function pruneClosedConnections(): void {
  for (const [key, db] of fileConnections.entries()) {
    if (!db.isOpen) {
      fileConnections.delete(key);
    }
  }
  for (const db of memoryConnections.values()) {
    if (!db.isOpen) {
      memoryConnections.delete(db);
    }
  }
}

export function getTrackedConnectionCounts(): { file: number; memory: number } {
  pruneClosedConnections();
  return {
    file: fileConnections.size,
    memory: memoryConnections.size,
  };
}

/**
 * Initializes or returns an existing SQLite connection keyed by resolved file path.
 * In-memory databases always receive distinct isolated instances.
 */
export function getDatabaseConnection(dbPath: string): DatabaseSync {
  pruneClosedConnections();

  if (isMemoryDbPath(dbPath)) {
    const db = new DatabaseSync(dbPath);
    applyPragmas(db);
    memoryConnections.add(db);
    return db;
  }

  const resolvedPath = path.resolve(dbPath);
  const existing = fileConnections.get(resolvedPath);
  if (existing) {
    if (existing.isOpen) {
      return existing;
    }
    fileConnections.delete(resolvedPath);
  }

  const dir = path.dirname(resolvedPath);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  }

  const db = new DatabaseSync(resolvedPath);
  applyPragmas(db);
  fileConnections.set(resolvedPath, db);
  return db;
}

/**
 * Closes a specific database connection by path, or all tracked connections if omitted.
 */
export function closeDatabaseConnection(dbPath?: string): void {
  pruneClosedConnections();
  if (dbPath !== undefined) {
    if (isMemoryDbPath(dbPath)) {
      return;
    }
    const resolvedPath = path.resolve(dbPath);
    const existing = fileConnections.get(resolvedPath);
    if (existing) {
      try {
        if (existing.isOpen) {
          existing.close();
        }
      } catch {
        // ignore close error
      }
      fileConnections.delete(resolvedPath);
    }
    return;
  }

  for (const [key, db] of fileConnections.entries()) {
    try {
      if (db.isOpen) {
        db.close();
      }
    } catch {
      // ignore close error
    }
    fileConnections.delete(key);
  }

  for (const db of memoryConnections.values()) {
    try {
      if (db.isOpen) {
        db.close();
      }
    } catch {
      // ignore close error
    }
  }
  memoryConnections.clear();
}
