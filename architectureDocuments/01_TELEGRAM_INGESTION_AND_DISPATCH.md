# 01. Telegram Ingestion & Dispatch Specification

## 1. Component Scope & Functional Boundaries

The **Telegram Ingestion & Dispatch Subsystem** serves as the primary ingress gateway for the JobAutom platform. It connects to the Telegram Bot API to monitor job postings shared in a designated Telegram group/channel, captures user reply triggers (`/applyit`), extracts structured job metadata from raw message text, ingests candidate instructions and attachments, and packages these assets into validated payloads for the FIFO queue.

```
+---------------------------------------------------------------------------------------------------+
|                              TELEGRAM INGESTION & DISPATCH ARCHITECTURE                           |
+---------------------------------------------------------------------------------------------------+

 [Telegram Job Group]
          |
          | (Raw Postings: Single, Multi-Job, Google Forms, Direct Emails, ATS Links)
          v
 [Telegram Gateway Bot] (Webhook / Long-Polling via grammY / Telegraf)
          |
          +---> On Message: Cache Post into Ephemeral Message Buffer (TTL: 7 days)
          |
          +---> On Reply with `/applyit`:
                    |
                    v
          [Access & Authorization Filter] (Whitelist: user_id ∈ AUTHORIZED_USERS)
                    |
                    +---> Reject / Ignore unauthorized triggers
                    |
                    v
          [Message Association & Resolver]
                    |---> Fetch parent message via `reply_to_message`
                    |---> Handle Forwarded, Edited, or Multi-Job Postings
                    |
                    v
          [Multi-Job Disambiguator & Parser] (Ground Truth Regex + Fallback Engine)
                    |---> Determine target role index (e.g. `/applyit 2`)
                    |---> Extract: Company, Role, Batch, Location, Compensation, Apply Link
                    |
                    v
          [Attachment & Instruction Harvester]
                    |---> Extract reply caption / text notes
                    |---> Download attachments: .tex / .zip / .pdf (Staged with SHA-256)
                    |
                    v
          [Deduplication & Collision Guard]
                    |---> Hash: SHA256(canonical_url + company + role + applicant_id)
                    |---> Reject duplicate active / completed applications
                    |
                    v
          [Atomic Queue Enqueue] (Insert into SQLite with status = QUEUED)
                    |
                    v
          [User Feedback Ticket] (Emit interactive confirmation card with queue position)
```

---

## 2. Real-World Telegram Message Analysis (Empirical Basis)

Based on an empirical audit of 300+ live messages from the target Telegram channel (`msg.md`), job postings fall into four structural categories that the parser must handle deterministically:

### 2.1 Pattern A: Standard Single-Job Referral Alert (65% of volume)
```text
<!-- Telegram message 1215 -->
🚨 Referral Alert 🚨

Company - Staqu Technologies
Role - HR Intern
Batch - 2024/2025/2026/2027
Stipend - 25,000 - 40,000/month
Location - Gurgaon

Required Skills & Qualifications:
• Any Graduate or Postgraduate...

How to Apply:
Interested candidates can share their resumes at: rashi.goswami@staqu.com
```

### 2.2 Pattern B: Multi-Job Numbered Postings (15% of volume)
A single message contains multiple distinct hiring positions (e.g., Messages 1439, 1440):
```text
<!-- Telegram message 1439 -->
4) Company - Beroe
Role - Data Analytics Intern (+PPO)
Batch - 2025/2026/2027
Stipend - ₹25,000/month
Location - Noida
...
How to Apply:
Send your updated resume to smitha@beroe-inc.com.

5) Company - AtmousMind Technologies
Role - AI Engineering Intern (+PPO)
Batch - 2026/2027/2028
...
How to Apply:
Email your resume to vaibhav@atmousmind.com.

6) Company - Hanging Panda
Role - Python Developer Intern (+PPO)
...
How to Apply:
Send your updated resume to hr@hangingpanda.com
```

### 2.3 Pattern C: Diverse Application Channels
The parser must classify the destination application channel to select the appropriate downstream orchestration skill:
1. **Google Forms**: Links matching `https://docs.google.com/forms/d/e/.../viewform` (e.g., Messages 1233, 1236, 1277, 1279, 1281). Routed to `google-forms` skill.
2. **Direct HR Email**: Email addresses with explicit Subject line templates and CC requirements (e.g., Message 1228: "Email to shilpa.jha@marscosmetics.in, CC muskan.jain@marscosmetics.in, Subject: Applying for PR & Communications Intern").
3. **Enterprise ATS Portals**: 
   - Greenhouse (`https://job-boards.greenhouse.io/...`, Message 1239)
   - Ashby (`https://jobs.ashbyhq.com/...`, Message 1438)
   - Workday (`https://globalhr.wd5.myworkdayjobs.com/...`, Message 1240)
   - TurboHire (`https://travclan.turbohire.co/job/publicjobs/...`, Message 1222)
   - Internshala (`https://internshala.com/internship/detail/...`, Message 1276)
   - Microsoft Forms (`https://forms.cloud.microsoft/pages/...`, Message 1229)
4. **Coding Challenges / Contests**:
   - HackerEarth (`https://www.hackerearth.com/community/challenges/...`, Message 1235)
   - C-DOT Internship Portal (`https://paid-internship.cdot.in/`, Message 1442)
   - InMobi Hackathon (`https://www.inmobi.com/ai-kaushal`, Message 1444)
5. **WhatsApp / Direct Contacts**: Phone numbers or `wa.me` links (e.g., Message 1218, 1441). Flagged for human review or automated referral template.

---

## 3. Command Syntax & Grammar Specification

The user initiates an application by sending a reply to any job post message. The `/applyit` command grammar supports positional arguments, key-value overrides, and attached files:

```
/applyit [<sub_index>] [flags] [-- <custom_instruction>]
```

### Grammar Syntax Table
| Element | Syntax / Example | Default Behavior / Semantics |
| :--- | :--- | :--- |
| **Basic Trigger** | `/applyit` | Automatically targets the job in the parent message. If multi-job, defaults to item `1` and emits selection keyboard. |
| **Index Selector** | `/applyit 2` or `/applyit #2` | Targets the 2nd job posting inside a multi-job post (e.g., AtmousMind in Message 1439). |
| **Role Selector** | `/applyit --role "Full Stack"` | Matches the posting within a multi-job message whose role title has highest fuzzy score. |
| **Template Override** | `/applyit --template software_engineer` | Selects a specific master resume template folder instead of auto-matching from JD. |
| **Model Selection** | `/applyit --model pro` or `flash` | Instructs `antigravity-cli` to use the specified LLM reasoning tier. Defaults to system setting. |
| **Custom Freeform Note** | `/applyit -- Emphasize my experience with Kubernetes and distributed systems.` | Ingested verbatim into `user_instructions.md` and injected into the agent system prompt. |
| **Inline Attachments** | PDF document or ZIP attached to reply message | Attached document replaces baseline resume or provides tailored LaTeX project source. |

---

## 4. Message Association & State Resolution Engine

When a `/applyit` message is received, the Ingestion Engine executes the following state-resolution pipeline:

```mermaid
sequenceDiagram
    autonumber
    actor User as Authorized User
    participant Bot as Telegram Ingestion Bot
    participant Buffer as Message History Buffer
    participant Parser as Payload Normalizer
    participant Vault as Attachment Staging Vault
    participant Queue as FIFO Queue Engine

    User->>Bot: Replies to Job Post with `/applyit 2 [files]`
    Bot->>Bot: Authenticate User ID (Whitelist Check)
    alt Unauthorized
        Bot-->>User: ⛔ Access Denied (Unauthorized User)
    end

    Bot->>Bot: Inspect `reply_to_message`
    alt No Reply Target (Sent in isolation)
        Bot-->>User: ⚠️ Error: Please reply directly to a job posting message.
    end

    Bot->>Buffer: Fetch original message ID & text
    alt Message was edited or deleted on Telegram
        Buffer-->>Bot: Retrieve cached snapshot from local Buffer
    end

    Bot->>Parser: Parse Job Post & Disambiguate Index (2)
    Parser-->>Bot: Canonical Job Metadata (AtmousMind Technologies, AI Engineering Intern)

    opt Has Attachments (PDF / ZIP)
        Bot->>Vault: Download file via Telegram MTProto / Bot API
        Vault->>Vault: Validate MIME type, scan size (<25MB), compute SHA-256
        Vault-->>Bot: Staged File URI (`staging/<hash>.ext`)
    end

    Bot->>Queue: Check Deduplication (URL / Role Hash)
    alt Already Active or Submitted
        Queue-->>Bot: Duplicate Detected (#JOB-1042)
        Bot-->>User: ⚠️ Job already in progress or completed (#JOB-1042).
    else Unique
        Bot->>Queue: Enqueue Atomic Payload (Status: QUEUED)
        Queue-->>Bot: Enqueued Ticket: #JOB-1088 (Queue Pos: 3)
        Bot-->>User: ✅ Enqueued #JOB-1088. Position in queue: 3.
    end
```

---

## 5. Attachment Handling & Ingestion Protocols

Job applications require candidate resumes and supporting files. The ingestion protocol supports three attachment modalities:

### 5.1 Modality 1: Default Master Profile (Zero Attachments)
* **Trigger**: User replies `/applyit` without attaching any document.
* **Resolution**: The system pulls the baseline resume and candidate data from `/JobAutom/config/candidate_profile.json` and selects the best-matching LaTeX template from `/JobAutom/master_resumes/`.

### 5.2 Modality 2: User-Supplied Tailored PDF
* **Trigger**: User attaches a `.pdf` file to the `/applyit` reply message.
* **Validation**:
  * Verify MIME type `application/pdf` and PDF file header `%PDF-`.
  * Validate page count ($\le 2$ pages recommended).
  * Validate text extractability (ensure it is not a scanned, non-searchable bitmap image).
* **Storage**: Stored at `workspaces/<job_id>/input/resume_override.pdf`. The downstream agent skips LaTeX compilation and uses this PDF directly.

### 5.3 Modality 3: Custom LaTeX Source Archive
* **Trigger**: User attaches a `.zip` or `.tar.gz` archive containing `.tex`, `.cls`, and image files.
* **Validation**:
  * Unpack archive in sandboxed memory buffer; reject archives with zip-bombs ($>50\text{MB}$ uncompressed), directory traversal paths (`../`), or executable binaries.
  * Confirm presence of `main.tex` or a single root `.tex` file.
* **Storage**: Unpacked into `workspaces/<job_id>/input/resume_latex/` for tailoring via the `agenticleaf` skill.

---

## 6. Resilience, Deduplication & Edge-Case Protocols

### 6.1 Ephemeral Message Buffer (Deleted & Edited Message Defense)
* **Risk**: A channel admin posts a job, the candidate replies `/applyit`, but the channel admin subsequently edits the link or deletes the post while the job is waiting in the queue.
* **Architecture Solution**: The Telegram Ingestion Bot maintains an internal Write-Ahead SQLite buffer (`message_history_cache`) of all messages observed in the group for the past 7 days.
* **Behavior**:
  * When `/applyit` is invoked, the payload is snapshotted immediately into `queue_jobs.raw_job_post_text`.
  * If the Telegram API reports `MESSAGE_ID_INVALID` because the post was deleted before parsing, the system falls back to its local historical cache.
  * If a message was edited prior to `/applyit`, the version current at the moment of the `/applyit` invocation is snapshotted. Subsequent edits do not alter an active queue payload.

### 6.2 Deduplication & Anti-Collision Engine
To prevent duplicate submissions caused by multiple users triggering the same post or repeated triggers on accidental double-clicks:
1. **Deduplication Key Formulation**:
   $$\text{DedupKey} = \text{SHA256}\left(\text{ApplicantID} \parallel \text{CanonicalURL} \parallel \text{NormalizedCompany} \parallel \text{NormalizedRole}\right)$$
2. **Database Constraint**: An index on `(dedup_key, status)` ensures that if a record exists with status `QUEUED`, `RUNNING`, or `DONE`, subsequent triggers are rejected with an informative Telegram alert:
   > *"⚠️ Job already tracked: This role at Blinkit was queued on Nov 21 (Ticket #JOB-1021, Status: DONE). To re-apply, use `/applyit --force`."*

### 6.3 Forwarded & Malformed Message Parsing
* **Forwarded Messages**: If the job post was forwarded into the group from another channel, the Telegram API encapsulates the original sender and forward metadata. The parser extracts the forwarded text body while noting the original provenance channel in the audit manifest.
* **Malformed Posts**: If a post lacks a discernible Company, Role, or Link (e.g., an image-only post or vague text), the parser flags the item as `MALFORMED_INPUT`, notifies the user immediately in Telegram, and requests an explicit manual clarification before enqueueing:
  > *"⚠️ Could not automatically detect Application Link or Company in Message #1245. Please reply using: `/applyit --company "Name" --url "https://..."`"*
