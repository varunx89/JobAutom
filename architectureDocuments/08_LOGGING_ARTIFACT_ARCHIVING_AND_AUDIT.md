# 08. Logging, Artifact Archiving & Audit Specification

## 1. Archival Objectives & Invariants

The **Logging, Artifact Archiving & Audit Subsystem** guarantees the permanent, immutable preservation of proof-of-application for every job processed by JobAutom. 

### Mandatory Archival Invariants:
1. **Single Immutable ZIP Archive**: For every application marked as `COMPLETED`, the system must assemble and compress all associated assets into a single `.zip` file stored in the configured archive directory (`${JOBAUTOM_ARCHIVE_DIR}/`).
2. **Cryptographic Manifest & Tamper Verification**: Every archive must contain an audit `manifest.json` detailing timestamps, operator identity, source URLs, and cryptographic SHA-256 hashes of every enclosed file. Digital signatures are supported as an optional deployment-configured capability.
3. **Queue Release Precondition**: The active job record in SQLite cannot be updated to `COMPLETED`, nor can the global queue lock be released, until the archive `.zip` is verified on disk and its SHA-256 checksum matches the manifest.
4. **Idempotent Archiving**: If the archiving process is interrupted or re-run, it will overwrite any incomplete temporary archive cleanly without generating orphaned or partially written files.

```
+---------------------------------------------------------------------------------------------------+
|                                  ARTIFACT ARCHIVING PIPELINE                                      |
+---------------------------------------------------------------------------------------------------+

 [Admin Grants Authorization: /done]
               |
               v
 [Execution Verification & Receipt Capture]
               |
               v
 [Workspace Asset Harvest] (${JOBAUTOM_WORKSPACE_ROOT}/<job_uuid>/)
   |-- input/job_metadata.json
   |-- artifacts/JD.md (Extracted Job Description & Background)
   |-- working/resume.pdf (Final Tailored Resume)
   |-- working/resume.tex (LaTeX Source, if generated)
   |-- artifacts/verification_fullpage.png (Pre-Submission Proof)
   |-- artifacts/submission_receipt.png (Post-Submission Receipt)
   |-- artifacts/pre_submission_summary.json (Field Value Audit)
   `-- logs/session_output.log (Subprocess stdout & stderr)
               |
               v
 [PII & Secret Scrubber]
   (Redact sensitive session tokens, cookie headers, internal keys)
               |
               v
 [Manifest Synthesis] -> Assembly of `manifest.json`
   (Compute SHA-256 for each harvested asset)
               |
               v
 [Deflate Stream Compression]
   Target: ${JOBAUTOM_ARCHIVE_DIR}/<YYYY-MM-DD>_<Company>_<Role>_<job_id>.zip.tmp
               |
               v
 [Integrity Verification & Atomic Rename]
   - Compute SHA-256 of final .zip
   - Rename .tmp to .zip (Atomic POSIX operation)
   - Record in SQLite `queue_jobs.archive_sha256`
               |
               v
 [Queue Lock Release & Ephemeral Workspace Pruning]
```

---

## 2. Archive Directory Layout & Naming Conventions

All permanent archives reside inside the configurable directory `${JOBAUTOM_ARCHIVE_DIR}/` (defaulting to `appliedData/` relative to project root):

### 2.1 File Naming Standard
```text
${JOBAUTOM_ARCHIVE_DIR}/<YYYY-MM-DD>_<SanitizedCompany>_<SanitizedRole>_<ShortJobUUID>.zip
```
* **Date**: ISO 8601 creation date (`2026-11-21`).
* **Sanitized Company**: Alphanumeric string with spaces replaced by underscores (e.g. `Blinkit`).
* **Sanitized Role**: Alphanumeric string with spaces replaced by underscores (e.g. `Data_Analyst`).
* **Short Job UUID**: First 8 characters of the canonical job UUID (e.g. `a1f9e83d`).
* **Example**: `2026-11-21_Blinkit_Data_Analyst_a1f9e83d.zip`.

### 2.2 Internal ZIP Structure
When unzipped, every archive unpacks into a standardized, human-readable directory structure:

```text
2026-11-21_Blinkit_Data_Analyst_a1f9e83d/
|-- manifest.json                    # Cryptographic audit manifest & metadata
|-- JD.md                            # Complete extracted JD, role details & company research
|-- resume.pdf                       # Final compiled/tailored PDF submitted to employer
|-- resume_source/                   # LaTeX source files (if resume was tailored)
|   |-- main.tex
|   `-- custom_cv.cls
|-- screenshots/                     # Visual evidence artifacts
|   |-- 01_pre_submission_fullpage.png
|   `-- 02_post_submission_receipt.png
|-- data/                            # Machine-readable input and output dumps
|   |-- job_metadata.json            # Parsed job post from Telegram
|   |-- pre_submission_summary.json  # Form fields and mapped candidate answers
|   `-- user_instructions.md         # Custom candidate notes from /applyit
`-- logs/                            # Execution logs
    |-- session_output.log           # Full stdout & stderr of agy-cli session
    `-- event_trace.jsonl            # Chronological state transition event stream
```

### 2.3 Diagnostic Evidence Packages for Aborted Sessions
If an application is `REJECTED`, times out, or fails fatally, diagnostic evidence is packaged separately to avoid polluting the successful application catalog:
```text
${JOBAUTOM_ARCHIVE_DIR}/aborted/<YYYY-MM-DD>_<Company>_<Role>_<ShortJobUUID>_evidence.zip
```

---

## 3. Mandatory Audit Manifest Specification (`manifest.json`)

The `manifest.json` file embedded at the root of every archive provides non-repudiation, tamper-evidence, and complete provenance tracking:

```json
{
  "$schema": "https://json-schema.org/jobautom/v1/manifest.json",
  "archive_version": "1.0.0",
  "job_uuid": "a1f9e83d-4c2b-4e89-91a0-8123456789ab",
  "created_at": "2026-11-21T03:45:12.823Z",
  "completed_at": "2026-11-21T03:52:45.104Z",
  "processing_duration_seconds": 452.28,
  
  "job_details": {
    "company_name": "Blinkit (Eternal)",
    "role_title": "Data Analyst",
    "location": "Gurgaon",
    "compensation": "₹50,000 - ₹80,000/month",
    "application_url": "https://docs.google.com/forms/d/e/1FAIpQLSdY6Nk6y9g1z5JZpO-275Nos0kcpvJ6aigrxk25j9z4YG9BvA/viewform",
    "channel_type": "GOOGLE_FORM"
  },
  
  "provenance": {
    "telegram_source_chat_id": -1001234567890,
    "telegram_source_message_id": 1355,
    "applicant_user_id": 987654321,
    "applicant_username": "varun_candidate",
    "trigger_command": "/applyit --role 'Data Analyst' -- Emphasize SQL and cohort analysis."
  },
  
  "governance_and_approval": {
    "solver_chat_id": -1009876543210,
    "solver_message_id": 4821,
    "authorization_timestamp": "2026-11-21T03:51:30.000Z",
    "authorized_by_admin_id": 11223344,
    "authorized_by_admin_username": "lead_architect_admin",
    "approval_command": "/done",
    "admin_notes": "Verified full-page screenshot. Resume looks clean.",
    "submission_confirmed_at": "2026-11-21T03:52:10.000Z"
  },
  
  "execution_environment": {
    "host_machine_model": "${HOST_MACHINE_MODEL}",
    "kernel": "${HOST_KERNEL_VERSION}",
    "cli_adapter": "${AGY_LAUNCH_ADAPTER}",
    "selected_model": "inherit",
    "skills_invoked": [
      { "name": "agenticleaf", "action": "tailor_and_compile", "duration_sec": 42.1 },
      { "name": "google-forms", "action": "inspect_map_fill", "duration_sec": 118.5 },
      { "name": "browser-daemon", "action": "capture_fullpage", "duration_sec": 12.3 }
    ]
  },
  
  "file_integrity_hashes": {
    "JD.md": "sha256:4a8b1c3d9e0f2a4b6c8d0e1f3a5b7c9d1e3f5a7b9c1d3e5f7a9b1c3d5e7f9a1b",
    "resume.pdf": "sha256:8f7e6d5c4b3a2f1e0d9c8b7a6f5e4d3c2b1a0f9e8d7c6b5a4f3e2d1c0b9a8f7e",
    "screenshots/01_pre_submission_fullpage.png": "sha256:1a2b3c4d5e6f7a8b9c0d1e2f3a4b5c6d7e8f9a0b1c2d3e4f5a6b7c8d9e0f1a2b",
    "screenshots/02_post_submission_receipt.png": "sha256:9f8e7d6c5b4a3f2e1d0c9b8a7f6e5d4c3b2a1f0e9d8c7b6a5f4e3d2c1b0a9f8e",
    "data/pre_submission_summary.json": "sha256:3d2c1b0a9f8e7d6c5b4a3f2e1d0c9b8a7f6e5d4c3b2a1f0e9d8c7b6a5f4e3d2c",
    "logs/session_output.log": "sha256:5e4d3c2b1a0f9e8d7c6b5a4f3e2d1c0b9a8f7e6d5c4b3a2f1e0d9c8b7a6f5e4d"
  }
}
```

---

## 4. Sensitive Data Masking & PII Protection

To protect candidate privacy and prevent credential leakage:
1. **Secret Scrubbing**: Before compressing logs, the archival worker passes all text through a regex scrubber that replaces known authorization tokens, cookie headers, and private keys with `[REDACTED_SECRET]`.
2. **Exclusion of System Temp Files**: Dotfiles, internal CLI sqlite databases, socket files, and OS metadata files are excluded from the archive bundle.
3. **Restricted File Permissions**: Archive files are written with POSIX permissions `chmod 600`, readable exclusively by the configured worker execution user.

---

## 5. Failure Recovery & Atomic Archiving

If an error occurs while writing or compressing the archive (e.g. storage partition exhaustion):

```mermaid
sequenceDiagram
    autonumber
    participant Worker as Execution Worker
    participant Archiver as Archival Subsystem
    participant Disk as Archive Storage
    participant DB as SQLite State Store
    participant Solver as Solver Telegram Group

    Worker->>Archiver: Trigger Archiving for #JOB-1042
    Archiver->>Disk: Stream archive to `${JOBAUTOM_ARCHIVE_DIR}/<name>.zip.tmp`
    
    alt Disk Write Fails (Storage Full)
        Disk-->>Archiver: I/O Error: Storage Exhausted
        Archiver->>Solver: ⚠️ CRITICAL: Archival failed (Storage Full). Queue HELD.
        Note over DB: State remains `ARCHIVING`. Queue lock is NOT released.
        Note over Worker: Workspace is PRESERVED intact.
    else Archive Successfully Written
        Disk-->>Archiver: Write Complete
        Archiver->>Archiver: Compute SHA-256 Checksum of `.tmp`
        Archiver->>Disk: Atomic Rename: `.tmp` -> `.zip`
        Archiver->>DB: UPDATE queue_jobs SET status = 'COMPLETED', archive_sha256 = :hash
        Archiver->>Worker: Signal Success
        Worker->>Disk: Prune Ephemeral Workspace
        Worker->>DB: Release Global Queue Lock
    end
```

---

## 6. Retention, Indexing & Authoritative Catalog Rebuild

1. **Authoritative State Record**: The SQLite database (`queue.db`) is the **single authoritative source of truth** for all application records, statuses, and archive checksums.
2. **Searchable Catalog (`applied_index.json`)**:
   - For fast offline querying, a convenience catalog file is maintained at `${JOBAUTOM_ARCHIVE_DIR}/applied_index.json`.
   - **Rebuild Semantic**: If `applied_index.json` is deleted, corrupted, or inconsistent with disk, it can be completely regenerated by running `jobautom catalog rebuild`, which queries `queue_jobs WHERE status = 'COMPLETED'` and verifies disk checksums.
3. **Storage Retention**: Configurable disk ceiling. When total archive storage reaches the deployment threshold (e.g. 90% capacity), maintenance alerts notify the Solver Group to offload archives via the configured sharing adapter.
