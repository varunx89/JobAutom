import { DatabaseSync } from 'node:sqlite';

/**
 * Migration 1: Initial Core Schema
 */
const MIGRATION_1 = `
CREATE TABLE IF NOT EXISTS schema_migrations (
    version INTEGER PRIMARY KEY,
    applied_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS queue_jobs (
    queue_id INTEGER PRIMARY KEY AUTOINCREMENT,
    job_uuid TEXT NOT NULL UNIQUE,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    
    -- Ingestion Origin & Provenance
    telegram_chat_id INTEGER NOT NULL,
    telegram_message_id INTEGER NOT NULL,
    telegram_user_id INTEGER NOT NULL,
    telegram_username TEXT,
    reply_trigger_text TEXT,
    
    -- Deduplication Fingerprint
    dedup_hash TEXT NOT NULL UNIQUE,
    
    -- Extracted Job Metadata
    company_name TEXT NOT NULL,
    role_title TEXT NOT NULL,
    location TEXT,
    application_url TEXT,
    channel_type TEXT NOT NULL, -- 'GOOGLE_FORM', 'DIRECT_EMAIL', 'ATS', 'PORTAL_OTHER'
    canonical_payload_json TEXT NOT NULL,
    
    -- Canonical State Control
    status TEXT NOT NULL CHECK(status IN (
        'QUEUED',
        'PREPARING',
        'RUNNING',
        'PAUSED_WAITING_VERIFICATION',
        'AWAITING_INPUT',
        'COMPLETING',
        'DONE',
        'REJECTED',
        'FAILED_RETRYABLE',
        'ABORTED',
        'SUBMISSION_UNCERTAIN'
    )),
    
    -- Concurrency & Worker Lease
    leased_by_worker TEXT,
    lease_acquired_at TIMESTAMP,
    lease_expires_at TIMESTAMP,
    heartbeat_at TIMESTAMP,
    retry_count INTEGER DEFAULT 0,
    max_retries INTEGER DEFAULT 2,
    next_attempt_at TIMESTAMP,
    
    -- Workspace & Artifact Paths
    workspace_dir TEXT,
    archive_path TEXT,
    archive_sha256 TEXT,
    
    -- Human Gate & Submission Audit
    solver_message_id INTEGER,
    resolved_by_admin_id INTEGER,
    resolved_by_admin_username TEXT,
    resolution_command TEXT,
    resolution_notes TEXT,
    resolved_at TIMESTAMP,
    submission_intent_at TIMESTAMP,
    submission_confirmed_at TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_queue_status_created ON queue_jobs (status, created_at ASC);
CREATE INDEX IF NOT EXISTS idx_queue_lease ON queue_jobs (status, lease_expires_at);
CREATE INDEX IF NOT EXISTS idx_queue_dedup ON queue_jobs (dedup_hash);

CREATE TABLE IF NOT EXISTS message_history_cache (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    chat_id INTEGER NOT NULL,
    message_id INTEGER NOT NULL,
    sender_id INTEGER NOT NULL,
    sender_username TEXT,
    message_text TEXT NOT NULL,
    raw_entities_json TEXT,
    forward_from_chat_id INTEGER,
    captured_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    UNIQUE(chat_id, message_id)
);

CREATE INDEX IF NOT EXISTS idx_msg_cache_lookup ON message_history_cache (chat_id, message_id);
CREATE INDEX IF NOT EXISTS idx_msg_cache_time ON message_history_cache (captured_at);

CREATE TABLE IF NOT EXISTS audit_events (
    event_id INTEGER PRIMARY KEY AUTOINCREMENT,
    job_uuid TEXT NOT NULL,
    from_state TEXT,
    to_state TEXT NOT NULL,
    triggered_by TEXT NOT NULL,
    operator_id INTEGER,
    event_data_json TEXT,
    occurred_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_audit_job ON audit_events (job_uuid, occurred_at);

CREATE TABLE IF NOT EXISTS system_metadata (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL,
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);
`;

export function runMigrations(db: DatabaseSync): void {
  // Check current version
  db.exec('CREATE TABLE IF NOT EXISTS schema_migrations (version INTEGER PRIMARY KEY, applied_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP);');
  
  const stmt = db.prepare('SELECT MAX(version) as current_version FROM schema_migrations;');
  const row = stmt.get() as { current_version: number | null } | undefined;
  const currentVersion = row?.current_version ?? 0;

  if (currentVersion < 1) {
    db.exec(MIGRATION_1);
    const insertStmt = db.prepare('INSERT INTO schema_migrations (version) VALUES (1);');
    insertStmt.run();
  }
}
