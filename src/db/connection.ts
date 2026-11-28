import { DatabaseSync } from 'node:sqlite';
import path from 'node:path';
import fs from 'node:fs';

let globalDbInstance: DatabaseSync | null = null;

/**
 * Initializes or returns existing SQLite connection configured in WAL mode.
 */
export function getDatabaseConnection(dbPath: string): DatabaseSync {
  if (globalDbInstance) return globalDbInstance;

  const dir = path.dirname(dbPath);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  }

  const db = new DatabaseSync(dbPath);

  // Apply critical performance and durability pragmas
  db.exec('PRAGMA journal_mode = WAL;');
  db.exec('PRAGMA busy_timeout = 5000;');
  db.exec('PRAGMA synchronous = NORMAL;');
  db.exec('PRAGMA foreign_keys = ON;');

  globalDbInstance = db;
  return db;
}

/**
 * Closes global database instance (used during test teardown).
 */
export function closeDatabaseConnection(): void {
  if (globalDbInstance) {
    try {
      globalDbInstance.close();
    } catch {
      // ignore
    }
    globalDbInstance = null;
  }
}
