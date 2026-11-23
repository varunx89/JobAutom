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
            |    [Human Authorization Granted]
            |    Queue transitions: `PAUSED_WAITING_VERIFICATION -> SUBMITTING`
            |    Record durable submission intent in SQLite
            |    Worker signals CLI: Click Final Submit
            |    Verify receipt page & capture `submission_receipt.png`
            |    Queue transitions: `SUBMITTING -> ARCHIVING`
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
* **Target Chat**: A private, restricted-access Telegram Group (`TELEGRAM_SOLVER_CHAT_ID`).
* **Role-Based Access Control (RBAC)**:
  * Only users whose Telegram User IDs exist in the `ADMIN_USER_IDS` configuration array can execute commands.
  * Messages from unauthorized users in the group are ignored and logged as security warnings.
* **Telegram Security Context**: Telegram group communication utilizes MTProto transit encryption between clients and Telegram cloud servers. It is not an end-to-end encrypted Secret Chat. System data minimization policies ensure full PII is kept strictly within the admin group.

---

## 3. Solver Command Protocol Specification

The Solver Bot listens for three primary administrative commands issued as replies to the verification card or containing explicit ticket references:

### 3.1 Command Grammar & Parameter Table
| Command | Accepted Syntax | Authorization Scope | System Reaction & State Transition |
| :--- | :--- | :--- | :--- |
| **Authorize Submission** | `/done`<br/>`/done #JOB-1042` | Authorized Admin | Grants permission to execute submission. Transitions to `SUBMITTING`, performs submit, verifies receipt, archives assets to `COMPLETED`, and unblocks queue. |
| **Reject & Abort** | `/rejected [reason]`<br/>`/rejected #JOB-1042 Duplicate role` | Authorized Admin | Cancels application immediately. Worker terminates session, records rejection audit log, updates status to `REJECTED`, and unblocks queue. |
| **Review / Resolve** | `/resolve <correction>`<br/>`/review <guidance>` | Authorized Admin | Injects operator guidance into the active session. Agent applies corrections, takes new screenshot, and re-enters verification checkpoint. |
| **Inspect Details** | `/inspect`<br/>`/inspect #JOB-1042` | Authorized Admin | Emits comprehensive debug card containing raw JD text, full field mappings, and session stdout tail. |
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
  👉 /done - To grant permission to submit application
  👉 /rejected <reason> - To abort and discard
  👉 /resolve <instructions> - To modify fields
================================================================================
```

---

## 5. Post-Approval Submission & Uncertain Outcomes

### 5.1 The Submission Verification Loop
Approval semantics require explicit separation between permission and confirmation:
1. Admin issues `/done`.
2. Worker sets status to `SUBMITTING` and writes `submission_intent_at = CURRENT_TIMESTAMP`.
3. Agent triggers final click on submission button via CDP.
4. Agent waits for submission confirmation indicators:
   - Confirmation text: e.g. *"Your response has been recorded"*, *"Thank you for applying"*.
   - URL change to confirmation endpoint.
5. If verified: Agent captures `submission_receipt.png`, sets `submission_confirmed_at = CURRENT_TIMESTAMP`, transitions to `ARCHIVING`, and builds archive.

### 5.2 Handling Uncertain Submission Outcomes (`SUBMISSION_UNCERTAIN`)
If a network disconnect, browser crash, or host restart occurs during the `SUBMITTING` window:
* **Rule**: The system **must never blindly re-click submit**, as duplicate applications may disqualify the candidate or violate ATS rate limits.
* **Protocol**: The job transitions to state `SUBMISSION_UNCERTAIN`.
* **Solver Alert**: An urgent notification is dispatched to the Solver Group:
  > *"⚠️ SUBMISSION OUTCOME UNCERTAIN: A disconnect occurred while submitting #JOB-1042. Please check target form manually. Reply `/done` if confirmed submitted, or `/rejected` if submission failed."*

---

## 6. Queue Blocking Invariant & Concurrency Control

The most critical operational invariant of the JobAutom platform is the **Queue Mutex**:

$$\text{CanDequeueNextJob} \iff \left(\forall j \in \text{QueueJobs}, \text{status}(j) \notin \{\text{PREPARING}, \text{RUNNING}, \text{PAUSED\_WAITING\_VERIFICATION}, \text{AWAITING\_INPUT}, \text{SUBMITTING}, \text{SUBMISSION\_UNCERTAIN}, \text{ARCHIVING}\}\right)$$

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

    Admin->>Bot: Replies `/done`
    Bot->>Bot: Validate Admin ID & Match Job #1042
    Bot->>Worker: Dispatch Approval Token
    Worker->>Queue: UPDATE status = 'SUBMITTING'
    Worker->>Worker: Click Submit on Form
    Worker->>Worker: Confirm Receipt & Capture `submission_receipt.png`
    Worker->>Queue: UPDATE status = 'ARCHIVING'
    Worker->>Worker: Package `${JOBAUTOM_ARCHIVE_DIR}/2026-11-21_Blinkit_1042.zip`
    Worker->>Queue: UPDATE status = 'COMPLETED' (Queue Lock RELEASED)

    Queue->>Worker: Dequeue Job #1043 (Strict FIFO Next Item)
```

---

## 7. Timeout & Escalation Policies

| Elapsed Time | System Action & Notification Trigger |
| :--- | :--- |
| **0 minutes** | Verification card posted to Solver Group. Queue locked. |
| **2 hours** | *Soft Reminder*: Bot posts a reply to the verification card: *"🔔 Reminder: #JOB-1042 is waiting for approval. Queue is paused."* |
| **6 hours** | *Urgent Ping*: Bot mentions `@all_admins`: *"⚠️ Action Required: #JOB-1042 has been waiting for 6 hours. Subsequent applications are delayed."* |
| **12 hours** | *Critical Alert*: Bot emits high-priority alert with direct action buttons. |
| **24 hours** | *Automatic Expiration*: Bot marks job as `ABORTED` with reason: `"Timeout: No admin response within 24 hours"`. Diagnostic evidence is preserved, the queue lock is released, and Job $N+1$ is dequeued. |
