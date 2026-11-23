# 00. System Overview & Global Architecture Blueprint

## 1. Executive Summary

The **JobAutom** platform is an enterprise-grade, privacy-first, human-in-the-loop automated job application system designed to run on resource-disciplined infrastructure with fully configurable deployment bindings.

The platform monitors a dedicated Telegram channel or group for structured and semi-structured job postings (referral alerts, direct emails, Google Forms, and Applicant Tracking System [ATS] links like Greenhouse, Ashby, Workday, and TurboHire). When an authorized user triggers an application by replying to a posting with `/applyit` (along with optional custom instructions and tailored resume files), JobAutom:
1. Validates, deduplicates, and pairs the job metadata with candidate instructions into an atomic job payload.
2. Enqueues the payload into a strictly ordered, durable **First-In, First-Out (FIFO)** transactional queue.
3. Spawns an isolated **`antigravity-cli` (`agy-cli`)** agent session within a dedicated filesystem workspace.
4. Orchestrates three local agentic skills (`agenticleaf`, `browser-daemon`, and `google-forms`) to tailor the candidate's resume, inspect the target application surface, automate form filling, and capture proof-of-state artifacts.
5. Emits real-time progress and routes pre-submission verification checkpoints (including full-page screenshots) to an authorized **Solver Telegram Group**.
6. Enforces a strict blocking invariant: **no subsequent job is dequeued until an authorized human operator grants explicit administrative authorization (`/done`, `/rejected`, or `/resolve`)**.
7. Packages all application artifacts (`JD.md`, `resume.pdf`, session logs, screenshots, and cryptographic audit manifests) into a structured ZIP archive in the configured archive directory (`${JOBAUTOM_ARCHIVE_DIR}/`).

```
+---------------------------------------------------------------------------------------------------+
|                                      GLOBAL DATA & CONTROL FLOW                                   |
+---------------------------------------------------------------------------------------------------+

 [Telegram Channel] --------> [Telegram Ingestion Gateway]
 (Job Postings + JDs)                     |
                                          | Validate & Extract
 [User Reply: /applyit] -----> [Payload Assembler]
 (Custom Notes + Attachments)             |
                                          v
                               [Strict FIFO Queue] <=== SQLite (WAL Mode, Concurrency = 1)
                                          |
                              Dequeue One at a Time
                                          v
                              [Execution Worker Daemon]
                                          |
                        +-----------------+-----------------+
                        | Spawns Dedicated Session          |
                        v                                   v
             [Workspace Isolation]               [antigravity-cli Session]
       (${JOBAUTOM_WORKSPACE_ROOT}/<id>)                    |
                                          +-----------------+-----------------+
                                          | Orchestrates Local Agentic Skills |
                                          v                 v                 v
                                    [agenticleaf]   [browser-daemon]   [google-forms]
                                    (LaTeX/Resume)  (Configured CDP)  (Verification)
                                          |                 |                 |
                                          +-----------------+-----------------+
                                                            |
                                               Proof of State & Checkpoints
                                                            v
                                                  [Solver Gateway Bot]
                                                            |
                                             Routes Screenshots & Status
                                                            v
                                                 [Solver Telegram Group]
                                                 (Human Admin Gate)
                                                            |
                                               Admin Decision: /done, /rejected
                                                            v
                                           [Transactional Queue Release]
                                                            |
                                                [Archival Subsystem]
                                                            v
                                      [${JOBAUTOM_ARCHIVE_DIR}/<id>.zip]
```

---

## 2. Deployment Model & Environment Requirements

JobAutom is designed to be deployment-environment agnostic. Hardware, operating system, and hosting architecture are **TBD** and specified at deployment time via [`DEPLOYMENT_PROFILE.template.md`](../DEPLOYMENT_PROFILE.template.md).

The logical application requirements are defined below:

| System Dimension | Logical Architecture Requirements | Deployment Specification |
| :--- | :--- | :--- |
| **Compute Architecture** | Standard multi-core CPU (`x86_64` or `arm64`). Strict sequential execution ($Concurrency = 1$). | Specified in Deployment Profile (`TBD`). |
| **Memory Discipline** | Bounded memory footprint. Worker monitors process tree RSS memory against configurable budget. | Configurable via `MAX_WORKER_RSS_MB` (`TBD`). |
| **Storage & Mounts** | Standard POSIX filesystem with atomic rename and directory creation capabilities. | Configured via `JOBAUTOM_ROOT` and storage env vars (`TBD`). |
| **Process Supervision** | Long-running supervisor managing lifecycle, automatic restart on failure, and health checks. | Supervisor adapter (`systemd`, `pm2`, `docker`, etc.) (`TBD`). |
| **Telemetry Guardrails**| Pluggable `ResourceTelemetryProvider`. Gracefully handles environments without thermal/battery sensors. | Configured via `RESOURCE_TELEMETRY_PROVIDER` (`TBD`). |
| **Network Ingress/Egress**| Egress for Telegram Bot API, LLM model providers, and target employer websites. | Firewall & network policy (`TBD`). |

---

## 3. High-Level Component Decomposition

The system is decomposed into five autonomous, loosely coupled subsystems operating across distinct failure boundaries:

```mermaid
graph TD
    subgraph "External Channels"
        TG_GROUP["Primary Telegram Group<br/>(Jobs & Ingestion)"]
        SOLVER_GROUP["Solver Telegram Group<br/>(Human-in-the-Loop Admin)"]
    end

    subgraph "Subsystem 1: Ingestion & Gateway"
        TGBOT["Ingestion Bot Service<br/>(grammY / Telegraf)"]
        DISPATCH["Message Disambiguator &<br/>Payload Normalizer"]
        VAULT["Attachment Staging Vault"]
    end

    subgraph "Subsystem 2: Storage & Transaction Engine"
        QUEUE["FIFO Queue Engine<br/>(SQLite 3 WAL)"]
        STATE_STORE["State & Audit Store"]
    end

    subgraph "Subsystem 3: Execution & Agent Lifecycle"
        WORKER["Execution Worker Daemon"]
        SUPERVISOR["Session Supervisor &<br/>Process Watchdog"]
        CLI["antigravity-cli (agy-cli)<br/>Session Subprocess"]
        WORKSPACE["Ephemeral Workspace<br/>(${JOBAUTOM_WORKSPACE_ROOT}/job_id)"]
    end

    subgraph "Subsystem 4: Local Agentic Skills"
        SKILL_LEAF["agenticleaf<br/>(MCP / ${AGENTICLEAF_ENDPOINT})"]
        SKILL_BROWSER["browser-daemon<br/>(CDP / ${BROWSER_CDP_ENDPOINT})"]
        SKILL_GFORMS["google-forms<br/>(Tab Isolator & Verifier)"]
    end

    subgraph "Subsystem 5: Human Gate & Archival"
        SOLVER_BOT["Solver Bot Service"]
        ARCHIVER["Archival Engine"]
        ZIP_STORAGE["Final Storage<br/>(${JOBAUTOM_ARCHIVE_DIR}/*.zip)"]
    end

    TG_GROUP -->|User triggers /applyit| TGBOT
    TGBOT --> DISPATCH
    DISPATCH --> VAULT
    DISPATCH -->|Atomic Enqueue| QUEUE
    QUEUE -->|Strict FIFO Pop| WORKER
    WORKER --> SUPERVISOR
    SUPERVISOR -->|Initialize Workspace| WORKSPACE
    SUPERVISOR -->|Spawn Headless CLI| CLI
    CLI --> SKILL_LEAF
    CLI --> SKILL_BROWSER
    CLI --> SKILL_GFORMS
    CLI -->|Stdout/Events stream| SUPERVISOR
    SUPERVISOR -->|Checkpoints & Screenshots| SOLVER_BOT
    SOLVER_BOT -->|Forward Verification| SOLVER_GROUP
    SOLVER_GROUP -->|Admin commands: /done, /rejected| SOLVER_BOT
    SOLVER_BOT -->|Signal Job Resolution| WORKER
    WORKER -->|Trigger Archival| ARCHIVER
    ARCHIVER -->|Pack JD, Resume, Logs| ZIP_STORAGE
    ARCHIVER -->|Release Queue Lock| QUEUE
    WORKER -->|Prune Workspace| WORKSPACE
```

---

## 4. End-to-End Data Pipeline Architecture

The lifecycle of an application spans seven deterministic stages:

```
+-----------------------------------------------------------------------------------------------------------+
|                                  END-TO-END APPLICATION PIPELINE                                          |
+-----------------------------------------------------------------------------------------------------------+

STAGE 1: Ingestion & Parsing
   - User replies to a Telegram job post with `/applyit [options]`.
   - Bot validates sender against Admin Whitelist.
   - Bot fetches parent job post (resolving forwarded, edited, or multi-posting structures).
   - Bot downloads attachments (custom PDF resume, LaTeX source `.zip`, or markdown instructions).
   - Message Normalizer produces a canonical `ApplicationRequestPayload`.

STAGE 2: Enqueue & Deduplication
   - Hashes canonical payload `SHA256(canonical_url + company + role + applicant_id)`.
   - Checks for active or already-submitted applications in the database.
   - Writes to `queue_jobs` with status `QUEUED` inside an ACID SQLite transaction.
   - Sends immediate confirmation message to user with Queue Position Ticket (`#JOB-XXXX`).

STAGE 3: Workspace Preparation & Environment Binding
   - Worker picks up the next `QUEUED` item (order by `created_at ASC`).
   - Atomically updates status to `PREPARING`.
   - Creates directory structure: `${JOBAUTOM_WORKSPACE_ROOT}/<job_id>/`.
   - Generates staged input files:
       * `input/job_post.raw.txt`
       * `input/job_metadata.json`
       * `input/user_instructions.md`
       * `input/resume_source/` (if LaTeX or PDF attached)
   - Pre-seeds candidate profile and baseline resume from master candidate store.

STAGE 4: Agentic Execution & Autonomous Discovery
   - Worker launches `antigravity-cli` via configured adapter within dedicated working directory.
   - Synthesizes dynamic system prompt containing:
       * Strict execution guidelines and boundaries.
       * Parsed job requirements, URL targets, and role metadata.
       * Local skill interfaces and tool definitions.
   - Agent executes research:
       * Evaluates JD link (webpage, Google Drive doc, or ATS).
       * Tailors LaTeX resume via `agenticleaf` MCP tools.
       * Compiles `resume.pdf` using configured compiler.
       * Navigates to target form via `browser-daemon` (CDP).
       * Fills application fields following prompt-injection defensive sanitization.

STAGE 5: Pre-Submission Checkpoint & Human Verification Gate
   - Before triggering final submission:
       * Agent generates full-page screenshot of filled form (`verification_fullpage.png`).
       * Agent produces `pre_submission_summary.json` containing all filled fields and mapped values.
       * Agent enters `PAUSED_WAITING_VERIFICATION` state.
   - Supervisor intercepts checkpoint and notifies Solver Bot.
   - Solver Bot dispatches high-resolution preview + structured metadata card to Solver Telegram Group.

STAGE 6: Human Authorization & Decision Routing
   - Human operator inspects screenshot and field values on Telegram client.
   - Operator issues verified command:
       * `/done` -> Human permission granted. Worker transitions to `SUBMITTING`, signals CLI to execute final submission.
       * `/rejected [reason]` -> Aborted. Application canceled, recorded as rejected.
       * `/resolve [instructions]` -> Operator supplies missing detail or manual intervention instructions.
   - On `/done`: Worker confirms post-submission page, captures `submission_receipt.png`.

STAGE 7: Archival, Manifesting & Queue Unblocking
   - Worker transitions state to `ARCHIVING`.
   - Archival engine collects:
       * `JD.md` (normalized job description + research notes).
       * `resume.pdf` + LaTeX source files.
       * `session_output.log` + structured event trace.
       * `verification_fullpage.png` + `submission_receipt.png`.
       * `manifest.json` (SHA-256 hashes, timestamps, operator ID, job metadata).
   - Generates `${JOBAUTOM_ARCHIVE_DIR}/<YYYY-MM-DD>_<Company>_<Role>_<job_id>.zip`.
   - Marks queue item as `COMPLETED`.
   - Cleans up ephemeral workspace files.
   - Releases queue mutex; worker advances to next queued job.
```

---

## 5. Technology Stack & Architectural Decision Records (ADRs)

### ADR-001: Autonomous Agent Runtime Binding (`antigravity-cli`)
* **Decision**: Utilize `antigravity-cli` (`agy-cli`) as the core autonomous reasoning engine running via a configurable subprocess/IPC adapter.
* **Context**: The platform leverages CLI-driven agentic reasoning with native MCP capabilities and pre-installed skills.
* **Alternatives Considered**: Direct LLM API scripts (lacks native toolchain management); heavy multi-agent frameworks (excessive memory overhead).
* **Trade-Offs**: Requires disciplined process supervision, stdout stream scraping, and clean process tree management.

### ADR-002: Storage & Transaction Engine (SQLite in WAL Mode)
* **Decision**: Adopt an embedded SQLite database using Write-Ahead Logging (`PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000; PRAGMA synchronous=NORMAL;`).
* **Context**: Strict FIFO queueing requires durable ACID persistence without the operational overhead of external database servers.
* **Alternatives Considered**: Redis with Streams (extra service, in-memory volatility); PostgreSQL (unnecessary operational complexity for single-worker sequential queue).
* **Trade-Offs**: SQLite single-writer constraint directly reinforces the system's strict sequential FIFO requirement.

### ADR-003: Subprocess Tree Isolation Adapter
* **Decision**: Execute jobs in strictly isolated filesystem directories (`${JOBAUTOM_WORKSPACE_ROOT}/<job_id>`) with platform-appropriate process tree management (e.g. POSIX process groups or container namespaces).
* **Context**: Jobs must run with clean directory boundaries and prevent orphaned child processes upon completion or cancellation.
* **Security Scope**: Workspace directories and process groups provide lifecycle and namespace containment, not a military-grade security sandbox. Untrusted content is further defended via prompt injection encapsulation.

### ADR-004: Shared Browser Automation Architecture (CDP Attachment)
* **Decision**: Direct all web automation through a configured shared headless Chromium daemon via Chrome DevTools Protocol (`CDP`), isolating work in discrete incognito browser contexts or target tabs.
* **Context**: Spawning standalone browser instances per job consumes excessive memory and risks OS resource exhaustion.
* **Invariable Rule**: The browser adapter attaches to the configured CDP service; it must not silently spawn a separate browser if the configured service is unavailable.

---

## 6. Directory Structure & Filesystem Layout

All application paths are resolved relative to configurable roots:

```text
${JOBAUTOM_ROOT}/
|-- architectureDocuments/             # Authoritative architecture specifications
|   |-- 00_SYSTEM_OVERVIEW_AND_ARCHITECTURE_BLUEPRINT.md
|   |-- 01_TELEGRAM_INGESTION_AND_DISPATCH.md
|   |-- 02_FIFO_QUEUE_AND_STATE_MACHINE.md
|   |-- 03_EXECUTION_WORKER_AND_CLI_SESSION.md
|   |-- 04_AGENTIC_SKILLS_ORCHESTRATION.md
|   |-- 05_HUMAN_IN_THE_LOOP_AND_SOLVER_ROUTING.md
|   |-- 06_DATA_INGESTION_SCHEMAS_AND_RECONCILIATION.md
|   |-- 07_EDGE_CASE_AND_EXCEPTION_MATRIX.md
|   |-- 08_LOGGING_ARTIFACT_ARCHIVING_AND_AUDIT.md
|   |-- 09_SECURITY_THREAT_MODEL_AND_PRIVACY.md
|   |-- 10_UX_INTERACTION_FRAMEWORK_AND_RUNBOOKS.md
|   `-- INDEX.md
|-- config/                             # Production system configuration (YAML/JSON)
|   |-- system_config.json              # Timeouts, endpoints, group IDs, model overrides
|   `-- candidate_profile.json          # Master factual credentials & profile data
|-- data/                               # Durable state & transactional queue (${JOBAUTOM_DATA_DIR})
|   |-- queue.db                        # SQLite database (WAL mode)
|   |-- queue.db-wal
|   |-- queue.db-shm
|   `-- staging/                        # Staged incoming Telegram attachments
|-- workspaces/                         # Isolated ephemeral per-job execution folders (${JOBAUTOM_WORKSPACE_ROOT})
|   `-- <job_uuid>/                     # Ephemeral execution workspace
|       |-- input/                      # Normalized JD, raw text, attachments
|       |-- output/                     # Generated tailored LaTeX, compiled PDF
|       |-- logs/                       # Subprocess stdout/stderr, event log
|       `-- snapshots/                  # Intermediate & final screenshots
|-- appliedData/                        # Final permanent immutable archives (${JOBAUTOM_ARCHIVE_DIR})
|   |-- 2026-11-21_Company_Role_uuid.zip
|   `-- applied_index.json              # Searchable catalog of completed jobs (rebuildable from DB)
`-- master_resumes/                     # Baseline resume templates (${JOBAUTOM_RESUMES_DIR})
    |-- software_engineer/
    |-- data_analyst/
    `-- product_management/
```

---

## 7. System Invariants & Non-Negotiable Contracts

1. **Strict FIFO Invariant**: Under no circumstance may Job $N+1$ be dequeued or started while Job $N$ is in state `PREPARING`, `RUNNING`, `PAUSED_WAITING_VERIFICATION`, `AWAITING_INPUT`, `SUBMITTING`, or `ARCHIVING`. The queue lock remains held until Job $N$ reaches a terminal state (`COMPLETED`, `REJECTED`, `ABORTED`).
2. **Single Shared Browser Daemon Invariant**: Standalone browser processes must never be spawned per job. All web access must bind to the configured CDP endpoint.
3. **Evidence-Before-Action Invariant**: No final form submission or official recruiter communication may take place without generating a verifiable proof artifact (full-page screenshot or message draft) and receiving explicit human administrator authorization.
4. **Factual Integrity Invariant**: The system must never hallucinate, invent, or falsify candidate qualifications, employment history, degrees, or metrics. Tailoring is restricted to reweighting, emphasizing matching skills, and restructuring existing factual data.
5. **Durable Archival Invariant**: A job is only marked as `COMPLETED` after its consolidated archive `.zip` has been written to disk in `${JOBAUTOM_ARCHIVE_DIR}/`, its SHA-256 hash verified, and its manifest recorded in the database.
