# JobAutom Operational Runbooks & Deployment Guide

> **System Status:** Production Deployment-Neutral  
> **Process Model:** Single-Worker Daemon (`Concurrency = 1`) with Strict FIFO Transaction Engine  
> **Human Governance:** Solver Telegram Approval Gate (`/done`, `/rejected`, `/resolve`)

---

## 1. Quick Start (Deployment-Neutral)

### 1.1 Prerequisites
- Node.js `v22.0.0` or higher (`v24` LTS recommended). Zero native build tools or external npm dependencies required.
- Shared headless Chromium daemon listening on configured `BROWSER_CDP_ENDPOINT`.
- `antigravity-cli` (`agy`) executable in PATH or configured via `ANTIGRAVITY_CLI_PATH`.
- Supported LaTeX compiler (`tectonic`) available if resume compilation is enabled.
- Two Telegram Bot tokens created via `@BotFather`:
  1. Ingestion Bot: for monitoring the primary job channel.
  2. Solver Bot: for the private administrative approval group.

### 1.2 Configuration
Copy the configuration template:
```bash
cp config/jobautom.config.example.json config/jobautom.config.json
cp config/candidate_profile.template.json config/candidate_profile.json
```
Populate environment variables or edit `config/jobautom.config.json`:
```bash
export TELEGRAM_INGESTION_BOT_TOKEN="your_ingestion_bot_token"
export TELEGRAM_SOLVER_BOT_TOKEN="your_solver_bot_token"
export TELEGRAM_PRIMARY_CHAT_ID="-1001234567890"
export TELEGRAM_SOLVER_CHAT_ID="-1009876543210"
export ADMIN_USER_IDS="123456789,987654321"
```

### 1.3 Running the Test Suite
Run the comprehensive automated test suite (unit, integration, and E2E suites):
```bash
npm test
# Or individually:
npm run test:unit
npm run test:integration
npm run test:e2e
```

### 1.4 Starting the Orchestrator / Worker
Start the full orchestrator (Telegram polling loops + worker daemon + boot recovery):
```bash
npm start
```
Or start the standalone worker daemon only:
```bash
npm run worker
```

---

## 2. Operator CLI (`jobautom`)

The `jobautom` command-line utility interacts directly with the authoritative SQLite database:

### 2.1 Checking System Status
```bash
./bin/jobautom status
```
Output includes deployment host type, memory availability, active job lock details, and pending queue positions.

### 2.2 Inspecting the Queue
```bash
./bin/jobautom queue
```
Displays all recent queue jobs, statuses (`QUEUED`, `RUNNING`, `PAUSED_WAITING_VERIFICATION`, `DONE`), company, and role.

### 2.3 Pausing and Resuming the Queue
```bash
# Temporarily pause queue (active job finishes, but no new jobs are dequeued)
./bin/jobautom pause

# Resume standard FIFO dequeuing
./bin/jobautom resume
```

### 2.4 Inspecting a Job Record & Audit Events
```bash
./bin/jobautom inspect <job_uuid_or_short_id>
```
Dumps full JSON metadata, field audit summary, and chronological state transition event trace.

### 2.5 Emergency Force Unlock
If a job is stuck or the host was rebooted during an unexpected condition:
```bash
./bin/jobautom force-unlock "Manual operator intervention"
```
Aborts the stuck active job, records audit reason, and unlocks the queue mutex.

### 2.6 Rebuilding the Applied Catalog
If `appliedData/applied_index.json` is missing or corrupted:
```bash
./bin/jobautom catalog rebuild
```
Scans all jobs in SQLite marked `status = 'DONE'`, verifies archive checksums on disk, and regenerates `applied_index.json`.

---

## 3. Human Solver Governance Runbook

When an application reaches the pre-submission checkpoint:
1. The Solver Bot posts a high-resolution full-page screenshot (`verification_fullpage.png`) to the private Solver Telegram Group.
2. A structured card details all audited fields and mapped candidate profile values.
3. The queue remains **strictly locked** (`Concurrency = 1`). No subsequent jobs are dequeued.

### Available Admin Commands:
- `/done` or `/done #JOB-<id>`:
  - Grants authorization to attempt the irreversible submission.
  - Worker clicks submit, verifies confirmation receipt (`submission_receipt.png`), packages immutable ZIP archive in `appliedData/`, updates status to `DONE`, and releases queue mutex.
- `/rejected [reason]`:
  - Aborts application immediately. Worker terminates child session, cleans workspace, marks `REJECTED`, and releases queue mutex.
- `/resolve <instructions>`:
  - Injects operator guidance into the active session. The agent updates fields, captures a fresh screenshot, and re-enters the verification checkpoint.
- `/confirm_submitted #JOB-<id>` / `/confirm_not_submitted #JOB-<id>`:
  - Resolves a `SUBMISSION_UNCERTAIN` state after a crash/timeout during `SUBMITTING`, either transitioning to `COMPLETING` (to archive) or re-queuing/aborting safely.
- `/retry_archive #JOB-<id>`:
  - Retries ZIP packaging after a transient `ENOSPC` / archival error while preserving the `COMPLETING` lock.
- `/force_unlock #JOB-<id> [reason]`:
  - Master-admin emergency override to kill a hung process tree and release the queue lock.
- `/inspect`:
  - Dumps debug details and log tail in Telegram.

---

## 4. Unsupported Application Channels & Routing Policies

JobAutom capability-gates application targets to prevent unsafe or hallucinated actions:

| Destination Channel | Routing Decision | Operational Handling |
| :--- | :--- | :--- |
| **Google Forms** (`docs.google.com/forms`) | `GOOGLE_FORMS` | **Fully automated** via CDP tab isolation and `google-forms` skill. Verification screenshot required before submit. |
| **Direct Recruiter Email** | `DIRECT_EMAIL` | **Automated Draft**. Assembles email subject, body, CC, and resume attachment; routes to Solver for dispatch approval. |
| **Standard Web ATS** (Greenhouse, Ashby) | `WEB_ATS` | **Assisted Automation**. Fills standard contact and resume upload fields; stops at review screen. |
| **Complex Portals / Coding Contests** (HackerEarth, C-DOT, Workday multi-factor) | `MANUAL_REVIEW` | **Capability-Gated**. Prepares tailored resume (`resume.pdf`) and candidate notes (`Remarks.md`), flags Solver checkpoint with direct target link for manual human completion. |
| **CAPTCHA / Bot Challenges** (Cloudflare Turnstile, reCAPTCHA) | `MANUAL_REVIEW` | **Strict No-Bypass Policy**. Agent halts immediately, captures challenge screenshot, and requests human admin review. |
