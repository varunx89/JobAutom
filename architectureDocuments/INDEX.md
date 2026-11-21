# JobAutom Master Architecture Specification: Index & Blueprint

## 1. Document Suite Overview & Navigation

This master architectural specification defines the production-grade design for **JobAutom**, an autonomous, privacy-preserving, human-in-the-loop automated job application system integrated with Telegram and local agentic toolchains on ARM64 bare-metal Linux (`a7-server`).

### Architectural Document Suite
| Document | Title & Focus Area | Key Architectural Responsibilities |
| :--- | :--- | :--- |
| **[00_SYSTEM_OVERVIEW_AND_ARCHITECTURE_BLUEPRINT.md](file:///home/server/Programming/JobAutom/architectureDocuments/00_SYSTEM_OVERVIEW_AND_ARCHITECTURE_BLUEPRINT.md)** | **Global Architecture Blueprint** | Executive summary, hardware constraints, component decomposition, end-to-end data pipelines, filesystem layouts, and core system invariants. |
| **[01_TELEGRAM_INGESTION_AND_DISPATCH.md](file:///home/server/Programming/JobAutom/architectureDocuments/01_TELEGRAM_INGESTION_AND_DISPATCH.md)** | **Telegram Ingestion & Dispatch** | Parsing 300+ real-world message patterns from `msg.md`, `/applyit` command grammar, multi-job disambiguation, attachment handling (.tex, .zip, .pdf), deduplication, and ephemeral message caching. |
| **[02_FIFO_QUEUE_AND_STATE_MACHINE.md](file:///home/server/Programming/JobAutom/architectureDocuments/02_FIFO_QUEUE_AND_STATE_MACHINE.md)** | **Sequential FIFO Queue & State Machine** | Strict FIFO single-worker semantics ($Concurrency=1$), SQLite WAL transaction model, atomic leases, comprehensive state machine, pause-on-wait invariant, and crash recovery. |
| **[03_EXECUTION_WORKER_AND_CLI_SESSION.md](file:///home/server/Programming/JobAutom/architectureDocuments/03_EXECUTION_WORKER_AND_CLI_SESSION.md)** | **Execution Worker & CLI Session** | `antigravity-cli` headless subprocess lifecycle, workspace sandboxing, tailored system prompt synthesis, stdout stream parser, timeout watchdogs, and orphan process prevention. |
| **[04_AGENTIC_SKILLS_ORCHESTRATION.md](file:///home/server/Programming/JobAutom/architectureDocuments/04_AGENTIC_SKILLS_ORCHESTRATION.md)** | **Local Agentic Skills Orchestration** | Integration specifications for `agenticleaf` (LaTeX/Tectonic), `browser-daemon` (CDP 9222 tab isolation), and `google-forms` (schema mapping & prompt-injection defense). |
| **[05_HUMAN_IN_THE_LOOP_AND_SOLVER_ROUTING.md](file:///home/server/Programming/JobAutom/architectureDocuments/05_HUMAN_IN_THE_LOOP_AND_SOLVER_ROUTING.md)** | **Human-in-the-Loop & Solver Routing** | Solver Bot and private Solver Telegram Group design, verification checkpoint cards, command protocol (`/done`, `/rejected`, `/resolve`), RBAC, and queue mutex enforcement. |
| **[06_DATA_INGESTION_SCHEMAS_AND_RECONCILIATION.md](file:///home/server/Programming/JobAutom/architectureDocuments/06_DATA_INGESTION_SCHEMAS_AND_RECONCILIATION.md)** | **Data Schemas & Reconciliation** | Formal JSON schemas (Job, Candidate, Instructions, Manifest), source precedence hierarchy, confidence scoring, multi-job regex segmentation, and factual integrity guardrails. |
| **[07_EDGE_CASE_AND_EXCEPTION_MATRIX.md](file:///home/server/Programming/JobAutom/architectureDocuments/07_EDGE_CASE_AND_EXCEPTION_MATRIX.md)** | **Edge-Case & Exception Matrix** | Exhaustive 25+ failure scenario matrix across Ingestion, Queue, Parsing, Browser, Agent, and Human domains, detailing detection, automated response, recovery, and audit trails. |
| **[08_LOGGING_ARTIFACT_ARCHIVING_AND_AUDIT.md](file:///home/server/Programming/JobAutom/architectureDocuments/08_LOGGING_ARTIFACT_ARCHIVING_AND_AUDIT.md)** | **Logging & Artifact Archiving** | Final `.zip` package specification in `appliedData/`, `JD.md`, `resume.pdf`, screenshots, cryptographic `manifest.json`, sensitive data scrubbing, and atomic archive generation. |
| **[09_SECURITY_THREAT_MODEL_AND_PRIVACY.md](file:///home/server/Programming/JobAutom/architectureDocuments/09_SECURITY_THREAT_MODEL_AND_PRIVACY.md)** | **Security, Threat Model & Privacy** | STRIDE threat model, 4 trust boundaries, prompt-injection defense layers, credential isolation, candidate PII masking, and POSIX process group sandboxing. |
| **[10_UX_INTERACTION_FRAMEWORK_AND_RUNBOOKS.md](file:///home/server/Programming/JobAutom/architectureDocuments/10_UX_INTERACTION_FRAMEWORK_AND_RUNBOOKS.md)** | **UX Framework & Operational Runbooks** | Dual-channel UI design, Telegram message templates, inline approval keyboards, operator CLI (`jobautom`), operational runbooks, and telemetry integration with `server-monitor`. |

---

## 2. Architecture Decision Records (ADRs) Master Index

| ADR ID | Decision Title | Status | Primary Rationale & Architectural Impact |
| :--- | :--- | :--- | :--- |
| **ADR-001** | Embedded SQLite with WAL Mode for Queue Engine | **Accepted** | Provides ACID transactional consistency and deterministic FIFO ordering without the memory overhead of external Redis or Postgres servers. |
| **ADR-002** | Strict Monolithic FIFO Execution ($Concurrency = 1$) | **Accepted** | Eliminates race conditions, respects the host's 5.6GB RAM constraint, and prevents external ATS/Google Forms rate-limiting blocks. |
| **ADR-003** | Local `antigravity-cli` Headless Subprocess Agent | **Accepted** | Leverages pre-configured local agentic skills, native MCP connectors, and authenticated model routing directly on the host machine. |
| **ADR-004** | Shared Chromium Daemon via CDP Port 9222 Attachment | **Accepted** | Reuses the existing managed browser instance; forbids spawning duplicate browser processes, conserving ~400MB RAM per task. |
| **ADR-005** | Dual-Channel Telegram Topology (Ingestion vs. Solver) | **Accepted** | Isolates public/semi-public job triggers from sensitive administrative governance, candidate PII, and irreversible approval controls. |
| **ADR-006** | In-Place Progress Card Updates (`editMessageText`) | **Accepted** | Prevents chat noise and notification fatigue in Telegram groups by dynamically mutating a single progress ticket message. |
| **ADR-007** | Non-Negotiable Human Checkpoint Before Submission | **Accepted** | Guarantees that no form submission or email dispatch can execute autonomously without full-page visual proof and human admin approval. |
| **ADR-008** | Atomic Immutable Archiving to `appliedData/*.zip` | **Accepted** | Encapsulates all job artifacts, tailored resumes, and cryptographic audit manifests into an immutable ZIP before the queue lock is released. |
| **ADR-009** | Precedence-Driven Factual Integrity Guardrails | **Accepted** | Enforces that candidate factual credentials (degrees, employment history) are immutable; forbids LLM hallucination to match job descriptions. |
| **ADR-010** | XML Delimiter Encapsulation for Prompt Injection Defense | **Accepted** | Neutralizes adversarial prompt-injection payloads in untrusted job descriptions and form labels by wrapping them in inert data containers. |
| **ADR-011** | Telemetry-Guided Thermal & Memory Guardrails | **Accepted** | Queries local `server-monitor` (Port 8080) to pause or defer task execution if CPU temperature $>60^\circ\text{C}$ or free RAM $<600\text{MB}$. |
| **ADR-012** | Ephemeral File Sharing via Local QuickShare (Port 8000) | **Accepted** | Allows secure, 10-minute PIN-based inspection of generated resumes and archives via `share.hellum.dev` without exposing host filesystem access. |

---

## 3. Host System Service Inventory & Topology

The JobAutom system integrates natively into the existing PM2 services on `a7-server`:

```
+---------------------------------------------------------------------------------------------------+
|                                  LOCAL HOST SERVICE INTEGRATION                                    |
+---------------------------------------------------------------------------------------------------+

 Port 8080: server-monitor  <--- JobAutom Worker queries real-time CPU, RAM, and thermals
 Port 9222: browser-daemon  <--- JobAutom Worker attaches via CDP for form automation & screenshots
 Port 3013: agenticleaf     <--- JobAutom Agent invokes native MCP tools for LaTeX resume tailoring
 Port 8000: quickshare      <--- JobAutom Operator shares compiled PDFs & archives via 6-digit PINs
 PM2 Process: jobautom-worker (NEW) <--- Persistent daemon managing the FIFO queue and agy-cli sessions
```

---

## 4. Phase-by-Phase Implementation Roadmap

The architecture is fully documented and implementation-ready. An engineering team executing this blueprint can follow this 5-phase plan:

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
    agy-cli Headless Runner & Prompts   :p3_2, after p3_1, 5d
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

- [x] **Architecture Specification Approved**: All 11 architectural documents in `/JobAutom/architectureDocuments/` reviewed.
- [ ] **Empirical Data Validated**: Regex patterns benchmarked against all 300 messages in `/JobAutom/msg.md`.
- [ ] **Local Daemons Verified**:
  - [ ] `browser-daemon` responding on `http://127.0.0.1:9222/json/version`.
  - [ ] `agenticleaf` responding on `http://127.0.0.1:3013`.
  - [ ] `server-monitor` responding on `http://127.0.0.1:8080/api/status`.
  - [ ] `tectonic` binary executable at `/home/server/.local/bin/tectonic`.
- [ ] **Telegram Bots Registered**:
  - [ ] Ingestion Bot Token acquired from `@BotFather`.
  - [ ] Solver Bot Token acquired from `@BotFather`.
  - [ ] Primary Group ID and Solver Group ID recorded in system config.
  - [ ] Whitelist of authorized `ADMIN_USER_IDS` established.
- [ ] **Master Resumes Seeded**: Baseline LaTeX templates and assets populated in `/JobAutom/master_resumes/`.
- [ ] **Candidate Profile Validated**: Factual credentials verified in `/JobAutom/config/candidate_profile.json`.
