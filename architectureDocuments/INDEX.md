# JobAutom Master Architecture Specification: Index & Blueprint

## 1. Document Suite Overview & Navigation

This master architectural specification defines the production-grade design for **JobAutom**, an autonomous, privacy-preserving, human-in-the-loop automated job application system integrated with Telegram and local agentic toolchains.

The architecture is **deployment-environment agnostic**: it defines the complete logical architecture, state machines, component contracts, and UX protocols without hard-coding specific host machines, operating systems, process supervisors, or fixed network ports. Specific host infrastructure parameters are deferred to the [Deployment Profile Template](../DEPLOYMENT_PROFILE.template.md).

### Architectural Document Suite
| Document | Title & Focus Area | Key Architectural Responsibilities |
| :--- | :--- | :--- |
| **[00_SYSTEM_OVERVIEW_AND_ARCHITECTURE_BLUEPRINT.md](./00_SYSTEM_OVERVIEW_AND_ARCHITECTURE_BLUEPRINT.md)** | **Global Architecture Blueprint** | Executive summary, deployment-neutral operational requirements, component decomposition, end-to-end data pipelines, filesystem layouts, and core system invariants. |
| **[01_TELEGRAM_INGESTION_AND_DISPATCH.md](./01_TELEGRAM_INGESTION_AND_DISPATCH.md)** | **Telegram Ingestion & Dispatch** | Parsing 300+ real-world message patterns from `msg.md`, `/applyit` command grammar, multi-job disambiguation, attachment handling (.tex, .zip, .pdf), deduplication, and ephemeral message caching. |
| **[02_FIFO_QUEUE_AND_STATE_MACHINE.md](./02_FIFO_QUEUE_AND_STATE_MACHINE.md)** | **Sequential FIFO Queue & State Machine** | Strict FIFO single-worker semantics ($Concurrency=1$), SQLite WAL transaction model, atomic leases, canonical state machine, pause-on-wait invariant, and crash recovery. |
| **[03_EXECUTION_WORKER_AND_CLI_SESSION.md](./03_EXECUTION_WORKER_AND_CLI_SESSION.md)** | **Execution Worker & CLI Session** | `antigravity-cli` session adapter contract, workspace sandboxing, tailored system prompt synthesis, stdout stream parser, timeout watchdogs, and orphan process prevention. |
| **[04_AGENTIC_SKILLS_ORCHESTRATION.md](./04_AGENTIC_SKILLS_ORCHESTRATION.md)** | **Local Agentic Skills Orchestration** | Integration specifications for `agenticleaf` (LaTeX/compiler), `browser-daemon` (CDP tab isolation), and `google-forms` (schema mapping & prompt-injection defense). |
| **[05_HUMAN_IN_THE_LOOP_AND_SOLVER_ROUTING.md](./05_HUMAN_IN_THE_LOOP_AND_SOLVER_ROUTING.md)** | **Human-in-the-Loop & Solver Routing** | Solver Bot and private Solver Telegram Group design, verification checkpoint cards, command protocol (`/done`, `/rejected`, `/resolve`), RBAC, and queue mutex enforcement. |
| **[06_DATA_INGESTION_SCHEMAS_AND_RECONCILIATION.md](./06_DATA_INGESTION_SCHEMAS_AND_RECONCILIATION.md)** | **Data Schemas & Reconciliation** | Formal JSON schemas (Job, Candidate, Instructions, Manifest), source precedence hierarchy, confidence scoring, multi-job regex segmentation, and factual integrity guardrails. |
| **[07_EDGE_CASE_AND_EXCEPTION_MATRIX.md](./07_EDGE_CASE_AND_EXCEPTION_MATRIX.md)** | **Edge-Case & Exception Matrix** | Exhaustive 26+ failure scenario matrix across Ingestion, Queue, Parsing, Browser, Agent, and Human domains, detailing detection, automated response, recovery, and test traceability. |
| **[08_LOGGING_ARTIFACT_ARCHIVING_AND_AUDIT.md](./08_LOGGING_ARTIFACT_ARCHIVING_AND_AUDIT.md)** | **Logging & Artifact Archiving** | Final `.zip` package specification in `${JOBAUTOM_ARCHIVE_DIR}/`, `JD.md`, `resume.pdf`, screenshots, cryptographic `manifest.json`, sensitive data scrubbing, and atomic archive generation. |
| **[09_SECURITY_THREAT_MODEL_AND_PRIVACY.md](./09_SECURITY_THREAT_MODEL_AND_PRIVACY.md)** | **Security, Threat Model & Privacy** | STRIDE threat model, 4 trust boundaries, prompt-injection defense layers, credential isolation, candidate PII masking, process sandboxing, and external data flows. |
| **[10_UX_INTERACTION_FRAMEWORK_AND_RUNBOOKS.md](./10_UX_INTERACTION_FRAMEWORK_AND_RUNBOOKS.md)** | **UX Framework & Operational Runbooks** | Dual-channel UI design, Telegram message templates, inline approval keyboards, operator CLI (`jobautom`), operational runbooks, and capability-based telemetry integration. |

---

## 2. Architecture Decision Records (ADRs) Master Index

| ADR ID | Decision Title | Status | Primary Rationale & Architectural Impact |
| :--- | :--- | :--- | :--- |
| **ADR-001** | Embedded SQLite with WAL Mode for Queue Engine | **Accepted** | Provides ACID transactional consistency and deterministic FIFO ordering without the operational overhead of external database servers. |
| **ADR-002** | Strict Monolithic FIFO Execution ($Concurrency = 1$) | **Accepted** | Fundamental product decision: eliminates race conditions, ensures human-in-the-loop attention is focused, and prevents third-party form/ATS rate-limiting. |
| **ADR-003** | `antigravity-cli` Agent Session Adapter | **Accepted** | Decouples the worker daemon from specific CLI flags and execution paths via a configurable `AgySessionAdapter` interface. |
| **ADR-004** | Shared Browser Daemon via CDP Attachment | **Accepted** | Reuses a configured shared Chromium instance via CDP target tab isolation; strictly forbids spawning unmanaged duplicate browser processes. |
| **ADR-005** | Dual-Channel Telegram Topology (Ingestion vs. Solver) | **Accepted** | Isolates public/semi-public job triggers from sensitive administrative governance, candidate PII, and irreversible approval controls. |
| **ADR-006** | In-Place Progress Card Updates (`editMessageText`) | **Accepted** | Prevents chat noise and notification fatigue in Telegram groups by dynamically mutating a single progress ticket message. |
| **ADR-007** | Non-Negotiable Human Checkpoint Before Submission | **Accepted** | Guarantees that no form submission or email dispatch can execute autonomously without full-page visual proof and human admin approval. |
| **ADR-008** | Atomic Immutable Archiving to Configurable Archive Directory | **Accepted** | Encapsulates all job artifacts, tailored resumes, and cryptographic audit manifests into an immutable ZIP in `${JOBAUTOM_ARCHIVE_DIR}` before the queue lock is released. |
| **ADR-009** | Precedence-Driven Factual Integrity Guardrails | **Accepted** | Enforces that candidate factual credentials (degrees, employment history) are immutable; forbids LLM hallucination to match job descriptions. |
| **ADR-010** | XML Delimiter Encapsulation for Prompt Injection Defense | **Accepted** | Neutralizes adversarial prompt-injection payloads in untrusted job descriptions and form labels by wrapping them in inert data containers. |
| **ADR-011** | Capability-Based Resource Telemetry Provider | **Accepted** | Interfaces with host telemetry via `ResourceTelemetryProvider`, applying configurable budgets and gracefully handling unavailable hardware sensors. |
| **ADR-012** | Configurable Ephemeral Archive Sharing Adapter | **Accepted** | Defines an optional, deployment-configured sharing adapter for inspecting compiled PDFs & archives without exposing the host filesystem. |

---

## 3. Service Topology & Integration Contracts

JobAutom defines clean service integration contracts configured through environment variables:

```
+---------------------------------------------------------------------------------------------------+
|                                  LOGICAL SERVICE INTEGRATION TOPOLOGY                             |
+---------------------------------------------------------------------------------------------------+

 ${RESOURCE_TELEMETRY_PROVIDER} <--- JobAutom Worker queries CPU, RAM, and optional hardware telemetry
 ${BROWSER_CDP_ENDPOINT}        <--- JobAutom Worker attaches via CDP for form automation & screenshots
 ${AGENTICLEAF_ENDPOINT}        <--- JobAutom Agent invokes MCP tools for LaTeX resume tailoring
 ${ARCHIVE_SHARING_ENDPOINT}    <--- Optional operator sharing adapter (deployment-configured)
 ${PROCESS_SUPERVISOR}          <--- Long-running daemon supervisor (systemd, PM2, container runtime, etc.)
```

---

## 4. Phase-by-Phase Implementation Roadmap

```mermaid
gantt
    title JobAutom Engineering Implementation Roadmap
    dateFormat  YYYY-MM-DD
    section Phase 1: Core Foundation
    SQLite WAL Schema & Migrations       :p1_1, 2026-12-01, 3d
    FIFO Queue Transaction Engine        :p1_2, after p1_1, 4d
    Candidate Profile Master Config     :p1_3, after p1_1, 2d

    section Phase 2: Ingestion & Gateway
    Telegram Ingestion Bot (grammY)     :p2_1, 2026-12-08, 4d
    Job Post Regex & Multi-Job Parser   :p2_2, after p2_1, 4d
    Attachment Vault & MIME Scanners    :p2_3, after p2_1, 3d

    section Phase 3: Worker & Agent
    Worker Daemon & Process Groups      :p3_1, 2026-12-17, 5d
    agy-cli Session Adapter & Prompts   :p3_2, after p3_1, 5d
    Stream Interceptor & Checkpoints    :p3_3, after p3_2, 3d

    section Phase 4: Skills & Governance
    agenticleaf MCP Integration         :p4_1, 2026-12-28, 4d
    browser-daemon CDP Tab Controller   :p4_2, after p4_1, 4d
    google-forms Injection Defense      :p4_3, after p4_2, 5d
    Solver Bot & Admin Approval Group   :p4_4, after p4_2, 4d

    section Phase 5: Archival & Hardening
    appliedData/ ZIP Packager & Hashes  :p5_1, 2027-01-12, 4d
    Security Scrubber & STRIDE Tests    :p5_2, after p5_1, 3d
    Operator CLI Dashboard (jobautom)   :p5_3, after p5_2, 3d
    End-to-End Synthetic Dry Runs       :p5_4, after p5_3, 4d
```

---

## 5. Pre-Implementation Quality & Acceptance Checklist

Before writing production application code, verify that the target environment satisfies these prerequisites:

- [x] **Architecture Specification Approved**: All 11 architectural documents in `architectureDocuments/` reviewed.
- [ ] **Deployment Profile Configured**: `DEPLOYMENT_PROFILE.template.md` completed and validated for the chosen host target.
- [ ] **Empirical Data Validated**: Regex patterns benchmarked against sample messages in `msg.md`.
- [ ] **Configured Services Verified**:
  - [ ] Shared browser daemon responding on configured `BROWSER_CDP_ENDPOINT`.
  - [ ] `agenticleaf` service responding on configured `AGENTICLEAF_ENDPOINT`.
  - [ ] Supported LaTeX compiler available in path or container.
  - [ ] `antigravity-cli` executable and verified at `ANTIGRAVITY_CLI_PATH`.
- [ ] **Telegram Bots Registered**:
  - [ ] Ingestion Bot Token acquired from `@BotFather`.
  - [ ] Solver Bot Token acquired from `@BotFather`.
  - [ ] Primary Group ID and Solver Group ID recorded in configuration.
  - [ ] Whitelist of authorized `ADMIN_USER_IDS` established.
- [ ] **Master Resumes Seeded**: Baseline LaTeX templates and assets populated in `${JOBAUTOM_RESUMES_DIR}`.
- [ ] **Candidate Profile Validated**: Factual credentials verified in `${JOBAUTOM_CONFIG_DIR}/candidate_profile.json`.
