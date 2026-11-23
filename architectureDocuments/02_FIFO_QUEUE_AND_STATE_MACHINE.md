# 02. Sequential FIFO Queue & State Machine Specification

## 1. Core Semantics & Invariants

The JobAutom queue architecture guarantees **Strict Sequential First-In, First-Out (FIFO)** processing for paired application payloads $(JobPost + UserInstructions)$. Applications are executed **strictly one at a time** ($Concurrency = 1$).

### Non-Negotiable System Invariants:
1. **Monolithic Head-of-Line Execution**: Only the single job currently at the head of the active queue may hold execution resources or mutate external application state.
2. **Absolute Block-on-Wait**: If the active job enters a human verification gate (`PAUSED_WAITING_VERIFICATION`), requires missing information (`AWAITING_INPUT`), or is executing an irreversible submission (`SUBMITTING`), **the queue remains locked**. Job $N+1$ is never dequeued until Job $N$ reaches a definitive terminal state (`COMPLETED`, `REJECTED`, or `ABORTED`).
3. **Crash Consistency & Durable Recovery**: All state transitions occur within atomic ACID database transactions. If the host machine reboots or crashes, the queue supervisor reconstructs the exact state of Job $N$ and resumes it without data loss or duplicate submission.

---

## 2. Storage & Transaction Engine Architecture

The queue is backed by an embedded SQLite database configured in Write-Ahead Logging (`WAL`) mode with full ACID semantics:

```sql
-- Database Initialization & Performance Pragmas
PRAGMA journal_mode = WAL;
PRAGMA busy_timeout = 5000;
PRAGMA synchronous = NORMAL;
PRAGMA foreign_keys = ON;
```

```
+---------------------------------------------------------------------------------------------------+
|                                 FIFO QUEUE ENGINE & ATOMIC LEASES                                 |
+---------------------------------------------------------------------------------------------------+

 [Ingestion Bot]
        |
        | INSERT INTO queue_jobs (status = 'QUEUED')
        v
 +----------------------------------------------------------------------------------+
 | SQLite Database (queue.db - WAL Mode)                                            |
 |                                                                                  |
 |   +----------+-------------+-----------------------------+-------------------+   |
 |   | queue_id | job_uuid    | status                      | lease_expires_at  |   |
 |   +----------+-------------+-----------------------------+-------------------+   |
 |   | 1041     | a1b2-c3d4   | COMPLETED (Terminal)        | NULL              |   |
 |   | 1042     | e5f6-7890   | RUNNING (Leased)            | 2026-11-21 03:45  |   |
 |   | 1043     | 1234-abcd   | QUEUED (Waiting in FIFO)    | NULL              |   |
 |   | 1044     | 5678-ef01   | QUEUED (Waiting in FIFO)    | NULL              |   |
 |   +----------+-------------+-----------------------------+-------------------+   |
 +----------------------------------------------------------------------------------+
        ^
        | SELECT ... FOR UPDATE (Atomic Single-Worker Lease)
        v
 [Execution Worker Daemon]
        |
        |---> Holds Exclusive Job Lock (Heartbeat every 30s)
        |---> Blocks Dequeue of Job #1043 until Job #1042 is resolved
```

### 2.1 Database Schema Definition
```sql
CREATE TABLE IF NOT EXISTS queue_jobs (
    queue_id INTEGER PRIMARY KEY AUTOINCREMENT,
    job_uuid TEXT NOT NULL UNIQUE,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    
    -- Ingestion Origin
    telegram_chat_id INTEGER NOT NULL,
    telegram_message_id INTEGER NOT NULL,
    telegram_user_id INTEGER NOT NULL,
    reply_trigger_text TEXT,
    
    -- Deduplication Fingerprint
    dedup_hash TEXT NOT NULL UNIQUE,
    
    -- Extracted Job Metadata
    company_name TEXT NOT NULL,
    role_title TEXT NOT NULL,
    location TEXT,
    application_url TEXT,
    channel_type TEXT NOT NULL, -- 'GOOGLE_FORM', 'EMAIL', 'ATS', 'PORTAL'
    
    -- Canonical State Control
    status TEXT NOT NULL CHECK(status IN (
        'QUEUED',
        'PREPARING',
        'RUNNING',
        'PAUSED_WAITING_VERIFICATION',
        'AWAITING_INPUT',
        'SUBMITTING',
        'SUBMISSION_UNCERTAIN',
        'ARCHIVING',
        'COMPLETED',
        'REJECTED',
        'FAILED_RETRYABLE',
        'ABORTED'
    )),
    
    -- Concurrency & Worker Lease
    leased_by_worker TEXT,
    lease_acquired_at TIMESTAMP,
    lease_expires_at TIMESTAMP,
    heartbeat_at TIMESTAMP,
    retry_count INTEGER DEFAULT 0,
    max_retries INTEGER DEFAULT 2,
    
    -- Workspace & Artifact Paths
    workspace_dir TEXT,
    archive_path TEXT,
    archive_sha256 TEXT,
    
    -- Human Gate & Submission Audit
    solver_message_id INTEGER,
    resolved_by_admin_id INTEGER,
    resolution_command TEXT,
    resolution_notes TEXT,
    resolved_at TIMESTAMP,
    submission_intent_at TIMESTAMP,
    submission_confirmed_at TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_queue_status_created ON queue_jobs (status, created_at ASC);
CREATE INDEX IF NOT EXISTS idx_queue_lease ON queue_jobs (status, lease_expires_at);
```

---

## 3. Comprehensive State Machine Architecture

The lifecycle of each application transitions through deterministic states managed by strict validation rules:

```mermaid
stateDiagram-v2
    [*] --> QUEUED: User invokes /applyit

    QUEUED --> PREPARING: Worker acquires atomic lease
    PREPARING --> RUNNING: Workspace initialized & CLI spawned
    PREPARING --> FAILED_RETRYABLE: Environment / Prep error (retry < max)

    state RUNNING {
        [*] --> AnalyzingJD
        AnalyzingJD --> TailoringResume
        TailoringResume --> NavigatingForm
        NavigatingForm --> FillingFields
        FillingFields --> CapturingEvidence
        CapturingEvidence --> [*]
    }

    RUNNING --> PAUSED_WAITING_VERIFICATION: Full-page screenshot captured
    RUNNING --> AWAITING_INPUT: Missing field / Ambiguity detected
    RUNNING --> FAILED_RETRYABLE: CLI crash / Transient network failure (retry < max)
    RUNNING --> ABORTED: Fatal error / Rate limit / Unretryable failure

    AWAITING_INPUT --> RUNNING: Admin supplies input via /resolve
    AWAITING_INPUT --> ABORTED: Admin cancels via /rejected

    PAUSED_WAITING_VERIFICATION --> SUBMITTING: Admin authorizes via /done
    PAUSED_WAITING_VERIFICATION --> RUNNING: Admin requests adjustments (/resolve)
    PAUSED_WAITING_VERIFICATION --> REJECTED: Admin rejects via /rejected

    SUBMITTING --> ARCHIVING: Submission confirmed via receipt screenshot
    SUBMITTING --> SUBMISSION_UNCERTAIN: Crash or network drop during submit

    SUBMISSION_UNCERTAIN --> ARCHIVING: Admin verifies manual submission (/done)
    SUBMISSION_UNCERTAIN --> ABORTED: Admin confirms submission failed (/rejected)

    ARCHIVING --> COMPLETED: Archive ZIP verified in appliedData/
    ARCHIVING --> ABORTED: Archival integrity failure

    FAILED_RETRYABLE --> QUEUED: Exponential backoff elapsed
    FAILED_RETRYABLE --> ABORTED: Max retries exceeded (retry_count >= 2)

    COMPLETED --> [*]: Queue lock released; Next job dequeued
    REJECTED --> [*]: Queue lock released; Next job dequeued
    ABORTED --> [*]: Queue lock released; Next job dequeued
```

---

## 4. State Definitions & Transition Matrix

| Current State | Permitted Next States | Trigger Event | Queue Invariant Status |
| :--- | :--- | :--- | :--- |
| `QUEUED` | `PREPARING`, `ABORTED` | Worker pulls next item via FIFO order, or user issues `/cancel`. | Waiting in FIFO queue. |
| `PREPARING` | `RUNNING`, `FAILED_RETRYABLE` | Workspace created, assets copied, CLI launch command validated. | **Queue Locked**. Active item leased. |
| `RUNNING` | `PAUSED_WAITING_VERIFICATION`, `AWAITING_INPUT`, `FAILED_RETRYABLE`, `ABORTED` | CLI agent executing; tailoring resume; filling form. | **Queue Locked**. Active item executing. |
| `PAUSED_WAITING_VERIFICATION` | `SUBMITTING`, `RUNNING`, `REJECTED` | Screenshot sent to Solver Group; awaiting `/done`, `/resolve`, or `/rejected`. | **Queue Locked**. No dequeue permitted. |
| `AWAITING_INPUT` | `RUNNING`, `ABORTED` | Agent encountered ambiguity (e.g., salary expectations); awaiting admin answer. | **Queue Locked**. No dequeue permitted. |
| `SUBMITTING` | `ARCHIVING`, `SUBMISSION_UNCERTAIN` | Admin issued `/done`. Submitting form and capturing receipt. | **Queue Locked**. Executing submission. |
| `SUBMISSION_UNCERTAIN` | `ARCHIVING`, `ABORTED` | Crash/timeout during submit action. Awaiting manual admin reconciliation. | **Queue Locked**. Emergency review. |
| `ARCHIVING` | `COMPLETED`, `ABORTED` | Submission confirmed. Packaging immutable ZIP archive with checksums. | **Queue Locked**. Finalizing artifacts. |
| `COMPLETED` | *Terminal State* | ZIP validated with SHA-256 in archive storage. Telegram notification emitted. | **Queue Unlocked**. Worker dequeues next item. |
| `REJECTED` | *Terminal State* | Admin rejected application via `/rejected`. Ephemeral workspace cleaned. | **Queue Unlocked**. Worker dequeues next item. |
| `ABORTED` | *Terminal State* | Fatal error, CAPTCHA block, or max retries exhausted. Error logged. | **Queue Unlocked**. Worker dequeues next item. |

---

## 5. Dequeue Semantics & Atomic Leases

To eliminate race conditions, the worker acquires an **exclusive atomic lease** on the next job using a transactional query:

```sql
-- Atomic Dequeue Query (Enforces Concurrency = 1)
BEGIN IMMEDIATE TRANSACTION;

-- 1. Verify no job is currently executing, submitting, or awaiting human resolution
SELECT COUNT(*) FROM queue_jobs 
WHERE status IN ('PREPARING', 'RUNNING', 'PAUSED_WAITING_VERIFICATION', 'AWAITING_INPUT', 'SUBMITTING', 'SUBMISSION_UNCERTAIN', 'ARCHIVING');

-- If count > 0: ROLLBACK; DO NOT DEQUEUE.

-- 2. If count == 0: Lease the oldest queued job
UPDATE queue_jobs
SET status = 'PREPARING',
    leased_by_worker = :worker_instance_id,
    lease_acquired_at = CURRENT_TIMESTAMP,
    lease_expires_at = datetime(CURRENT_TIMESTAMP, '+15 minutes'),
    heartbeat_at = CURRENT_TIMESTAMP,
    updated_at = CURRENT_TIMESTAMP
WHERE queue_id = (
    SELECT queue_id FROM queue_jobs
    WHERE status = 'QUEUED'
    ORDER BY created_at ASC
    LIMIT 1
)
RETURNING *;

COMMIT;
```

### 5.1 Heartbeat & Zombie Detection
* **Heartbeat Cadence**: Every 30 seconds, the active worker updates `heartbeat_at = CURRENT_TIMESTAMP` and extends `lease_expires_at = datetime('now', '+15 minutes')`.
* **Zombie Recovery**: If the worker process crashes or the host reboots, `lease_expires_at` will expire. Upon restart, the Queue Supervisor executes recovery:
  * If status was `RUNNING` and `retry_count < max_retries`: Set status to `FAILED_RETRYABLE`, increment `retry_count`, reset lease, and re-enqueue.
  * If status was `PAUSED_WAITING_VERIFICATION` or `AWAITING_INPUT`: **Preserve state!** Do not re-execute or discard. Re-send verification prompt to the Solver Group with notice: *"⚠️ System restarted while waiting for approval on #JOB-1042. Current state restored."*
  * If status was `SUBMITTING`: **Do not blindly resubmit!** Transition to `SUBMISSION_UNCERTAIN` and alert the Solver Group for human verification of external submission status.

---

## 6. Back-Pressure, Cancellation & Stale Handling

### 6.1 Back-Pressure & Queue Saturation Limits
* **Maximum Pending Jobs**: Configurable threshold (default: 50 items). If a user issues `/applyit` when the queue is saturated, the Ingestion Bot rejects the request with an explicit backpressure message.
* **Estimated Wait Time (EWT)**: Calculated dynamically based on rolling average completion time ($\mu \approx 8.5\text{ minutes/job}$):
  $$\text{EWT} = (\text{QueuePosition} - 1) \times \mu$$

### 6.2 Cancellation Protocol (`/cancel`)
* A user can cancel an application that is still in `QUEUED` status by replying `/cancel` or sending `/cancel <queue_id>`.
* If the job is already `RUNNING`, `/cancel` can only be issued by an authorized admin in the Solver Group. The supervisor immediately terminates the agent process tree and prunes the workspace.

### 6.3 Stale Job Handling (Aging Out)
* If an application remains in `PAUSED_WAITING_VERIFICATION` or `AWAITING_INPUT` without any human response for **24 hours**:
  * The Solver Bot emits an escalation reminder at 12 hours.
  * At 24 hours, the system auto-aborts the job (`status = 'ABORTED'`, `resolution_notes = 'Timed out: No human approval received within 24 hours'`).
  * The queue is unblocked, and processing proceeds to the next queued job.
