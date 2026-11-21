# 00. System Overview & Global Architecture Blueprint

## 1. Executive Summary

The **JobAutom** platform is an enterprise-grade, privacy-first, human-in-the-loop automated job application system designed to run on resource-disciplined infrastructure (specifically optimized for ARM64 bare-metal Linux servers such as the Samsung Galaxy A7 `SM-A750FN` host). 

The platform monitors a dedicated Telegram channel or group for structured and semi-structured job postings (referral alerts, direct emails, Google Forms, and Applicant Tracking System [ATS] links like Greenhouse, Ashby, Workday, and TurboHire). When an authorized user triggers an application by replying to a posting with `/applyit` (along with optional custom instructions and tailored resume files), JobAutom:
1. Validates, deduplicates, and pairs the job metadata with candidate instructions into an atomic job payload.
2. Enqueues the payload into a strictly ordered, durable **First-In, First-Out (FIFO)** transactional queue.
3. Spawns an isolated, headless **`antigravity-cli` (`agy-cli`)** agent session within a dedicated filesystem workspace.
4. Orchestrates three pre-installed local agentic skills (`agenticleaf`, `browser-daemon`, and `google-forms`) to tailor the candidate's resume, inspect the target application surface, automate form filling, and capture proof-of-state artifacts.
5. Emits real-time progress and routes pre-submission verification checkpoints (including full-page screenshots) to an authorized **Solver Telegram Group**.
6. Enforces a strict blocking invariant: **no subsequent job is dequeued until an authorized human operator grants explicit administrative closure (`/done`, `/rejected`, or `/resolve`)**.
7. Packages all application artifacts (`JD.md`, `resume.pdf`, session logs, screenshots, and cryptographic audit manifests) into a structured ZIP archive in `JobAutom/appliedData/`.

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
                               [Strict FIFO Queue] <=== SQLite (WAL Mode)
                                          |
                              Dequeue One at a Time
                                          v
                              [Execution Worker Daemon]
                                          |
                        +-----------------+-----------------+
                        | Spawns Dedicated Session          |
                        v                                   v
             [Workspace Isolation]               [antigravity-cli Session]
          (/JobAutom/workspaces/<id>)                       |
                                          +-----------------+-----------------+
                                          | Orchestrates Local Agentic Skills |
                                          v                 v                 v
                                    [agenticleaf]   [browser-daemon]   [google-forms]
                                    (LaTeX/Resume)  (CDP Port 9222)   (Verification)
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
                                          [JobAutom/appliedData/<id>.zip]
```

---

## 2. Hardware Constraints & Environment Context

JobAutom is architected to operate on bare-metal ARM64 hardware with strictly bounded physical resources. The architecture explicitly designs around these system facts:

| System Parameter | Specifications & Operating Limits | Architectural Implication |
| :--- | :--- | :--- |
| **Host Machine** | Samsung Galaxy A7 (2018) `SM-A750FN` (`a7y18lte`) | Low-power, battery-backed mobile hardware running 24/7. |
| **CPU Architecture** | Exynos 7885 Octa-Core (2× Cortex-A73 @ 2.2GHz, 6× Cortex-A53 @ 1.6GHz) | Strict limit of **1 active application task**; compile concurrency capped at `-j2`. |
| **Physical Memory** | 5.6 GiB total (~3.2 GiB system allocated, ~2.4 GiB free/cache) | Strict sequential execution; zero duplicate browser engines; memory-capped CLI sessions. |
| **Storage & Mounts** | Ext4 on loop block device, ~58 GB available | Aggressive ephemeral workspace pruning after successful archiving. |
| **Thermal & Power** | Passive cooling (32°C–45°C nominal); Li-ion battery backed | Event-driven architecture; zero busy-waiting loops; bounded retry backoffs. |
| **Process Model** | Bare-metal Linux (Arch Linux ARM), Node.js v24.21, Python 3.14, PM2 | Monitored via local `server-monitor` at `127.0.0.1:8080/api/status`. |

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
        CLI["antigravity-cli (agy-cli)<br/>Subprocess Instance"]
        WORKSPACE["Ephemeral Workspace<br/>(JobAutom/workspaces/job_id)"]
    end

    subgraph "Subsystem 4: Local Agentic Skills"
        SKILL_LEAF["agenticleaf<br/>(MCP / Port 3013)"]
        SKILL_BROWSER["browser-daemon<br/>(CDP / Port 9222)"]
        SKILL_GFORMS["google-forms<br/>(Tab Isolator & Verifier)"]
    end

    subgraph "Subsystem 5: Human Gate & Archival"
        SOLVER_BOT["Solver Bot Service"]
        ARCHIVER["Archival Engine"]
        ZIP_STORAGE["Final Storage<br/>(JobAutom/appliedData/*.zip)"]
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
   - Creates directory structure: `JobAutom/workspaces/<job_id>/`.
   - Generates staged input files:
       * `input/job_post.raw.txt`
       * `input/job_metadata.json`
       * `input/user_instructions.md`
       * `input/resume_source/` (if LaTeX or PDF attached)
   - Pre-seeds candidate profile and baseline resume from master candidate store.

STAGE 4: Agentic Execution & Autonomous Discovery
   - Worker launches `antigravity-cli` with constrained headless flags and dedicated working directory.
   - Synthesizes dynamic system prompt containing:
       * Strict execution guidelines and boundaries.
       * Parsed job requirements, URL targets, and role metadata.
       * Local skill interfaces and tool definitions.
   - Agent executes research:
       * Evaluates JD link (webpage, Google Drive doc, or ATS).
       * Tailors LaTeX resume via `agenticleaf` MCP tools.
       * Compiles `resume.pdf` using local Tectonic engine.
       * Navigates to target form via `browser-daemon` (CDP 9222).
       * Fills application fields following prompt-injection defensive sanitization.

STAGE 5: Pre-Submission Checkpoint & Human Verification Gate
   - Before triggering final submission button:
       * Agent generates full-page screenshot of filled form (`verification_fullpage.png`).
       * Agent produces `pre_submission_summary.json` containing all filled fields and mapped values.
       * Agent enters `PAUSED_WAITING_VERIFICATION` state.
   - Supervisor intercepts checkpoint and notifies Solver Bot.
   - Solver Bot dispatches high-resolution preview + structured metadata card to Solver Telegram Group.

STAGE 6: Human Authorization & Decision Routing
   - Human operator inspects screenshot and field values on mobile or desktop Telegram client.
   - Operator issues verified command:
       * `/done` -> Approved. Worker signals CLI to complete form submission or records manual submission.
       * `/rejected [reason]` -> Aborted. Application canceled, recorded as rejected.
       * `/resolve [instructions]` -> Operator supplies missing detail or manual intervention instructions.
   - If `/done`: CLI verifies post-submission confirmation page, captures final receipt screenshot.

STAGE 7: Archival, Manifesting & Queue Unblocking
   - Worker triggers Archival Engine.
   - Engine collects:
       * `JD.md` (normalized job description + research notes).
       * `resume.pdf` + LaTeX source files.
       * `session_output.log` + structured event trace.
       * `pre_submission.png` + `post_submission.png`.
       * `manifest.json` (SHA-256 hashes, timestamps, operator ID, job metadata).
   - Generates `JobAutom/appliedData/<YYYY-MM-DD>_<Company>_<Role>_<job_id>.zip`.
   - Marks queue item as `COMPLETED`.
   - Cleans up ephemeral workspace files.
   - Releases queue mutex; worker advances to next queued job.
```

---

## 5. Technology Stack & Architectural Decision Records (ADRs)

### ADR-001: Local Headless Agent Runtime (`antigravity-cli`)
* **Decision**: Utilize `antigravity-cli` (`agy-cli`) as the core autonomous reasoning engine running directly in local headless mode.
* **Context**: The host machine possesses an installed, authenticated instance of `antigravity-cli` with deep local system integrations and pre-installed skills.
* **Alternatives Considered**: 
  * Direct LLM API calls via Python LangChain/LiteLLM. *Rejected*: Lacks native access to the pre-configured local MCP tools (`agenticleaf`), CDP browser-daemon integrations, and subagent orchestration already tuned for the device.
  * Autogen/CrewAI multi-agent scripts. *Rejected*: Excessive RAM overhead (>800MB resident memory), incompatible with the host's 5.6GB memory ceiling.
* **Trade-Offs**: Requires disciplined process supervision, stdout stream scraping, and clean subprocess management to prevent orphaned CLI processes.

### ADR-002: Storage & Transaction Engine (SQLite in WAL Mode)
* **Decision**: Adopt an embedded SQLite database using Write-Ahead Logging (`PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000; PRAGMA synchronous=NORMAL;`).
* **Context**: Strict FIFO queueing requires durable ACID persistence without the overhead of external database servers (e.g., PostgreSQL or Redis) which consume persistent memory and CPU cycles.
* **Alternatives Considered**:
  * Redis with Redis Streams. *Rejected*: Extra background daemon consuming 80-120MB RAM; persistence requires periodic RDB/AOF syncing which adds unnecessary I/O wear on loopback flash storage.
  * In-memory Node.js array with JSON file dumps. *Rejected*: Prone to race conditions, file corruption upon sudden host restarts, and lacks transactional rollback.
* **Trade-Offs**: SQLite single-writer constraint is an explicit feature here, directly enforcing the system's strict sequential FIFO requirement.

### ADR-003: Subprocess Isolation vs. Containerization
* **Decision**: Execute jobs in strictly isolated filesystem directories (`JobAutom/workspaces/<job_id>`) using Linux process groups (`setpgid`) and POSIX signals, without Docker or container runtimes.
* **Context**: As documented in the machine profile, Docker is neither installed nor supported on this bare-metal ARM64 Android kernel.
* **Alternatives Considered**:
  * Bubblewrap / Chroot. *Rejected*: Requires root privileges and custom kernel capabilities not available to the standard `server` user.
* **Mitigation**: Ephemeral workspace directories, strict file permission scoping (`chmod 700`), process isolation via unique process group IDs (`pgid`), and total timeout watchdogs.

### ADR-004: Browser Automation Architecture (CDP Attachment)
* **Decision**: Direct all web automation through the pre-existing Chromium headless daemon running on port 9222 via Chrome DevTools Protocol (CDP), isolating work in discrete browser targets/tabs.
* **Context**: Running `puppeteer.launch()` or `playwright.chromium.launch()` spawns standalone browser instances that consume 350MB–600MB RAM each, quickly exhausting memory and triggering Linux OOM killers.
* **Mitigation**: Connect to `http://127.0.0.1:9222`, create an isolated incognito browser context or target tab, execute automation, capture screenshots, and close the tab upon completion.

---

## 6. Directory Structure & Filesystem Layout

All state, logs, working directories, and archives reside within the project root:

```text
/home/server/Programming/JobAutom/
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
|   |-- system_config.json              # Timeouts, ports, group IDs, model overrides
|   `-- candidate_profile.json          # Master factual credentials & profile data
|-- data/                               # Durable state & transactional queue
|   |-- queue.db                        # SQLite database (WAL mode)
|   |-- queue.db-wal
|   |-- queue.db-shm
|   `-- staging/                        # Staged incoming Telegram attachments
|-- workspaces/                         # Isolated ephemeral per-job execution folders
|   `-- <job_uuid>/                     # Ephemeral execution workspace
|       |-- input/                      # Normalized JD, raw text, attachments
|       |-- output/                     # Generated tailored LaTeX, compiled PDF
|       |-- logs/                       # Subprocess stdout/stderr, event log
|       `-- snapshots/                  # Intermediate & final screenshots
|-- appliedData/                        # Final permanent immutable archives
|   |-- 2026-11-21_Blinkit_DataAnalyst_a1f9e8.zip
|   |-- 2026-11-21_RTX_TraineeAIML_c3d4e5.zip
|   `-- applied_index.json              # Searchable registry of completed jobs
`-- master_resumes/                     # Baseline resume templates (LaTeX & Assets)
    |-- software_engineer/
    |-- data_analyst/
    `-- product_management/
```

---

## 7. System Invariants & Non-Negotiable Contracts

1. **Strict FIFO Invariant**: Under no circumstance may Job $N+1$ be dequeued or started while Job $N$ is in state `QUEUED_FOR_EXECUTION`, `RUNNING`, `PAUSED_FOR_VERIFICATION`, or `AWAITING_HUMAN_ADMIN`. The queue lock remains held until Job $N$ reaches a terminal state (`DONE`, `REJECTED`, `ABORTED`).
2. **Single Browser Instance Invariant**: Standalone browser processes must never be spawned. All web access must bind to the managed CDP daemon on `http://127.0.0.1:9222`.
3. **Evidence-Before-Action Invariant**: No final form submission, email sending, or portal submission may take place without generating a verifiable proof artifact (full-page screenshot or email draft MIME payload) and logging its cryptographic hash.
4. **Factual Integrity Invariant**: The system must never hallucinate, invent, or falsify candidate qualifications, employment history, degrees, or metrics. Tailoring is restricted to reweighting, emphasizing matching skills, and restructuring existing factual data.
5. **Durable Archival Invariant**: A job is only marked as `COMPLETED` after its consolidated archive `.zip` has been written to disk in `appliedData/`, its SHA-256 hash verified, and its manifest recorded in the database.
