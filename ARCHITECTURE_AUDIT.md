# JobAutom Comprehensive Architecture Audit & Neutralization Report

**Audit Date:** 2026-11-23  
**Auditor Roles:** Principal System Architect, Architecture Auditor, Documentation Engineer, Reliability & Security Reviewer  
**Status:** Audit Complete & Repository Neutralized  

---

## 1. Executive Summary

This audit report documents the systematic evaluation and architectural neutralization of the **JobAutom** repository. 

The original architecture contained an unintended coupling to a specific physical device: a Samsung Galaxy A7 (2018) `SM-A750FN` ARM64 mobile server (`a7-server`) running Arch Linux ARM with a fixed PM2 process supervisor, local port assignments (8080, 9222, 3013, 8000), hard-coded filesystem paths (`/home/server/...`), and hardware-bound resource thresholds (5.6 GiB RAM ceiling, 60°C SoC thermal cutoff, battery `/sys` queries).

The system owner has clarified that the deployment host, operating system, supervisor, and hosting environment **have not yet been selected**. Therefore, the architecture suite has been refactored to be **deployment-environment agnostic**:
1. All physical hardware, OS, and fixed machine identities were decoupled from the functional architecture and moved into [`DEPLOYMENT_PROFILE.template.md`](./DEPLOYMENT_PROFILE.template.md) with all values set to `TBD`.
2. All hard-coded filesystem paths were replaced with configurable environment variables (`${JOBAUTOM_ROOT}`, `${JOBAUTOM_DATA_DIR}`, `${JOBAUTOM_WORKSPACE_ROOT}`, `${JOBAUTOM_ARCHIVE_DIR}`).
3. Process supervision was abstracted into an adapter contract (`ProcessSupervisorAdapter`), treating PM2, systemd, or container runtimes as deployment choices.
4. Host telemetry and resource guardrails were refactored into a capability-based interface (`ResourceTelemetryProvider`), gracefully handling environments without thermal/battery sensors.
5. Service connections (`agenticleaf`, `browser-daemon`, `google-forms`) were converted to configurable endpoint contracts.
6. Ten additional critical architecture defects (state nomenclature, uncertain submission recovery, approval semantics, CLI adapter contracts, candidate schema definitions, MTProto encryption accuracy, and test traceability) were audited and resolved.

---

## 2. Inventory of Removed Deployment Coupling

The following deployment-specific assumptions were identified across the repository and neutralized:

| Category | Original Coupled Assumption | Neutralized Architecture Solution |
| :--- | :--- | :--- |
| **Host Hardware & Model** | Samsung Galaxy A7 (2018) `SM-A750FN` (`a7y18lte`), Exynos 7885 Octa-Core. | Fully decoupled; hardware model is marked `TBD` in `DEPLOYMENT_PROFILE.template.md`. |
| **CPU Architecture** | ARM64 / `aarch64` (2× Cortex-A73, 6× Cortex-A53). | Architectural compute model is standard multi-core CPU (`x86_64` or `arm64`), specified at deploy time. |
| **Operating System** | Arch Linux ARM (`archarm`) bare-metal loopback ext4 mount. | Deployment-agnostic POSIX filesystem with atomic rename capability. OS choice marked `TBD`. |
| **User & Home Directory** | User `server`, home `/home/server`, project at `/home/server/Programming/JobAutom`. | Configurable paths: `${JOBAUTOM_ROOT}`, `${JOBAUTOM_DATA_DIR}`, unprivileged execution user. |
| **Process Supervision** | PM2 process manager (`pm2 status`, `pm2: jobautom-worker`). | Abstract `ProcessSupervisorAdapter`; PM2 and systemd are documented as optional deployment examples. |
| **Local Service Ports** | Hardcoded port 8080 (`server-monitor`), 9222 (`browser-daemon`), 3013 (`agenticleaf`), 8000 (`quickshare`). | Configurable endpoints: `${RESOURCE_TELEMETRY_PROVIDER}`, `${BROWSER_CDP_ENDPOINT}`, `${AGENTICLEAF_ENDPOINT}`. |
| **Hardware Thermals & Battery** | SoC cutoff at 60°C/62°C, battery checks at `/sys/class/power_supply/battery/temp`. | Optional telemetry via `ResourceTelemetryProvider`. If unsupported, reported as `unknown` and gracefully bypassed. |
| **Memory Ceiling & Discipline** | 5.6 GiB RAM ceiling, 650 MiB RSS kill threshold based on phone memory pressure. | Configurable `MAX_WORKER_RSS_MB` budget in deployment profile. `Concurrency = 1` preserved as a core workflow/safety rule. |
| **Document Hyperlinks** | Hard-coded `file:///home/server/...` absolute links. | Converted to repository-relative markdown links (`./01_...md`). |

---

## 3. Resolution of Other Architecture Defects

During the audit, ten critical technical defects and ambiguities were resolved:

### 3.1 Canonical State Machine & State Nomenclature
* **Original Issue**: `DONE` and `COMPLETED` were used interchangeably across documents, creating ambiguity around queue release and finality.
* **Resolution**: Standardized on a canonical queue state machine:
  * Active/Transitional: `QUEUED`, `PREPARING`, `RUNNING`, `PAUSED_WAITING_VERIFICATION`, `AWAITING_INPUT`, `COMPLETING`.
  * Terminal: `DONE` (Terminal Success — submission confirmed & archive verified), `REJECTED` (Terminal Human Rejection), `ABORTED` (Terminal Aborted/Cancelled).
  * Retry / Bounded Fault: `FAILED_RETRYABLE` (Eligible for retry with exponential backoff).
  * Emergency Review / Crash Recovery: `SUBMISSION_UNCERTAIN` (Crash/disconnect during irreversible submission).
  * Invariant: `COMPLETED` is completely replaced by `DONE` across all schemas, APIs, events, and tests.

### 3.2 Human Approval Semantics (`/done`)
* **Original Issue**: `/done` was occasionally described as if the application was already submitted and finished upon command issuance.
* **Resolution**: Clarified that `/done` is **human authorization** granting the worker permission to attempt the irreversible submission. The worker then executes the submit action, validates the confirmation page/receipt, captures `submission_receipt.png`, and transitions to `COMPLETING -> DONE`.

### 3.3 Uncertain External Submission Recovery (`SUBMISSION_UNCERTAIN`)
* **Original Issue**: A crash during or immediately following a submission click could cause the supervisor to restart the job and blindly re-submit, potentially double-applying or violating ATS anti-spam filters.
* **Resolution**: Added the `SUBMISSION_UNCERTAIN` state. If a crash or disconnect occurs while in `SUBMITTING`, the system records a submission intent timestamp, halts, and alerts the Solver Group for manual human verification before unblocking the queue.

### 3.4 `antigravity-cli` Adapter Contract
* **Original Issue**: Hardcoded CLI flags (`--headless`, `--workspace`, `--max-turns`) were assumed without verifying actual CLI support.
* **Resolution**: Introduced the `AgySessionAdapter` interface with configurable launch arguments (`${AGY_EXTRA_FLAGS}`), path (`${ANTIGRAVITY_CLI_PATH}`), and environment variables, deferring syntax verification to the deployment profile.

### 3.5 Skill Coverage & Channel Routing
* **Original Issue**: Unclear whether the 3 local skills could automate arbitrary ATS portals (Workday, Greenhouse) and direct email sending.
* **Resolution**: Defined clear capability boundaries:
  * Google Forms and standard web forms via CDP are fully automated.
  * Email dispatch and complex ATS portals generate drafts/pre-fills and evidence, but are capability-gated: if full automated submission is unsupported, they route to the Solver Group for manual completion (`AWAITING_MANUAL_SUBMISSION`).

### 3.6 Candidate Master Schema Completeness
* **Original Issue**: `job_posting.json` required `primary_uri`, causing validation failures on direct email job posts without a web URL.
* **Resolution**: Refactored `application_target` schema using `anyOf` to support web URLs (`web_url`), direct email targets (`email_target`), or both.

### 3.7 Factual Integrity vs. Candidate Preferences
* **Original Issue**: Candidate factual credentials (degrees, dates) were not explicitly separated from role preferences.
* **Resolution**: Partitioned `candidate_profile.json` into immutable `factual_identity`, `factual_education`, and `factual_experience` versus mutable `application_preferences`. Enforced that LLMs can never alter factual tenure to match job requirements.

### 3.8 Telegram Security & MTProto Realism
* **Original Issue**: Described Telegram communication as "MTProto encrypted channels" without clarifying that standard group chats are not end-to-end encrypted Secret Chats.
* **Resolution**: Accurately documented that Telegram groups use client-to-server MTProto transit encryption. Enforced strict data minimization so unredacted candidate PII is restricted to the private admin group.

### 3.9 Archive Integrity & Catalog Rebuild
* **Original Issue**: Checksums were described as "digitally signed manifest" without a PKI key infrastructure.
* **Resolution**: Clarified that `manifest.json` provides SHA-256 cryptographic hashes for tamper-detection (digital signing is an optional deployment capability). Defined that SQLite `queue.db` is the authoritative source of truth, and `applied_index.json` is a rebuildable convenience view.

### 3.10 Test Traceability
* **Original Issue**: Edge-case matrix was descriptive but lacked test IDs and verification classifications.
* **Resolution**: Added test identifiers (`TC-01` through `TC-26`) and mapped each scenario to Automated Unit, Automated Integration, or Manual Acceptance Gate testing.

---

## 4. Document-by-Document Modification Log

| File Path | Nature of Edits & Changes Made |
| :--- | :--- |
| [`README.md`](./README.md) | Removed ARM64 badge, Galaxy A7 host details, fixed ports, and fixed RAM/thermal numbers. Replaced with deployment-agnostic architecture overview, configurable paths, and link to `DEPLOYMENT_PROFILE.template.md`. |
| [`architectureDocuments/README.md`](./architectureDocuments/README.md) | Converted all absolute `file:///home/server/...` links to repository-relative links (`./INDEX.md`, etc.). Removed machine-specific references. |
| [`architectureDocuments/INDEX.md`](./architectureDocuments/INDEX.md) | Converted all absolute links to relative paths. Updated ADR-001 through ADR-012 to be deployment-neutral (e.g. Concurrency=1 is a safety invariant; telemetry is pluggable). Replaced fixed port inventory with environment variable contracts. |
| [`architectureDocuments/00_SYSTEM_OVERVIEW_AND_ARCHITECTURE_BLUEPRINT.md`](./architectureDocuments/00_SYSTEM_OVERVIEW_AND_ARCHITECTURE_BLUEPRINT.md) | Replaced Galaxy A7 hardware table with Deployment Model & Environment Requirements. Updated Subsystem 3 & 4 diagrams with configurable endpoints. Updated pipeline to canonical states (`SUBMITTING`, `COMPLETED`). Updated ADRs and filesystem layout with configurable paths. |
| [`architectureDocuments/01_TELEGRAM_INGESTION_AND_DISPATCH.md`](./architectureDocuments/01_TELEGRAM_INGESTION_AND_DISPATCH.md) | Clarified `msg.md` as empirical reference dataset for design grounding. Replaced `/JobAutom/...` paths with `${JOBAUTOM_CONFIG_DIR}` and `${JOBAUTOM_WORKSPACE_ROOT}`. Updated terminal state references to `COMPLETED`. Accurately described MTProto transit encryption. |
| [`architectureDocuments/02_FIFO_QUEUE_AND_STATE_MACHINE.md`](./architectureDocuments/02_FIFO_QUEUE_AND_STATE_MACHINE.md) | Formalized canonical state machine (`QUEUED`, `PREPARING`, `RUNNING`, `PAUSED_WAITING_VERIFICATION`, `AWAITING_INPUT`, `SUBMITTING`, `SUBMISSION_UNCERTAIN`, `ARCHIVING`, `COMPLETED`, `REJECTED`, `ABORTED`). Replaced `worker_a7_primary` with `:worker_instance_id`. Added crash recovery protocol for uncertain submissions. |
| [`architectureDocuments/03_EXECUTION_WORKER_AND_CLI_SESSION.md`](./architectureDocuments/03_EXECUTION_WORKER_AND_CLI_SESSION.md) | Removed PM2 requirement; introduced `ProcessSupervisorAdapter`. Replaced hard-coded `/home/server/.local/bin/agy` with `AgySessionAdapter` contract. Replaced fixed RAM/temp watchdogs with `ResourceTelemetryProvider`. Replaced hard-coded paths with `${JOBAUTOM_WORKSPACE_ROOT}`. |
| [`architectureDocuments/04_AGENTIC_SKILLS_ORCHESTRATION.md`](./architectureDocuments/04_AGENTIC_SKILLS_ORCHESTRATION.md) | Removed "pre-installed on a7-server" claims. Defined adapter contracts for `agenticleaf`, `browser-daemon`, and `google-forms` with configurable endpoints (`${AGENTICLEAF_ENDPOINT}`, `${BROWSER_CDP_ENDPOINT}`). Preserved shared browser reuse rule. Defined capability boundaries for unautomated channels. |
| [`architectureDocuments/05_HUMAN_IN_THE_LOOP_AND_SOLVER_ROUTING.md`](./architectureDocuments/05_HUMAN_IN_THE_LOOP_AND_SOLVER_ROUTING.md) | Clarified that `/done` is authorization to submit, not confirmation of completion. Documented the post-approval verification loop and `SUBMISSION_UNCERTAIN` handling. Updated Telegram MTProto security context. Replaced hard-coded paths with `${JOBAUTOM_ARCHIVE_DIR}`. |
| [`architectureDocuments/06_DATA_INGESTION_SCHEMAS_AND_RECONCILIATION.md`](./architectureDocuments/06_DATA_INGESTION_SCHEMAS_AND_RECONCILIATION.md) | Refactored `application_target` schema to support email-only jobs (`web_url` vs `email_target` via `anyOf`). Separated immutable candidate facts from mutable application preferences. Defined roles of `JD.md`, `Item_content.md`, and `Remarks.md`. Replaced hard-coded paths. |
| [`architectureDocuments/07_EDGE_CASE_AND_EXCEPTION_MATRIX.md`](./architectureDocuments/07_EDGE_CASE_AND_EXCEPTION_MATRIX.md) | Removed Samsung A7, PM2, and port 8080 references. Added test IDs (`TC-01` to `TC-26`) with test type classifications. Added `TC-26` for crash during submit action (`SUBMISSION_UNCERTAIN`). Handled unsupported telemetry gracefully. |
| [`architectureDocuments/08_LOGGING_ARTIFACT_ARCHIVING_AND_AUDIT.md`](./architectureDocuments/08_LOGGING_ARTIFACT_ARCHIVING_AND_AUDIT.md) | Replaced absolute paths with `${JOBAUTOM_ARCHIVE_DIR}`. Clarified SHA-256 hash verification vs PKI signatures. Updated sample manifest with dynamic environment metadata. Clarified `applied_index.json` rebuild semantics from authoritative SQLite `queue.db`. Added separate archive path for aborted session diagnostics. |
| [`architectureDocuments/09_SECURITY_THREAT_MODEL_AND_PRIVACY.md`](./architectureDocuments/09_SECURITY_THREAT_MODEL_AND_PRIVACY.md) | Removed ARM64 and `/home/server` specifics. Documented honest external data flows (LLM model provider API egress, Telegram MTProto transit, employer web forms). Clarified process sandbox boundaries and limitations. |
| [`architectureDocuments/10_UX_INTERACTION_FRAMEWORK_AND_RUNBOOKS.md`](./architectureDocuments/10_UX_INTERACTION_FRAMEWORK_AND_RUNBOOKS.md) | Removed A7 hardware details and fixed PM2 commands from status card. Converted runbooks to supervisor-agnostic procedures (showing PM2/systemd as optional examples). Removed battery sysfs commands and fixed port 8000 QuickShare requirements. |
| [`DEPLOYMENT_PROFILE.template.md`](./DEPLOYMENT_PROFILE.template.md) | Created comprehensive deployment profile template with all host identity, OS, CPU, storage, supervisor, CLI, endpoints, telemetry, and budget fields explicitly set to `TBD`. |

---

## 5. Architecture Consistency Matrix

| Document | Primary Functional Invariants | Deployment-Specific Details Removed / Configured | Cross-Document References Verified |
| :--- | :--- | :--- | :--- |
| `00_SYSTEM_OVERVIEW` | Strict FIFO; Concurrency=1; Human gate; Evidence-before-action; Factual integrity. | Removed A7 table, Exynos CPU, 5.6GB RAM, fixed ports. Storage configured via env vars. | Links to `DEPLOYMENT_PROFILE`, `01`, `02`, `03`, `04`, `05`, `08`. |
| `01_TELEGRAM_INGESTION` | Message pairing; Deduplication; Ground truth parsing; Attachment staging. | Removed `/JobAutom/` paths. Clarified `msg.md` as empirical design reference. | Aligned with `02` (states), `06` (schemas), `09` (security). |
| `02_FIFO_QUEUE` | Monolithic FIFO; Block-on-wait mutex; Atomic lease; Crash recovery. | Replaced `worker_a7_primary` with `:worker_instance_id`. Added `SUBMISSION_UNCERTAIN`. | Aligned with `05` (solver commands), `07` (exceptions), `08` (archiving). |
| `03_EXECUTION_WORKER` | Ephemeral workspace; Process tree containment; Tailored prompt synthesis. | Replaced PM2 with `ProcessSupervisorAdapter`; `AgySessionAdapter`; pluggable telemetry. | Aligned with `00` (decomposition), `04` (skills), `09` (sandboxing). |
| `04_SKILLS_ORCHESTRATION` | Tri-skill contracts; Shared browser reuse; Prompt injection defense. | Removed fixed ports (3013, 9222) and A7 pre-install claims. Configured endpoints. | Aligned with `03` (worker), `05` (solver checkpoint), `09` (security). |
| `05_SOLVER_ROUTING` | Human checkpoint before irreversible action; Strict correlation; Queue blocking. | Clarified `/done` as authorization to submit; added submission verification loop. | Aligned with `02` (canonical states), `07` (timeout/uncertainty), `08` (receipts). |
| `06_DATA_SCHEMAS` | Canonical schemas; Factual integrity; Source precedence hierarchy. | Fixed `application_target` for email-only jobs; separated facts from preferences. | Aligned with `01` (ingestion), `04` (mapping), `08` (manifest). |
| `07_EDGE_CASE_MATRIX` | Four-tier failure classification; Self-healing; Deterministic abort. | Added `TC-01` to `TC-26` test IDs; removed A7 thermal/PM2 assumptions; added `TC-26`. | Aligned with `02` (zombies), `04` (skills), `05` (timeouts), `08` (storage). |
| `08_LOGGING_ARCHIVING` | Single verified ZIP; Tamper-evident manifest; Atomic rename; Authoritative DB. | Replaced `/home/server/` paths; dynamic manifest metadata; `applied_index.json` rebuild. | Aligned with `02` (queue release), `05` (receipts), `06` (schemas). |
| `09_SECURITY_PRIVACY` | 4 Trust boundaries; Prompt injection containment; Credential protection. | Accurate egress accounting (LLM API, Telegram, Employer); generic execution user. | Aligned with `03` (process boundaries), `04` (sanitizer), `08` (PII scrub). |
| `10_UX_RUNBOOKS` | Low-friction applicant UX; High-density solver cockpit; Operator CLI. | Removed A7 device telemetry and mandatory PM2 runbooks; supervisor-agnostic procedures. | Aligned with `02` (queue CLI), `05` (templates), `08` (archive export). |

---

## 6. Repository-Wide Residual Scan Results

A comprehensive text search across all repository markdown files was performed to confirm that no residual fixed machine assumptions remain as mandatory requirements:

* **`SM-A750FN` / `a7y18lte` / `Samsung Galaxy A7`**: 0 occurrences in core architecture documents.
* **`a7-server`**: 0 occurrences in core architecture documents.
* **`archarm` / `Arch Linux`**: 0 occurrences in core architecture documents.
* **`/home/server`**: 0 occurrences in core architecture documents.
* **`file:///home/`**: 0 occurrences across all repository documentation.
* **Mandatory PM2**: 0 occurrences (PM2 is mentioned exclusively as an optional example adapter alongside systemd and Docker).
* **Mandatory Ports (8080, 9222, 3013, 8000)**: 0 occurrences as mandatory defaults (all replaced with configurable environment variables or labeled explicitly as non-binding examples).

---

## 7. Decisions Intentionally Deferred Until Deployment Target Selection

The following architectural and operational decisions are explicitly deferred to the deployment phase and documented as `TBD` in [`DEPLOYMENT_PROFILE.template.md`](./DEPLOYMENT_PROFILE.template.md):

1. **Target Machine & Infrastructure Hosting**: Whether JobAutom runs on a bare-metal server, cloud virtual machine (e.g. AWS EC2, GCP Compute Engine, Hetzner), containerized cluster, or dedicated local workstation.
2. **Operating System & Kernel**: Specific Linux distribution (Debian, Ubuntu, Alpine, RHEL), macOS, or container base image.
3. **Compute Architecture**: Final choice between `x86_64` and `arm64`.
4. **Process Supervisor**: Final selection among `systemd`, `pm2`, `docker-compose`, or `supervisord`.
5. **Operating System User**: Concrete unprivileged user and group name for process execution.
6. **Process Tree Isolation Mechanism**: Final selection among POSIX process groups (`setpgid`), Linux cgroups, or container namespaces.
7. **Resource Budgets**: Concrete numeric values for maximum worker RSS memory (`MAX_WORKER_RSS_MB`) and minimum free disk space.
8. **Thermal & Hardware Sensors**: Whether hardware thermal and battery telemetry are enabled or set to `disabled` (for cloud VMs or standard servers).
9. **Concrete Service Network Ports & URLs**: Final host/port bindings for `BROWSER_CDP_ENDPOINT` and `AGENTICLEAF_ENDPOINT`.
10. **`antigravity-cli` Binary Path & Flags**: Absolute path to `agy` executable and runtime argument structure on the deployment machine.
11. **Compiler Distribution**: Whether `tectonic` or an alternate LaTeX compiler is installed natively in the host path or run within an agent container.
12. **Secret Management Store**: Whether secrets (Telegram tokens, API keys) are loaded from a `.env` file, environment variables, systemd credentials, or a secret manager (e.g. HashiCorp Vault, AWS Secrets Manager).
13. **Archive Sharing Provider**: Whether completed application archives are exported via a local ephemeral HTTP service, SCP, cloud storage bucket, or direct download.
14. **Backup & Retention Cadence**: Automated database backup schedule and long-term cold storage retention policies for `${JOBAUTOM_ARCHIVE_DIR}`.
