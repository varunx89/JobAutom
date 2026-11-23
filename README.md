# JobAutom

> **Automated Job Application Platform with Telegram Integration, Strict FIFO Queueing, and Local Agentic Reasoning (`antigravity-cli`).**

[![Architecture: Production Grade](https://img.shields.io/badge/Architecture-Production--Grade-blue.svg)](./architectureDocuments/)
[![Deployment: Environment Agnostic](https://img.shields.io/badge/Deployment-Environment--Agnostic-green.svg)](./DEPLOYMENT_PROFILE.template.md)
[![Governance: Human--in--the--Loop](https://img.shields.io/badge/Governance-Solver%20Approval%20Gate-orange.svg)](./architectureDocuments/05_HUMAN_IN_THE_LOOP_AND_SOLVER_ROUTING.md)

---

## 1. Overview

**JobAutom** is an enterprise-grade, privacy-first, human-in-the-loop automated job application system designed to run on resource-disciplined infrastructure with fully configurable deployment bindings.

The platform monitors a dedicated Telegram channel for job postings (referral alerts, direct recruiter emails, Google Forms, and enterprise ATS links). When an authorized user triggers an application by replying to a posting with `/applyit` (along with optional custom instructions and tailored resume files), JobAutom:
1. Validates, deduplicates, and pairs the job metadata with candidate instructions into an atomic payload.
2. Enqueues the payload into a strictly ordered, durable **First-In, First-Out (FIFO)** transactional queue.
3. Spawns an isolated **`antigravity-cli` (`agy-cli`)** agent session within a dedicated filesystem workspace.
4. Orchestrates three local agentic skills (`agenticleaf`, `browser-daemon`, and `google-forms`) to tailor the candidate's resume, inspect the target application surface, automate form filling, and capture proof-of-state artifacts.
5. Emits real-time progress and routes pre-submission verification checkpoints (including full-page screenshots) to an authorized **Solver Telegram Group**.
6. Enforces a strict blocking invariant: **no subsequent job is dequeued until an authorized human operator grants explicit administrative authorization (`/done`, `/rejected`, or `/resolve`)**.
7. Packages all application artifacts (`JD.md`, `resume.pdf`, session logs, screenshots, and cryptographic audit manifests) into a structured ZIP archive in the configured archive directory (`${JOBAUTOM_ARCHIVE_DIR}/`).

---

## 2. Global Architecture Flow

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

## 3. Architecture Specification Suite

Comprehensive, implementation-ready architectural specifications and UX frameworks are cataloged in [`architectureDocuments/`](./architectureDocuments/):

| Document | Focus Area | Key Architectural Responsibilities |
| :--- | :--- | :--- |
| **[INDEX.md](./architectureDocuments/INDEX.md)** | **Master Specification & Roadmap** | Complete ADR catalog (ADR-001 to ADR-012), service contracts, and phased implementation plan. |
| **[00. Blueprint](./architectureDocuments/00_SYSTEM_OVERVIEW_AND_ARCHITECTURE_BLUEPRINT.md)** | **Global Blueprint & Topology** | Deployment-neutral requirements, subsystem decomposition, end-to-end pipelines, and non-negotiable invariants. |
| **[01. Ingestion](./architectureDocuments/01_TELEGRAM_INGESTION_AND_DISPATCH.md)** | **Telegram Ingestion & Dispatch** | Command grammar (`/applyit`), multi-job post disambiguation, attachment staging, and deduplication. |
| **[02. FIFO Queue](./architectureDocuments/02_FIFO_QUEUE_AND_STATE_MACHINE.md)** | **Sequential FIFO Queue & States** | SQLite WAL transaction engine, atomic leases, canonical state machine, crash recovery, and pause-on-wait invariant. |
| **[03. Worker](./architectureDocuments/03_EXECUTION_WORKER_AND_CLI_SESSION.md)** | **Execution Worker & CLI Sessions** | `antigravity-cli` adapter, workspace sandboxing, tailored prompt synthesis, and stream monitoring. |
| **[04. Skills](./architectureDocuments/04_AGENTIC_SKILLS_ORCHESTRATION.md)** | **Local Skills Orchestration** | Contracts for `agenticleaf` (LaTeX), `browser-daemon` (CDP tab isolation), and `google-forms`. |
| **[05. Solver](./architectureDocuments/05_HUMAN_IN_THE_LOOP_AND_SOLVER_ROUTING.md)** | **Human-in-the-Loop Solver Cockpit** | Verification cards, full-page screenshots, approval commands (`/done`, `/rejected`), and queue mutex. |
| **[06. Schemas](./architectureDocuments/06_DATA_INGESTION_SCHEMAS_AND_RECONCILIATION.md)** | **Data Schemas & Reconciliation** | Formal JSON schemas, source precedence hierarchy, confidence scores, and factual integrity guardrails. |
| **[07. Edge Cases](./architectureDocuments/07_EDGE_CASE_AND_EXCEPTION_MATRIX.md)** | **Exhaustive Resilience Matrix** | 26+ failure scenarios covering bot reboots, CAPTCHAs, LaTeX syntax errors, closed forms, and test traceability. |
| **[08. Archiving](./architectureDocuments/08_LOGGING_ARTIFACT_ARCHIVING_AND_AUDIT.md)** | **Artifact Archiving & Manifests** | Packaging into `${JOBAUTOM_ARCHIVE_DIR}/*.zip`, cryptographic `manifest.json`, SHA-256 checks, and secret scrubbing. |
| **[09. Security](./architectureDocuments/09_SECURITY_THREAT_MODEL_AND_PRIVACY.md)** | **Security, Threat Model & Privacy** | STRIDE threat analysis, 4 trust boundaries, prompt injection defusal, and PII masking. |
| **[10. UX](./architectureDocuments/10_UX_INTERACTION_FRAMEWORK_AND_RUNBOOKS.md)** | **UX Framework & Admin Runbooks** | Dual-channel Telegram UI templates, operator CLI (`jobautom`), and telemetry-guided maintenance. |

---

## 4. Deployment-Agnostic Model & Service Integrations

JobAutom is designed to be deployment-environment agnostic. Hardware, operating system, supervisor, and concrete service endpoints are defined via [`DEPLOYMENT_PROFILE.template.md`](./DEPLOYMENT_PROFILE.template.md) and populated when the deployment target is chosen:
* **Host Hardware & OS**: Explicitly undecided (`TBD`). Supports standard Linux, containerized environments, cloud VMs, or dedicated servers.
* **Concurrency Model**: Strictly 1 application active at a time (`Concurrency = 1`) as an intentional workflow safety and rate-limit invariant.
* **Browser Reuse**: Connects to a configured shared headless Chromium daemon via CDP; zero duplicate browser instances are spawned.
* **Resume Engine**: Connects to the configured `agenticleaf` MCP service with a supported LaTeX compiler.
* **Telemetry Guardrails**: Pluggable `ResourceTelemetryProvider` interface; applies configurable thresholds and degrades gracefully if sensors are unsupported.

---

## 5. Security & Privacy Highlights

* **No Falsification**: Candidate credentials (degrees, employment dates, companies) are strictly immutable. LLMs are prohibited from hallucinating or altering factual history to match job postings.
* **Prompt-Injection Defense**: External job descriptions and form labels are wrapped in inert XML data containers (`<untrusted_job_description>`), preventing indirect instruction overrides.
* **Zero Credential Exposure**: No secrets, tokens, or environment files are stored in code or logs.
* **Non-Repudiation**: Every application marked as complete includes an audit `manifest.json` recording admin ID, timestamps, approval commands, and SHA-256 checksums of all submitted files.
* **External Data Flows**: Explicitly documented boundaries for model provider APIs, Telegram MTProto transmission, and target employer web forms.
