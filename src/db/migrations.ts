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

function applyMigration2(db: DatabaseSync): void {
  // 1. Preserve any hypothetical orphan audit rows before adding FK constraint
  const orphanCountRow = db
    .prepare('SELECT COUNT(*) as cnt FROM audit_events WHERE job_uuid NOT IN (SELECT job_uuid FROM queue_jobs);')
    .get() as { cnt: number };

  if (orphanCountRow.cnt > 0) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS audit_events_orphans (
        event_id INTEGER PRIMARY KEY,
        job_uuid TEXT NOT NULL,
        from_state TEXT,
        to_state TEXT NOT NULL,
        triggered_by TEXT NOT NULL,
        operator_id INTEGER,
        event_data_json TEXT,
        occurred_at TIMESTAMP,
        quarantined_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      );

      INSERT INTO audit_events_orphans (
        event_id, job_uuid, from_state, to_state, triggered_by, operator_id, event_data_json, occurred_at
      )
      SELECT
        event_id, job_uuid, from_state, to_state, triggered_by, operator_id, event_data_json, occurred_at
      FROM audit_events
      WHERE job_uuid NOT IN (SELECT job_uuid FROM queue_jobs);
    `);
  }

  // 2. Non-destructive rebuild of queue_jobs with 12 canonical states, partial unique indexes, and §5.1 columns
  db.exec(`
    CREATE TABLE queue_jobs_v2 (
      queue_id INTEGER PRIMARY KEY AUTOINCREMENT,
      job_uuid TEXT NOT NULL UNIQUE,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      created_at_ms INTEGER NOT NULL DEFAULT 0,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      status_updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      started_at TIMESTAMP,

      -- Ingestion Origin & Provenance
      telegram_chat_id INTEGER NOT NULL,
      telegram_message_id INTEGER NOT NULL,
      telegram_user_id INTEGER NOT NULL,
      telegram_username TEXT,
      ticket_chat_id INTEGER,
      ticket_message_id INTEGER,
      raw_job_post_text TEXT NOT NULL DEFAULT '',
      reply_trigger_text TEXT,
      forward_origin_json TEXT,
      user_instructions_json TEXT NOT NULL DEFAULT '{}',
      staged_attachment_path TEXT,
      staged_attachment_type TEXT CHECK(staged_attachment_type IS NULL OR staged_attachment_type IN ('PDF', 'LATEX_ZIP')),

      -- Deduplication Fingerprint (partial unique index enforced below)
      dedup_hash TEXT NOT NULL,
      force_reapply INTEGER NOT NULL DEFAULT 0,

      -- Extracted Job Metadata
      company_name TEXT NOT NULL,
      role_title TEXT NOT NULL,
      location TEXT,
      application_url TEXT,
      channel_type TEXT NOT NULL,
      canonical_payload_json TEXT NOT NULL,

      -- Canonical 12-State Control
      status TEXT NOT NULL CHECK(status IN (
        'QUEUED',
        'PREPARING',
        'RUNNING',
        'PAUSED_WAITING_VERIFICATION',
        'AWAITING_INPUT',
        'SUBMITTING',
        'COMPLETING',
        'DONE',
        'REJECTED',
        'FAILED_RETRYABLE',
        'ABORTED',
        'SUBMISSION_UNCERTAIN'
      )),

      -- Concurrency, Worker Lease & Epoch Fencing
      leased_by_worker TEXT,
      lease_epoch INTEGER NOT NULL DEFAULT 0,
      worker_pid INTEGER,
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

      -- Human Gate, Escalation & Submission Safety
      solver_chat_id INTEGER,
      solver_message_id INTEGER,
      checkpoint_id TEXT,
      approval_nonce_hash TEXT,
      approval_expires_at TIMESTAMP,
      approved_by INTEGER,
      approved_at TIMESTAMP,
      resolved_by_admin_id INTEGER,
      resolved_by_admin_username TEXT,
      resolution_command TEXT,
      resolution_notes TEXT,
      resolved_at TIMESTAMP,
      submission_intent_at TIMESTAMP,
      submission_confirmed_at TIMESTAMP,
      submission_boundary_mode TEXT,
      reminder_2h_sent_at TIMESTAMP,
      reminder_6h_sent_at TIMESTAMP,
      reminder_12h_sent_at TIMESTAMP,
      error_reason TEXT
    );

    INSERT INTO queue_jobs_v2 (
      queue_id, job_uuid, created_at, created_at_ms, updated_at, status_updated_at,
      telegram_chat_id, telegram_message_id, telegram_user_id, telegram_username, reply_trigger_text,
      dedup_hash, company_name, role_title, location, application_url, channel_type, canonical_payload_json,
      status, leased_by_worker, lease_acquired_at, lease_expires_at, heartbeat_at,
      retry_count, max_retries, next_attempt_at,
      workspace_dir, archive_path, archive_sha256,
      solver_message_id, resolved_by_admin_id, resolved_by_admin_username,
      resolution_command, resolution_notes, resolved_at,
      submission_intent_at, submission_confirmed_at
    )
    SELECT
      queue_id,
      job_uuid,
      created_at,
      COALESCE(CAST((julianday(created_at) - 2440587.5) * 86400000 AS INTEGER), 0),
      updated_at,
      COALESCE(updated_at, created_at, CURRENT_TIMESTAMP),
      telegram_chat_id,
      telegram_message_id,
      telegram_user_id,
      telegram_username,
      reply_trigger_text,
      dedup_hash,
      company_name,
      role_title,
      location,
      application_url,
      channel_type,
      canonical_payload_json,
      status,
      leased_by_worker,
      lease_acquired_at,
      lease_expires_at,
      heartbeat_at,
      retry_count,
      max_retries,
      next_attempt_at,
      workspace_dir,
      archive_path,
      archive_sha256,
      solver_message_id,
      resolved_by_admin_id,
      resolved_by_admin_username,
      resolution_command,
      resolution_notes,
      resolved_at,
      submission_intent_at,
      submission_confirmed_at
    FROM queue_jobs;

    DROP TABLE queue_jobs;
    ALTER TABLE queue_jobs_v2 RENAME TO queue_jobs;

    CREATE UNIQUE INDEX IF NOT EXISTS idx_queue_active_dedup
      ON queue_jobs(dedup_hash)
      WHERE status NOT IN ('ABORTED', 'REJECTED') AND force_reapply = 0;

    CREATE UNIQUE INDEX IF NOT EXISTS idx_queue_single_active
      ON queue_jobs((1))
      WHERE status IN (
        'PREPARING',
        'RUNNING',
        'PAUSED_WAITING_VERIFICATION',
        'AWAITING_INPUT',
        'SUBMITTING',
        'COMPLETING',
        'SUBMISSION_UNCERTAIN'
      );

    CREATE INDEX IF NOT EXISTS idx_queue_status_created_ms
      ON queue_jobs (status, created_at_ms ASC, queue_id ASC);
    CREATE INDEX IF NOT EXISTS idx_queue_status_created
      ON queue_jobs (status, created_at ASC, queue_id ASC);
    CREATE INDEX IF NOT EXISTS idx_queue_lease
      ON queue_jobs (status, lease_expires_at);
    CREATE INDEX IF NOT EXISTS idx_queue_dedup
      ON queue_jobs (dedup_hash);
  `);

  // 3. Rebuild audit_events with RESTRICT foreign key to queue_jobs(job_uuid)
  db.exec(`
    CREATE TABLE audit_events_v2 (
      event_id INTEGER PRIMARY KEY AUTOINCREMENT,
      job_uuid TEXT NOT NULL,
      from_state TEXT,
      to_state TEXT NOT NULL,
      triggered_by TEXT NOT NULL,
      operator_id INTEGER,
      event_data_json TEXT,
      occurred_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (job_uuid) REFERENCES queue_jobs(job_uuid) ON DELETE RESTRICT
    );

    INSERT INTO audit_events_v2 (
      event_id, job_uuid, from_state, to_state, triggered_by, operator_id, event_data_json, occurred_at
    )
    SELECT
      event_id, job_uuid, from_state, to_state, triggered_by, operator_id, event_data_json, occurred_at
    FROM audit_events
    WHERE job_uuid IN (SELECT job_uuid FROM queue_jobs);

    DROP TABLE audit_events;
    ALTER TABLE audit_events_v2 RENAME TO audit_events;

    CREATE INDEX IF NOT EXISTS idx_audit_job ON audit_events (job_uuid, occurred_at);
  `);

  // 4. Non-destructively add edit-tracking columns to message_history_cache if missing
  const msgCols = db.prepare('PRAGMA table_info(message_history_cache);').all() as Array<{ name: string }>;
  const existingColNames = new Set(msgCols.map((c) => c.name));
  if (!existingColNames.has('original_message_text')) {
    db.exec('ALTER TABLE message_history_cache ADD COLUMN original_message_text TEXT;');
  }
  if (!existingColNames.has('edited_at')) {
    db.exec('ALTER TABLE message_history_cache ADD COLUMN edited_at TIMESTAMP;');
  }

  // 5. Create disambiguation_sessions table
  db.exec(`
    CREATE TABLE IF NOT EXISTS disambiguation_sessions (
      token TEXT PRIMARY KEY,
      chat_id INTEGER NOT NULL,
      user_id INTEGER NOT NULL,
      message_id INTEGER NOT NULL,
      parent_message_id INTEGER NOT NULL,
      raw_post_text TEXT NOT NULL,
      candidates_json TEXT NOT NULL,
      command_options_json TEXT NOT NULL DEFAULT '{}',
      status TEXT NOT NULL DEFAULT 'AWAITING_DISAMBIGUATION'
        CHECK(status IN ('AWAITING_DISAMBIGUATION', 'RESOLVED', 'EXPIRED', 'CANCELLED')),
      created_at_ms INTEGER NOT NULL,
      expires_at_ms INTEGER NOT NULL,
      resolved_job_uuid TEXT,
      prompt_message_id INTEGER,
      selected_index INTEGER,
      resolved_at TIMESTAMP
    );

    CREATE INDEX IF NOT EXISTS idx_disambiguation_status_expires
      ON disambiguation_sessions (status, expires_at_ms);
    CREATE INDEX IF NOT EXISTS idx_disambiguation_chat_user_status
      ON disambiguation_sessions (chat_id, user_id, status);
  `);

  // 6. Create submission_ledger table (no FK to queue_jobs so restored backups retain/rehydrate ledger entries)
  db.exec(`
    CREATE TABLE IF NOT EXISTS submission_ledger (
      ledger_id INTEGER PRIMARY KEY AUTOINCREMENT,
      job_uuid TEXT NOT NULL UNIQUE,
      dedup_hash TEXT NOT NULL,
      canonical_url TEXT,
      company_name TEXT NOT NULL,
      role_title TEXT NOT NULL,
      candidate_fingerprint TEXT NOT NULL DEFAULT '',
      submission_confirmed_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      confirmed_by INTEGER,
      archive_sha256 TEXT,
      created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
    );

    CREATE INDEX IF NOT EXISTS idx_submission_ledger_dedup
      ON submission_ledger (dedup_hash);
    CREATE INDEX IF NOT EXISTS idx_submission_ledger_url
      ON submission_ledger (canonical_url);
  `);
}

function applyMigration3(db: DatabaseSync): void {
  const cols = db.prepare('PRAGMA table_info(queue_jobs);').all() as Array<{ name: string }>;
  if (!cols.some((c) => c.name === 'short_code')) {
    db.exec(`
      ALTER TABLE queue_jobs ADD COLUMN short_code TEXT;
      CREATE INDEX IF NOT EXISTS idx_queue_short_code ON queue_jobs (short_code, queue_id DESC);
    `);
  }

  const rows = db
    .prepare('SELECT queue_id FROM queue_jobs ORDER BY queue_id ASC')
    .all() as Array<{ queue_id: number }>;
  const upd = db.prepare('UPDATE queue_jobs SET short_code = ? WHERE queue_id = ?');
  let seq = 0;
  for (const r of rows) {
    seq = (seq % 99) + 1;
    upd.run(String(seq).padStart(2, '0'), r.queue_id);
  }
  const nextSeq = (seq % 99) + 1;
  db.prepare(
    `INSERT INTO system_metadata (key, value, updated_at)
     VALUES ('job_short_code_seq', ?, CURRENT_TIMESTAMP)
     ON CONFLICT(key) DO NOTHING`
  ).run(String(nextSeq));
}

export function runMigrations(db: DatabaseSync): void {
  db.exec('PRAGMA foreign_keys = OFF;');
  try {
    db.exec('BEGIN IMMEDIATE;');
    try {
      db.exec(
        'CREATE TABLE IF NOT EXISTS schema_migrations (version INTEGER PRIMARY KEY, applied_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP);'
      );

      const stmt = db.prepare('SELECT MAX(version) as current_version FROM schema_migrations;');
      const row = stmt.get() as { current_version: number | null } | undefined;
      const currentVersion = row?.current_version ?? 0;

      if (currentVersion < 1) {
        db.exec(MIGRATION_1);
        db.prepare('INSERT INTO schema_migrations (version) VALUES (1);').run();
      }

      if (currentVersion < 2) {
        applyMigration2(db);
        db.prepare('INSERT INTO schema_migrations (version) VALUES (2);').run();
      }

      if (currentVersion < 3) {
        applyMigration3(db);
        db.prepare('INSERT INTO schema_migrations (version) VALUES (3);').run();
      }

      const preCommitFk = db.prepare('PRAGMA foreign_key_check;').all();
      if (preCommitFk.length > 0) {
        throw new Error(`Foreign key check failed before commit: ${JSON.stringify(preCommitFk)}`);
      }

      db.exec('COMMIT;');
    } catch (err) {
      try {
        db.exec('ROLLBACK;');
      } catch {
        // ignore rollback error if transaction already aborted
      }
      throw err;
    }
  } finally {
    db.exec('PRAGMA foreign_keys = ON;');
  }

  const postCommitFk = db.prepare('PRAGMA foreign_key_check;').all();
  if (postCommitFk.length > 0) {
    throw new Error(`Foreign key check failed after commit: ${JSON.stringify(postCommitFk)}`);
  }
}
