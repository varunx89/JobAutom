# 05. Human-in-the-Loop & "Solver" Routing Specification

## 1. Subsystem Architecture & Philosophy

The **Human-in-the-Loop (HITL) Subsystem** acts as the authoritative governance layer of the JobAutom platform. It connects the autonomous worker engine to an authorized **Solver Telegram Group** via a dedicated **Solver Bot Service**. 

The core philosophy of this subsystem is **Deterministic Human Authority**: no irreversible action (submitting an application form, dispatching an official email to a recruiter, or signing up on an ATS) may execute without explicit verification evidence and human sign-off. Furthermore, the subsystem strictly enforces the **Queue Blocking Invariant**—the execution pipeline halts and holds the global queue lock until the active task receives an authorized terminal resolution.

```
+---------------------------------------------------------------------------------------------------+
|                                 SOLVER ROUTING & HUMAN APPROVAL FLOW                              |
+---------------------------------------------------------------------------------------------------+

 [antigravity-cli Active Session]
          |
          | Reaches Pre-Submission State
          v
 [Verification Checkpoint Triggered]
          |
          |---> 1. Render Full-Page Form Screenshot (artifacts/verification_fullpage.png)
          |---> 2. Assemble Field-to-Value Mapping (artifacts/pre_submission_summary.json)
          |---> 3. Set Queue State: `PAUSED_WAITING_VERIFICATION`
          |
          v
 [Solver Gateway Bot Service]
          |
          | Dispatches High-Resolution Photo + Structured Card
          v
 [Dedicated Solver Telegram Group] (Restricted to Authorized Admins)
   |
   +--- [Message Card Preview]
   |    Ticket: #JOB-1042
   |    Company: Blinkit | Role: Data Analyst
   |    Channel: Google Forms (docs.google.com/forms/d/e/...)
   |    Resume: Tailored (DataAnalyst_v2.pdf) [1 Page]
   |    [High-Res Screenshot Attached]
   |
   +---> Human Admin Evaluates Evidence on Mobile / Desktop Telegram
            |
            +--- Action A: Admin Replies `/done`
            |         |
            |         v
            |    [Solver Bot Authorizes Submission]
            |    Worker signals CLI: Click Final Submit
            |    Capture Post-Submit Receipt (submission_receipt.png)
            |    Pack Archive ZIP & Mark `COMPLETED`
            |    Release Queue Lock -> Dequeue Job #1043
            |
            +--- Action B: Admin Replies `/rejected [reason]`
            |         |
            |         v
            |    [Solver Bot Aborts Application]
            |    Worker terminates CLI session
            |    Mark `REJECTED` in DB with reason
            |    Release Queue Lock -> Dequeue Job #1043
            |
            +--- Action C: Admin Replies `/resolve [instructions]`
                      |
                      v
                 [Solver Bot Transmits Correction Token]
                 Worker injects new instruction into active session
                 Agent updates fields, captures fresh screenshot
                 Re-enters `PAUSED_WAITING_VERIFICATION`
```

---

## 2. Solver Bot & Group Configuration

* **Bot Instance**: A dedicated Telegram Bot (`@JobAutomSolverBot`) distinct from the public ingestion bot.
* **Target Chat**: A private, restricted-access Telegram Group (`SOLVER_CHAT_ID = -100XXXXXXXXXX`).
* **Role-Based Access Control (RBAC)**:
  * Only users whose Telegram User IDs exist in `ADMIN_USER_IDS` configuration array can execute commands.
  * Messages from unauthorized users in the group are ignored and logged as security warnings.

---

## 3. Solver Command Protocol Specification

The Solver Bot listens for three primary administrative commands issued as replies to the verification card or containing explicit ticket references:

### 3.1 Command Grammar & Parameter Table
| Command | Accepted Syntax | Authorization Scope | System Reaction & State Transition |
| :--- | :--- | :--- | :--- |
| **Approve & Submit** | `/done`<br/>`/done #JOB-1042` | Authorized Admin | Approves form submission. Worker clicks submit button, captures confirmation receipt, builds ZIP archive in `appliedData/`, updates status to `DONE`, and unblocks queue. |
| **Reject & Abort** | `/rejected [reason]`<br/>`/rejected #JOB-1042 Duplicate role` | Authorized Admin | Cancels application immediately. Worker terminates `agy-cli` subprocess group, records rejection audit log, updates status to `REJECTED`, and unblocks queue. |
| **Review / Resolve** | `/resolve <correction>`<br/>`/review <guidance>` | Authorized Admin | Injects operator guidance into the active session (e.g. `/resolve Change expected salary to 12 LPA`). Agent applies corrections, takes new screenshot, and prompts again. |
| **Inspect Details** | `/inspect`<br/>`/inspect #JOB-1042` | Authorized Admin | Emits comprehensive debug card containing raw JD text, full field mappings, memory metrics, and live session stdout tail. |
| **Force Unlock** | `/force_unlock` | Master Admin Only | Emergency command. Resets queue lock, marks stuck job as `ABORTED`, and restores queue processing. |

---

## 4. Verification Checkpoint Card Layout (Telegram UI)

When a job reaches a verification gate, the Solver Bot emits a multipart notification designed for rapid scanning on mobile screens:

```text
================================================================================
📸 JOB APPLICATION VERIFICATION CHECKPOINT
================================================================================
Ticket: #JOB-1042 | Channel: Google Forms
Company: Blinkit (Eternal)
Role: Data Analyst
Location: Gurgaon | Salary: ₹50,000 - ₹80,000/month

📋 FILLED FIELD AUDIT:
• Full Name: Varun Sharma
• Email: varun@example.com
• Phone: +91 9876543210
• Graduation Batch: 2025 (B.Tech Computer Science)
• Total Relevant Experience: 1.5 Years
• Current Location: Gurugram, Haryana
• Resume File: Attached (Data_Analyst_Tailored.pdf - SHA: 8a7f1c...)
• Notice Period: Immediate (0 days)
• Portfolio / GitHub: https://github.com/varunx89

⚠️ IRREVERSIBLE ACTION CONFIRMATION:
Review the attached full-page screenshot carefully.
Reply to this message with:
  👉 /done - To approve & submit application
  👉 /rejected <reason> - To abort and discard
  👉 /resolve <instructions> - To modify fields
================================================================================
```

---

## 5. Command Correlation & Session Binding

To prevent accidental approvals of the wrong application, the Solver Bot enforces strict **Message-to-Job Binding**:

1. **Reply-To Correlation (Primary)**:
   * When an admin replies directly to the verification card message, the bot inspects `message.reply_to_message.message_id`.
   * The bot queries `queue_jobs WHERE solver_message_id = :reply_id`.
   * This guarantees that even if multiple admins are conversing in the group, the command applies precisely to the targeted job.
2. **Explicit Ticket Tagging (Fallback)**:
   * If an admin types `/done #JOB-1042` without replying to the original card, the regex extracts the ticket number `#JOB-1042`, verifies that `#JOB-1042` is currently in state `PAUSED_WAITING_VERIFICATION`, and applies the resolution.
3. **Ambiguity Rejection**:
   * If an admin sends `/done` without a reply target and multiple jobs are pending or an ambiguity exists, the command is rejected:
     > *"⚠️ Ambiguous Command: Please reply directly to the specific verification card you wish to approve."*

---

## 6. Queue Blocking Invariant & Concurrency Control

The most critical operational invariant of the JobAutom platform is the **Queue Mutex**:

$$\text{CanDequeueNextJob} \iff \left(\forall j \in \text{QueueJobs}, \text{status}(j) \notin \{\text{PREPARING}, \text{RUNNING}, \text{PAUSED\_WAITING\_VERIFICATION}, \text{AWAITING\_INPUT}, \text{COMPLETING}\}\right)$$

```mermaid
sequenceDiagram
    autonumber
    participant Queue as FIFO Queue Engine
    participant Worker as Execution Worker
    participant Bot as Solver Bot
    participant Admin as Human Admin in Telegram

    Worker->>Queue: Job #1042 reaches Checkpoint
    Worker->>Queue: UPDATE status = 'PAUSED_WAITING_VERIFICATION'
    Worker->>Bot: Transmit Screenshot & Field Summary
    Bot->>Admin: Post Verification Card in Solver Group

    Note over Queue: Global Queue Mutex HELD. Job #1043 WAITS in queue.

    opt Time Passes (e.g. 45 minutes)
        Queue->>Queue: Heartbeat active; Job #1043 remains QUEUED
    end

    Admin->>Bot: Replies `/done`
    Bot->>Bot: Validate Admin ID & Match Job #1042
    Bot->>Worker: Dispatch Approval Token
    Worker->>Worker: Click Submit on Google Form
    Worker->>Worker: Capture submission_receipt.png
    Worker->>Worker: Package appliedData/2026-11-21_Blinkit_1042.zip
    Worker->>Queue: UPDATE status = 'DONE' (Queue Lock RELEASED)

    Queue->>Worker: Dequeue Job #1043 (Strict FIFO Next Item)
```

---

## 7. Timeout & Escalation Policies

While the queue must remain blocked to maintain deterministic order and avoid rate limits, jobs must not hang indefinitely if an admin is unavailable:

| Elapsed Time | System Action & Notification Trigger |
| :--- | :--- |
| **0 minutes** | Verification card posted to Solver Group. Queue locked. |
| **2 hours** | *Soft Reminder*: Bot posts a reply to the verification card: *"🔔 Reminder: #JOB-1042 (Blinkit) is waiting for approval. Queue is paused."* |
| **6 hours** | *Urgent Ping*: Bot mentions `@all_admins`: *"⚠️ Action Required: #JOB-1042 has been waiting for 6 hours. Subsequent applications are delayed."* |
| **12 hours** | *Critical Alert*: Bot emits high-priority alert with direct action buttons. |
| **24 hours** | *Automatic Expiration*: Bot marks job as `ABORTED` with reason: `"Timeout: No admin response within 24 hours"`. Workspace is archived with partial logs, the queue lock is released, and Job $N+1$ is dequeued. |
