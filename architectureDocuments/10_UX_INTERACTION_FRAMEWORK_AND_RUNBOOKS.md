# 10. UX Interaction Framework & Operational Runbooks

## 1. UX Design Philosophy: Low Friction & High Visibility

The **JobAutom User Experience (UX)** is designed around two distinct user personas operating under distinct operational contexts:

1. **The Job Applicant (Primary Telegram Group)**: Needs zero-friction interaction, instant confirmation, clear queue visibility, and real-time progress without spam or complex command syntax.
2. **The Human Solver / Operator (Solver Telegram Group)**: Needs high-information-density cards, visual-first proof of state, rapid decision-making controls (inline buttons and simple command shortcuts), and unambiguous error diagnostics.

```
+---------------------------------------------------------------------------------------------------+
|                                       DUAL-CHANNEL UX TAXONOMY                                    |
+---------------------------------------------------------------------------------------------------+

 PRIMARY GROUP (Applicant View)                       SOLVER GROUP (Admin View)
 ------------------------------                       -------------------------
 [Job Posting in Group]                               [High-Resolution Fullpage Screenshot]
         |                                                    |
 User replies: `/applyit`                             [Structured Checkpoint Card]
         |                                            • Ticket: #JOB-1042
 [Ticket Confirmation Card]                           • Company: Blinkit | Role: Data Analyst
 • Ticket: #JOB-1042                                  • Mapped Fields: 9/9 Validated
 • Queue Pos: 2 (Wait: ~15m)                          • Warnings: 0
         |                                                    |
 [Live In-Place Progress Card]                        Inline Decision Controls:
 • "Analyzing JD..."                                  [ ✅ Approve (/done) ]
 • "Tailoring LaTeX resume..."                        [ ❌ Reject (/rejected) ]
 • "Inspecting form via browser..."                   [ ✏️ Resolve (/resolve) ]
         |                                                    |
 [Final Completion Announcement]                      Admin taps [ Approve ] -> Submits & Archives
 • "🎉 Application Submitted!"
```

---

## 2. Primary Telegram Group UX & Templates

### 2.1 In-Place Message Updating (Anti-Spam Discipline)
To prevent cluttering the job group, the bot sends **a single confirmation message** when `/applyit` is invoked, and updates this message in-place via Telegram's `editMessageText` API as the job progresses through its pipeline stages.

### 2.2 Template: Queue Ticket Confirmation
```text
🎫 APPLICATION ENQUEUED
--------------------------------------------------
Ticket ID: #JOB-1042
Target: Blinkit (Eternal) — Data Analyst
Channel: Google Forms

📊 Queue Status:
• Your Position: #2 in queue
• Active Job: #JOB-1041 (In Progress...)
• Estimated Start Time: ~12 minutes

💡 Tip: You can cancel anytime before execution starts 
by replying `/cancel #JOB-1042`.
--------------------------------------------------
```

### 2.3 Template: Live In-Progress Card (Progressively Updated)
```text
⚙️ APPLICATION IN PROGRESS: #JOB-1042
--------------------------------------------------
Company: Blinkit | Role: Data Analyst

Current Step: [3/5] Inspecting & Filling Form
[■■■■■■■■■■■■□□□□□□□□] 60%

• [✓] Job Description Analyzed & Normalized
• [✓] LaTeX Resume Tailored via agenticleaf
• [▶] Form Fields Mapped via browser-daemon
• [ ] Pre-Submission Checkpoint Verification
• [ ] Final Submission & Archival

Status: Form fields filled. Preparing verification snapshot...
--------------------------------------------------
```

### 2.4 Template: Completion Receipt
```text
🎉 APPLICATION SUBMITTED SUCCESSFULLY!
--------------------------------------------------
Ticket ID: #JOB-1042
Company: Blinkit | Role: Data Analyst
Submitted At: 2026-11-21 03:52 AM IST

📁 Archival Record:
• Archive Package: `2026-11-21_Blinkit_Data_Analyst_a1f9e83d.zip`
• Verified Checksum: `sha256:8f7e6d5c4b...`
• Tailored Resume: Attached below [1 Page PDF]

Queue Status: Dequeuing next job (#JOB-1043)...
--------------------------------------------------
```

---

## 3. Solver Group UX: The Administrative Verification Cockpit

### 3.1 Verification Card & Inline Keyboard
The Solver Bot sends a multi-media payload consisting of a full-page photo followed immediately by an actionable control card:

```text
================================================================================
📸 PRE-SUBMISSION VERIFICATION: #JOB-1042
================================================================================
🏢 Target: Blinkit (Eternal) — Data Analyst
🔗 Link: https://docs.google.com/forms/d/e/.../viewform
📄 Resume Used: DataAnalyst_Tailored_v2.pdf (1-page clean compile)

📋 AUDITED FORM VALUES:
• Legal Name: Varun Sharma
• Contact: varun@example.com | +91 9876543210
• Graduation Batch: 2025 (Matched post criteria: 2024/2025/2026)
• Experience: 1.5 Years in Data Analytics & SQL
• Location Preference: Gurgaon (Willing to relocate: Yes)
• Notice Period: Immediate (0 days)
• Resume File: Successfully attached to form input

⚠️ INTEGRITY & QUALITY CHECKS:
• Factual Profile Match: 100% Verified
• Delimiter / Injection Scan: Clean (0 warnings)
• Visual Rendering: All required questions answered

👉 DECISION REQUIRED (Queue is paused):
================================================================================
```
*Inline Keyboard Buttons Attached to Telegram Message:*
```
[ ✅ Authorize Submission (/done) ]   [ ❌ Reject (/rejected) ]
[ ✏️ Request Changes (/resolve) ]     [ 🔍 Inspect Debug Log ]
```

---

## 4. Operator CLI Dashboard (`jobautom`)

In addition to Telegram controls, system operators have access to a clean command-line utility for inspection and maintenance:

```text
$ jobautom status

================================================================================
                     JOBAUTOM ENGINE STATUS: ACTIVE
================================================================================
Host Target: Configured Host Environment
System Health: CPU: Bounded | Memory: Healthy | Telemetry: Available
Worker Daemon: ONLINE (Supervisor: Active)
CDP Browser: CONNECTED (Configured CDP Endpoint, Active Tabs: 1)
agenticleaf: READY (Configured Endpoint, Compiler OK)
--------------------------------------------------------------------------------
QUEUE STATE: LOCKED (Active Job Running)
  • Active Job: #JOB-1042 (Blinkit - Data Analyst)
    Status: PAUSED_WAITING_VERIFICATION (Elapsed: 4m 12s)
    Waiting On: Human Approval in Solver Telegram Group
  • Pending in Queue: 3 applications
    1. #JOB-1043: RTX — Trainee AI/ML (Enqueued: 18m ago)
    2. #JOB-1044: Moglix — Software Engineer (Enqueued: 8m ago)
    3. #JOB-1045: Bounce Daily — Product Intern (Enqueued: 2m ago)
================================================================================
```

### CLI Command Reference
* `jobautom status` — Prints real-time system health, queue status, and active job details.
* `jobautom queue` — Lists all pending, executing, and completed jobs with timestamps.
* `jobautom inspect <uuid>` — Dumps full JSON metadata, field mappings, and stdout logs for a job.
* `jobautom pause` — Sets queue to paused state; stops worker from dequeuing new jobs after active finishes.
* `jobautom resume` — Unpauses queue; worker resumes standard FIFO dequeuing.
* `jobautom force-unlock` — Emergency command: aborts stuck active job and releases the global queue lock.
* `jobautom catalog rebuild` — Rebuilds `applied_index.json` from the authoritative SQLite database.

---

## 5. Operational Runbooks for System Administrators

### Runbook 1: System Boot & Health Verification
1. **Objective**: Confirm all underlying services and JobAutom daemons are operational after host reboot.
2. **Procedure**:
   ```bash
   # 1. Verify process supervisor status (example using configured supervisor)
   jobautom status

   # 2. Verify shared browser daemon connectivity
   curl -s "${BROWSER_CDP_ENDPOINT}/json/version"

   # 3. Check JobAutom queue state
   jobautom queue
   ```

### Runbook 2: Recovering from a Stuck or Zombie Session
1. **Symptom**: A job has been executing for longer than the session timeout without reaching a checkpoint, or the worker crashed.
2. **Procedure**:
   ```bash
   # 1. Inspect active session logs
   jobautom inspect active --tail 50

   # 2. Terminate the stuck subprocess cleanly
   jobautom force-unlock --reason "Session timeout; manual operator intervention"

   # 3. Verify queue advances to next pending item
   jobautom status
   ```

### Runbook 3: Managing Resource & Telemetry Alerts
1. **Symptom**: Memory or thermal threshold alert received.
2. **Procedure**:
   ```bash
   # 1. Pause queue temporarily to prevent starting new jobs
   jobautom pause

   # 2. Inspect host telemetry
   jobautom status

   # 3. If thermal sensors are supported and high temp detected, allow cooldown.
   #    If thermal sensors are unsupported, check host CPU utilization.
   # 4. Resume queue processing once normalized
   jobautom resume
   ```

### Runbook 4: Database Maintenance & WAL Checkpointing
1. **Objective**: Optimize SQLite Write-Ahead Log performance and prune aged audit logs.
2. **Procedure**:
   ```bash
   # 1. Run SQLite WAL checkpoint
   sqlite3 "${JOBAUTOM_DATA_DIR}/queue.db" "PRAGMA wal_checkpoint(TRUNCATE);"

   # 2. Rebuild search catalog if needed
   jobautom catalog rebuild
   ```

### Runbook 5: Offloading Archived Packages via Configured Sharing Adapter
1. **Objective**: Share or export a completed `.zip` archive.
2. **Procedure**:
   ```bash
   # 1. Locate target archive
   ls -la "${JOBAUTOM_ARCHIVE_DIR}/"

   # 2. Export via configured sharing provider or secure transfer
   jobautom archive export --job-id <job_uuid>
   ```
