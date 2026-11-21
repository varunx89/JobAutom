# JobAutom Architecture Documents

Welcome to the **JobAutom Architecture Specification Suite**.

This directory contains the complete, production-grade architectural design and UX framework for the **JobAutom** automated job application system, integrated with Telegram, an embedded SQLite FIFO queue, an isolated `antigravity-cli` execution worker, local agentic skills (`agenticleaf`, `browser-daemon`, `google-forms`), an authorized Solver human-in-the-loop review cockpit, and cryptographic artifact archiving in `JobAutom/appliedData/`.

## Master Documentation Suite

Please refer to the following documents for comprehensive technical specifications:

1. **[INDEX.md](file:///home/server/Programming/JobAutom/architectureDocuments/INDEX.md)** — **Master Index, ADR Catalog, Implementation Roadmap & Verification Checklist**
2. **[00_SYSTEM_OVERVIEW_AND_ARCHITECTURE_BLUEPRINT.md](file:///home/server/Programming/JobAutom/architectureDocuments/00_SYSTEM_OVERVIEW_AND_ARCHITECTURE_BLUEPRINT.md)** — System Overview, Constraints, High-Level Decomposition & Pipelines
3. **[01_TELEGRAM_INGESTION_AND_DISPATCH.md](file:///home/server/Programming/JobAutom/architectureDocuments/01_TELEGRAM_INGESTION_AND_DISPATCH.md)** — Telegram Bot Architecture, Message Selection, Parsing grounded in `msg.md`, Deduplication
4. **[02_FIFO_QUEUE_AND_STATE_MACHINE.md](file:///home/server/Programming/JobAutom/architectureDocuments/02_FIFO_QUEUE_AND_STATE_MACHINE.md)** — Strict FIFO Queue, SQLite WAL Persistence, Concurrency=1 Invariants, State Machines
5. **[03_EXECUTION_WORKER_AND_CLI_SESSION.md](file:///home/server/Programming/JobAutom/architectureDocuments/03_EXECUTION_WORKER_AND_CLI_SESSION.md)** — Worker Process Management, `antigravity-cli` Headless Sessions, Workspace Sandboxing, Watchdogs
6. **[04_AGENTIC_SKILLS_ORCHESTRATION.md](file:///home/server/Programming/JobAutom/architectureDocuments/04_AGENTIC_SKILLS_ORCHESTRATION.md)** — Skill Integration (`agenticleaf`, `browser-daemon`, `google-forms`), MCP Contracts, Fallback Trees
7. **[05_HUMAN_IN_THE_LOOP_AND_SOLVER_ROUTING.md](file:///home/server/Programming/JobAutom/architectureDocuments/05_HUMAN_IN_THE_LOOP_AND_SOLVER_ROUTING.md)** — Solver Telegram Bot & Group, Verification Checkpoints, Commands (`/done`, `/rejected`, `/resolve`), Queue Blocking
8. **[06_DATA_INGESTION_SCHEMAS_AND_RECONCILIATION.md](file:///home/server/Programming/JobAutom/architectureDocuments/06_DATA_INGESTION_SCHEMAS_AND_RECONCILIATION.md)** — Canonical JSON Schemas, Precedence Hierarchy, Reconciliation of `JD.md`, `Item_content.md`, `Remarks.md`
9. **[07_EDGE_CASE_AND_EXCEPTION_MATRIX.md](file:///home/server/Programming/JobAutom/architectureDocuments/07_EDGE_CASE_AND_EXCEPTION_MATRIX.md)** — Exhaustive 25+ Scenario Resilience Matrix with Detections, Responses, Recovery Paths & Audits
10. **[08_LOGGING_ARTIFACT_ARCHIVING_AND_AUDIT.md](file:///home/server/Programming/JobAutom/architectureDocuments/08_LOGGING_ARTIFACT_ARCHIVING_AND_AUDIT.md)** — Immutable Packaging to `appliedData/*.zip`, `manifest.json`, Checksums, PII Masking
11. **[09_SECURITY_THREAT_MODEL_AND_PRIVACY.md](file:///home/server/Programming/JobAutom/architectureDocuments/09_SECURITY_THREAT_MODEL_AND_PRIVACY.md)** — STRIDE Threat Model, Trust Boundaries, Prompt Injection Defenses, Credential Isolation
12. **[10_UX_INTERACTION_FRAMEWORK_AND_RUNBOOKS.md](file:///home/server/Programming/JobAutom/architectureDocuments/10_UX_INTERACTION_FRAMEWORK_AND_RUNBOOKS.md)** — Dual-Channel UX Design, Telegram Templates, Inline Controls, Operator CLI (`jobautom`), Runbooks
