# JobAutom Comprehensive Implementation Plan

> **Architectural Status:** Production Implementation Plan  
> **Target Environment:** Deployment-Agnostic (Specific host binding deferred to `DEPLOYMENT_PROFILE.template.md`)  
> **Source Documents:** `architectureDocuments/00_...` through `10_...`, `ARCHITECTURE_AUDIT.md`, `README.md`

---

## 1. Architecture Document to Implementation Responsibility Mapping

| Source Document | Core Focus | Implementation Responsibilities & Components |
| :--- | :--- | :--- |
| **00. Blueprint** | Global Topology & Invariants | System coordinator, directory layout, strict FIFO ($Concurrency = 1$), end-to-end data pipeline. |
| **01. Telegram Ingestion** | Ingestion & Grammar | `telegram/parser.ts`, `telegram/attachmentVault.ts`, `telegram/ingestionService.ts`, MIME/traversal checks, dedup hashing. |
| **02. FIFO Queue** | SQLite WAL Queue & State Engine | `db/connection.ts`, `db/migrations.ts`, `db/queueRepo.ts`, `domain/states.ts`, `domain/transitions.ts`, atomic leases, crash recovery. |
| **03. Worker & CLI** | Worker Daemon & `agy-cli` | `worker/workerDaemon.ts`, `worker/workspaceManager.ts`, `worker/promptBuilder.ts`, `adapters/cli/agyAdapter.ts`, stream parsing, process trees. |
| **04. Skills Orchestration** | Local Skill Integrations | `adapters/skills/agenticleafAdapter.ts`, `adapters/skills/browserDaemonAdapter.ts`, `adapters/skills/googleFormsAdapter.ts`, `adapters/skills/channelRouter.ts`. |
| **05. Human in the Loop** | Solver Cockpit & Governance | `telegram/solverService.ts`, RBAC authorization, `/done`, `/rejected`, `/resolve`, `/inspect`, `/force_unlock`, one-time approval consumption. |
| **06. Schemas & Reconciliation**| Data Schemas & Candidate Facts | `config/schemas.ts`, `domain/candidate.ts`, source precedence hierarchy, factual integrity immutability, `JD.md`, `Item_content.md`, `Remarks.md`. |
| **07. Edge Cases & Resilience** | Exception Matrix (TC-01..TC-26)| Retry backoff, zombie leases, network drops, LaTeX repair loops, crash during submit (`SUBMISSION_UNCERTAIN`), storage full handling. |
| **08. Archiving & Logging** | Immutable Archives & Manifests | `archiver/zipPackager.ts`, `archiver/manifest.ts`, `archiver/scrubber.ts`, `archiver/catalogRebuild.ts`, SHA-256 verification, atomic `.tmp` rename. |
| **09. Security & Threat Model** | STRIDE & Boundaries | Path traversal prevention, XML delimiter encapsulation, secret redaction, no eval/shell injection, least-privilege scoping. |
| **10. UX & Runbooks** | Telegram UX & Operator CLI | `cli/status.ts`, `cli/queue.ts`, `cli/inspect.ts`, `cli/controls.ts`, in-place progress tickets, full-page verification cards. |

---

## 2. Component and Module Architecture

```
src/
├── config/
│   ├── env.ts                  # Environment variables & directory path resolvers
│   ├── schemas.ts              # JSON Schemas (Job, Candidate, Instructions, Manifest)
│   └── types.ts                # TypeScript configuration interfaces
├── db/
│   ├── connection.ts           # SQLite WAL connection with busy timeouts & pragmas
│   ├── migrations.ts           # Versioned DDL migrations (queue_jobs, history, audit)
│   ├── queueRepo.ts            # Atomic FIFO dequeue, leasing, transitions, heartbeats
│   ├── messageCacheRepo.ts     # 7-day rolling Telegram message snapshot buffer
│   └── auditRepo.ts            # Audit logging for state transitions & admin actions
├── domain/
│   ├── states.ts               # Canonical queue states & validation sets
│   ├── transitions.ts          # State transition validator with deterministic rules
│   ├── payload.ts              # Canonical Job Payload model & deduplication hashing
│   └── candidate.ts            # Factual candidate data model & immutable partitions
├── telegram/
│   ├── types.ts                # Telegram Bot API message types & callbacks
│   ├── client.ts               # Abstract HTTP-based Telegram Bot API client
│   ├── parser.ts               # Command grammar (/applyit), multi-job segmentation, regex
│   ├── attachmentVault.ts      # MIME validation, magic byte checks, zip bomb defense
│   ├── ingestionService.ts     # Ingestion pipeline, message pairing, deduplication
│   ├── solverService.ts        # Solver verification cards, admin RBAC, command handling
│   └── cards.ts                # Interactive UI templates for applicant & solver
├── worker/
│   ├── workerDaemon.ts         # Persistent single-worker execution loop & supervisor
│   ├── workspaceManager.ts     # Per-job filesystem staging, input copying, cleanup
│   ├── promptBuilder.ts        # Tailored system prompt synthesis with untrusted XML tags
│   └── eventStreamParser.ts    # Stdout regex event parser, checkpoints, progress tokens
├── adapters/
│   ├── cli/
│   │   ├── types.ts            # AgySessionAdapter contract & lifecycle interfaces
│   │   ├── agyAdapter.ts       # Subprocess-based antigravity-cli adapter
│   │   ├── fakeAgyAdapter.ts   # Deterministic mock adapter for unit/integration tests
│   │   └── processTree.ts      # Cross-platform process-tree termination
│   ├── skills/
│   │   ├── types.ts            # Skill interface contracts (AgenticLeaf, Browser, GForms)
│   │   ├── agenticleafAdapter.ts # LaTeX tailoring, MCP/REST client, compile, validation
│   │   ├── browserDaemonAdapter.ts # Shared browser CDP client, tab isolation, screenshots
│   │   ├── googleFormsAdapter.ts # Google Forms inspection, field mapping, injection defense
│   │   └── channelRouter.ts    # Capability-gated routing (Forms, Email, ATS, Manual)
│   ├── telemetry/
│   │   ├── types.ts            # ResourceTelemetryProvider contract
│   │   └── resourceTelemetry.ts# Memory, CPU, disk, optional thermal provider
│   └── sharing/
│       ├── types.ts            # ArchiveSharingProvider contract
│       └── archiveSharing.ts   # Local/link-based sharing adapter
├── archiver/
│   ├── manifest.ts             # Cryptographic manifest assembly & SHA-256 calculation
│   ├── zipPackager.ts          # Deflate ZIP compressor with atomic .tmp -> .zip rename
│   ├── scrubber.ts             # Secret and sensitive token redaction filter
│   └── catalogRebuild.ts       # Rebuild applied_index.json from authoritative SQLite
└── cli/
    ├── status.ts               # 'jobautom status' implementation
    ├── queue.ts                # 'jobautom queue' implementation
    ├── inspect.ts              # 'jobautom inspect' implementation
    ├── controls.ts             # 'jobautom pause/resume/force-unlock'
    └── index.ts                # Command-line entry point executable
```

---

## 3. Canonical Data Models and State Transitions

### 3.1 Canonical State Machine

The system enforces strictly 10 canonical lifecycle states (plus `SUBMISSION_UNCERTAIN` for crash recovery during irreversible actions):

```
       [QUEUED]
          |  (Worker acquires atomic lease)
          v
      [PREPARING]
          |  (Workspace staged & CLI spawned)
          v
       [RUNNING] <==============================================+
        /    \                                                  |
       /      \ (Ambiguity / Missing field)                     |
      /        v                                                |
     |   [AWAITING_INPUT] ---> (/resolve from Admin) ===========+
     |         |
     |         v (/rejected) -----------------------------------> [ABORTED]
     |
     v (Fullpage screenshot captured)
 [PAUSED_WAITING_VERIFICATION] <================================+
     |         |                                                |
     |         +---> (/resolve: adjustments requested) =========+
     |         |
     |         +---> (/rejected: administrative rejection) ------> [REJECTED]
     |         |
     |         v (/done: irreversible submission authorized)
     |    [Attempt Submit Action]
     |      /        \
     |     /          \ (Crash / Disconnect during submit)
     |    |            v
     |    |     [SUBMISSION_UNCERTAIN]
     |    |       /          \
     |    |      v (/done)    v (/rejected)
     |    |   [Confirmed]    [Failed]
     |    |      |            |
     |    +------+            +---------------------------------> [ABORTED]
     v    v
  [COMPLETING] (Packaging immutable ZIP & computing checksums)
     |
     +---> [DONE] (Terminal Success: Archive verified, Queue unlocked)
     |
     +---> [ABORTED] (Archival integrity or fatal disk failure)
```

### 3.2 Canonical State Definitions
1. `QUEUED`: Enqueued payload waiting in FIFO order. Queue unlocked for other items if active item finishes.
2. `PREPARING`: Leased by worker; workspace directory provisioning and file staging active. **Queue Locked**.
3. `RUNNING`: Execution session active; analyzing JD, tailoring resume, filling form. **Queue Locked**.
4. `PAUSED_WAITING_VERIFICATION`: Visual proof captured; waiting for human Solver approval. **Queue Locked**.
5. `AWAITING_INPUT`: Ambiguity encountered; waiting for human clarification via `/resolve`. **Queue Locked**.
6. `COMPLETING`: Submission confirmed; packaging immutable ZIP archive and verifying hashes. **Queue Locked**.
7. `DONE`: Terminal success; archive verified on disk; queue mutex released; advances to next item.
8. `REJECTED`: Terminal rejection; human operator rejected the application; queue mutex released.
9. `FAILED_RETRYABLE`: Bounded transient failure; waiting for exponential backoff before re-enqueueing.
10. `ABORTED`: Terminal failure; fatal error, timeout, unretryable exception, or user cancellation.
11. `SUBMISSION_UNCERTAIN`: Emergency state; crash occurred during submit action; requires manual audit.

---

## 4. Database Schema & Migration Plan

### 4.1 Schema Migration Engine
SQLite in WAL mode (`PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;`). Versioned via `schema_migrations`:

```sql
-- Migration 001_initial_schema.sql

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
    
    -- Deduplication Key
    dedup_hash TEXT NOT NULL UNIQUE,
    
    -- Extracted Job Metadata
    company_name TEXT NOT NULL,
    role_title TEXT NOT NULL,
    location TEXT,
    application_url TEXT,
    channel_type TEXT NOT NULL, -- 'GOOGLE_FORM', 'DIRECT_EMAIL', 'ATS', 'PORTAL_OTHER'
    canonical_payload_json TEXT NOT NULL,
    
    -- State Control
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
    
    -- Single-Worker Concurrency Lease
    leased_by_worker TEXT,
    lease_acquired_at TIMESTAMP,
    lease_expires_at TIMESTAMP,
    heartbeat_at TIMESTAMP,
    retry_count INTEGER DEFAULT 0,
    max_retries INTEGER DEFAULT 2,
    next_attempt_at TIMESTAMP,
    
    -- Workspace & Archive Artifacts
    workspace_dir TEXT,
    archive_path TEXT,
    archive_sha256 TEXT,
    
    -- Human Governance & Audit
    solver_message_id INTEGER,
    resolved_by_admin_id INTEGER,
    resolved_by_admin_username TEXT,
    resolution_command TEXT,
    resolution_notes TEXT,
    resolved_at TIMESTAMP,
    submission_intent_at TIMESTAMP,
    submission_confirmed_at TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_queue_fifo ON queue_jobs (status, created_at ASC);
CREATE INDEX IF NOT EXISTS idx_queue_lease ON queue_jobs (status, lease_expires_at);
CREATE INDEX IF NOT EXISTS idx_queue_dedup ON queue_jobs (dedup_hash);

-- 7-Day Rolling Ingestion Buffer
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

-- State Transition & Audit Event Store
CREATE TABLE IF NOT EXISTS audit_events (
    event_id INTEGER PRIMARY KEY AUTOINCREMENT,
    job_uuid TEXT NOT NULL,
    from_state TEXT,
    to_state TEXT NOT NULL,
    triggered_by TEXT NOT NULL, -- 'SYSTEM', 'WORKER', 'ADMIN', 'TIMEOUT'
    operator_id INTEGER,
    event_data_json TEXT,
    occurred_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY(job_uuid) REFERENCES queue_jobs(job_uuid)
);

CREATE INDEX IF NOT EXISTS idx_audit_job ON audit_events (job_uuid, occurred_at);
```

---

## 5. Telegram Command/Event Flows

### 5.1 Applicant Flow (Primary Group)
1. User replies to job post with `/applyit [options] [-- custom notes]`.
2. Ingestion service verifies sender against whitelist.
3. Message history cache resolves original post (or falls back to cache if deleted).
4. Attachment vault verifies attached PDF/ZIP (scans magic bytes, zip bombs, traversal).
5. Deduplication engine checks `SHA256(applicant + url + company + role)`. If active or done, rejects politely with ticket link.
6. Writes to `queue_jobs` with status `QUEUED`.
7. Sends initial status ticket `#JOB-XXXX` with queue position. Updates ticket in-place via `editMessageText` during progress.

### 5.2 Solver Flow (Private Admin Group)
1. Worker pauses at checkpoint, captures fullpage screenshot (`verification_fullpage.png`) and summary JSON.
2. Solver bot dispatches high-resolution image + structured verification card.
3. Only authorized administrators (`ADMIN_USER_IDS`) can issue commands:
   - `/done`: Authorizes irreversible submission. Worker submits, verifies receipt, captures `submission_receipt.png`, archives assets, marks `DONE`, unlocks queue.
   - `/rejected [reason]`: Rejects application. Worker cleans workspace, records audit, marks `REJECTED`, unlocks queue.
   - `/resolve <instructions>`: Adjusts fields. Worker applies corrections, captures new screenshot, re-enters verification checkpoint.
   - `/inspect`: Dumps debug info and session log tail.
   - `/force_unlock`: Emergency abort of stuck session, releasing queue lock.

---

## 6. Worker / CLI Lifecycle & Checkpoint Protocol

### 6.1 Worker Loop & Mutex Contract
* Single-worker loop evaluates:
  $$\text{ActiveJobCount} = \text{COUNT}(status \in \{\text{PREPARING, RUNNING, PAUSED\_WAITING\_VERIFICATION, AWAITING\_INPUT, COMPLETING, SUBMISSION\_UNCERTAIN}\})$$
* If `ActiveJobCount == 0`, atomic transaction selects oldest `QUEUED` item where `next_attempt_at IS NULL OR next_attempt_at <= CURRENT_TIMESTAMP`.
* Sets `status = 'PREPARING'`, sets `leased_by_worker = instance_id`, `lease_expires_at = NOW + 15m`.

### 6.2 Checkpoint & Progress Protocol
The agent communicates via structured tokens emitted to stdout:
* `[[JOB_PROGRESS: <message>]]`: Ingestion bot updates status card in-place.
* `[[JOB_CHECKPOINT_VERIFICATION_REQUIRED]]`: Transitions status to `PAUSED_WAITING_VERIFICATION`, pauses child execution, dispatches verification card to Solver.
* `[[JOB_COMPLETED_SUCCESSFULLY]]`: Submission confirmed. Transitions status to `COMPLETING`.
* `[[FATAL_ERROR: <reason>]]`: Aborts execution.

---

## 7. Skill Adapter Contracts

### 7.1 `agenticleaf` Adapter
* **Interface**: `AgenticLeafAdapter`
* **Methods**: `tailorResume(sourcePath, jdText, constraints)`, `compileProject(entryFile)`, `validatePdf(pdfPath)`.
* **Behavior**: Connects to configured `AGENTICLEAF_ENDPOINT`. If compilation fails, attempts up to 2 syntax repair passes. If repair fails, falls back to unedited master baseline PDF without halting the queue.

### 7.2 `browser-daemon` Adapter
* **Interface**: `BrowserDaemonAdapter`
* **Methods**: `attachTarget(url)`, `captureFullPageScreenshot(targetId, outputPath)`, `closeTarget(targetId)`.
* **Behavior**: Attaches to configured `BROWSER_CDP_ENDPOINT`. Strictly tab-isolated (`Target.createTarget`). **Never spawns standalone browser instances**.

### 7.3 `google-forms` Adapter
* **Interface**: `GoogleFormsAdapter`
* **Methods**: `inspectForm(targetId)`, `mapFields(fields, candidateProfile)`, `fillForm(targetId, values)`, `submitForm(targetId)`.
* **Behavior**: Defends against prompt injection via XML wrapping. Maps factual candidate fields. Captures fullpage proof before submit. Requires explicit Solver approval token to execute `submitForm()`.

---

## 8. Security Boundaries & Authorization Points

1. **Input Boundary**: Untrusted Telegram text and external web forms wrapped in `<untrusted_job_description>` / `<untrusted_form_question>`.
2. **Execution Boundary**: Ephemeral per-job workspace `${JOBAUTOM_WORKSPACE_ROOT}/<job_uuid>/`. Child processes contained in isolated process tree.
3. **Factual Integrity Boundary**: Candidate facts (`candidate_profile.json -> factual_*`) are strictly immutable. LLM prompts cannot alter graduation dates, degrees, or verified tenure.
4. **Governance Boundary**: All irreversible external actions require verified cryptographic/database one-time approval from whitelisted Telegram admin.
5. **Secret Protection**: Logs and archives pass through secret scrubbers before persistence or transmission.

---

## 9. Artifact & Archive Contract

### 9.1 ZIP Archive Layout
```text
${JOBAUTOM_ARCHIVE_DIR}/YYYY-MM-DD_<SanitizedCompany>_<SanitizedRole>_<ShortUUID>.zip
├── manifest.json
├── JD.md
├── resume.pdf
├── resume_source/
│   └── resume.tex
├── screenshots/
│   ├── 01_pre_submission_fullpage.png
│   └── 02_post_submission_receipt.png
├── data/
│   ├── job_metadata.json
│   ├── pre_submission_summary.json
│   └── user_instructions.md
└── logs/
    ├── session_output.log
    └── event_trace.jsonl
```

### 9.2 Archival Invariants
* All file contents hashed with SHA-256 and recorded in `manifest.json`.
* Deflated into `.tmp` file and renamed atomically (`renameSync`).
* SQLite `archive_sha256` recorded before queue is released.
* `applied_index.json` updated; rebuildable via `jobautom catalog rebuild`.

---

## 10. Test Plan & Acceptance Matrix

| Test Suite | Coverage Area | Scenarios / Invariants Tested |
| :--- | :--- | :--- |
| **Unit Tests** | Command Grammar & Regex | Single job, multi-job numbered lists, `/applyit` flags, custom instructions. |
| | Schema Validation | Valid/invalid job postings, email-only jobs, candidate profile immutability. |
| | State Transitions | Valid transitions allowed; invalid transitions strictly rejected. |
| | Attachment Vault | PDF magic bytes, LaTeX zip extraction, path traversal rejection, zip bomb limit. |
| | Prompt Injection Sanitizer | Delimiter attacks, shell escape attempts, XML container isolation. |
| | Secret & PII Scrubber | Redaction of tokens, cookies, private keys in logs and manifests. |
| | Archive Integrity | ZIP generation, manifest SHA-256 verification, atomic rename, catalog rebuild. |
| **Integration Tests** | SQLite FIFO Transactions | Strict FIFO ordering, single-worker lease, Concurrency=1 invariant under concurrent pops. |
| | Crash Recovery & Leases | Stale lease expiry, restart recovery, exponential backoff on retryable failures. |
| | Uncertain Submission | Crash during submit transitions to `SUBMISSION_UNCERTAIN`; manual unblock verified. |
| | Solver Governance & RBAC | Admin whitelist enforcement, `/done` one-time consumption, `/rejected` aborts session. |
| | CLI Adapter & Watchdogs | Process tree lifecycle, fake CLI stdout stream parsing, session timeout watchdog. |
| | Skill Adapters | Shared browser CDP tab isolation, AgenticLeaf LaTeX fallback on compilation error. |
| | Operator CLI | `jobautom status`, `jobautom queue`, `jobautom inspect`, `jobautom force-unlock`. |
| **End-to-End Test** | Synthetic Pipeline | Complete dry-run application lifecycle from enqueued to verified archive with final submit disabled. |

---

## 11. Explicitly Deferred Deployment Decisions

The following items are intentionally marked `TBD` in `DEPLOYMENT_PROFILE.template.md` and are resolved exclusively during host deployment binding:
1. Target hardware model, CPU architecture (`x86_64` vs `arm64`), and operating system distribution.
2. Concrete deployment filesystem paths (`JOBAUTOM_ROOT`, data dirs, archive dirs).
3. Process supervisor choice (`systemd`, `pm2`, `docker-compose`, etc.).
4. Concrete binary path for `antigravity-cli` and extra execution flags.
5. Network service URLs and ports for `BROWSER_CDP_ENDPOINT` and `AGENTICLEAF_ENDPOINT`.
6. Hardware thermal/battery sensor availability (handled gracefully as `unsupported` when absent).
7. Telegram Bot API secret tokens and administrator user IDs.
8. Optional archive sharing provider (e.g. QuickShare or SCP).

---

## 12. Remediation Completion Status (M1–M4)

- **M1 (State Machine, DB, Queue, Crash Recovery)**: Complete — 12-state canonical state machine, SQLite WAL `BEGIN IMMEDIATE` atomic dequeue, CAS + `lease_epoch` fencing, non-destructive v1→v2 migrations, `disambiguationRepo`, `submissionLedgerRepo`, and `reclaimStaleLeases()` crash recovery.
- **M2 (Config, Profile, Telegram, Parser, Attachments, Auth, Cards)**: Complete — Fail-closed config/profile loading, dual-bot long polling with durable offsets and 429/502 backoff, multi-job segmentation, ZIP/PDF security vault, fail-closed RBAC, and HTML-escaped/PII-masked cards.
- **M3 (Worker Lifecycle, HITL Submission Safety, Skill Adapters)**: Complete — `WorkerDaemon` with 2-phase HITL submission (`PAUSED_WAITING_VERIFICATION → SUBMITTING → COMPLETING → DONE`), `SUBMISSION_UNCERTAIN` recovery, separated active-agent vs human-wait timeouts (2h/6h/12h reminders, 24h auto-abort), session nonce stream anchoring, `outputScanner`, read-only `input/` workspace, and allowlisted subprocess env.
- **M4 (Archiver, CLI, Bootstrap, Telemetry, Docs)**: Complete — `ZipPackager` (`0600` mode, `CONF-08` root prefix, `TC-25` corrupt-`.tmp` rebuild, atomic `applied_index.json` update), `manifest.ts` truthful provenance, `scrubber.ts` secret + PII redaction, `ResourceTelemetryProvider` disk + RSS + thermal watchdogs, `jobautom` CLI (`status`, `queue`, `inspect --tail`, `pause`, `resume`, `force-unlock`, `catalog rebuild`, `archive export`), and full `src/index.ts` orchestrator bootstrap.

