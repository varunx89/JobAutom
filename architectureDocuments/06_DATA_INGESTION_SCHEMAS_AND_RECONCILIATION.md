# 06. Data Ingestion, Canonical Schemas & Reconciliation

## 1. Information Ingestion Architecture

The JobAutom system ingests data from four distinct, potentially conflicting sources:
1. **Raw Telegram Job Posting**: Semi-structured text, markdown, or forwards from the primary group (grounded in empirical patterns from `msg.md`).
2. **User Reply Directives & Attachments**: Freeform text, override flags, PDF files, or LaTeX source archives.
3. **Master Candidate Profile**: Durable, factual ground truth stored in `${JOBAUTOM_CONFIG_DIR}/candidate_profile.json`.
4. **Intermediate Agent Synthesis Files**:
   * `JD.md`: Synthesized, normalized job description and company background research.
   * `Item_content.md`: Field-by-field extracted data mapped to target application fields.
   * `Remarks.md`: Role-specific customized cover remarks, project highlights, or candidate context notes.

```
+---------------------------------------------------------------------------------------------------+
|                            DATA NORMALIZATION & RECONCILIATION PIPELINE                           |
+---------------------------------------------------------------------------------------------------+

 [Raw Telegram Message]           [User /applyit Reply]        [Master Candidate Profile]
 (Empirical grounding: msg.md)    (Flags, Notes, Attachments)  (Factual Ground Truth)
            |                                 |                             |
            v                                 v                             v
 [Message Structure Parser]        [Directive Extractor]       [Profile Validator]
            |                                 |                             |
            +---------------------------------+-----------------------------+
                                              |
                                              v
                              [Canonical Data Model Assembler]
                                              |
                         +--------------------+--------------------+
                         | Source Precedence & Conflict Resolution |
                         +--------------------+--------------------+
                                              |
                                              v
                                  [Canonical Job Payload]
                                              |
                       +----------------------+----------------------+
                       | Synthesizes Ephemeral Execution Files       |
                       v                      v                      v
                   [JD.md]           [Item_content.md]          [Remarks.md]
              (Extracted JD &       (Normalized Input Data      (Custom Cover &
               Company Profile)       Mapped to Target)          Project Highlights)
```

---

## 2. Source Precedence & Factual Integrity Hierarchy

When data points conflict across multiple input channels, the reconciliation engine resolves values according to a deterministic hierarchy that separates **immutable factual credentials** from **mutable candidate preferences**:

```
[PRECEDENCE LEVEL 1: HIGHEST] User Inline Directives (/applyit --note "...")
       |  Overrides preferences for this specific application (e.g. emphasize a specific project).
       v
[PRECEDENCE LEVEL 2] Attached Source Files (Custom LaTeX zip / Tailored PDF attached to reply)
       |  Supersedes baseline resume template settings for this specific application.
       v
[PRECEDENCE LEVEL 3] Role-Specific Profile Overrides (candidate_profile.json -> role_overrides)
       |  Pre-defined specialized preferences (e.g. "Data Analyst" vs. "Full Stack Developer").
       v
[PRECEDENCE LEVEL 4: IMMUTABLE BASELINE] Master Factual History (candidate_profile.json -> identity/education/experience)
       |  Strictly immutable: legal identity, verified degrees, graduation dates, employment tenure.
       v
[PRECEDENCE LEVEL 5: LOWEST] System Inference & LLM Extraction
          Inferred skills or summarized points. Strictly subordinated to factual credentials.
```

### Factual Integrity Invariant:
* *Scenario*: `candidate_profile.json` states total experience is "1.5 years". The job posting specifies "Minimum 3 years required".
* *Resolution Rule*: The LLM **must never alter or fabricate candidate factual tenure** to match the posting. Factual integrity is absolute. If a candidate does not meet a stated requirement, the agent records an `ELIGIBILITY_NOTE` in `Remarks.md` and highlights it for the human operator at the Solver verification checkpoint.

---

## 3. Canonical JSON Schemas

The platform enforces strict type safety and schema validation across internal data transfers using JSON Schema (Draft 2020-12):

### 3.1 Canonical Job Posting (`job_posting.json`)
```json
{
  "$schema": "https://json-schema.org/draft/2020-12/schema",
  "title": "CanonicalJobPosting",
  "type": "object",
  "required": ["job_uuid", "company_name", "role_title", "channel_type", "application_target"],
  "properties": {
    "job_uuid": { "type": "string", "format": "uuid" },
    "company_name": { "type": "string", "minLength": 1 },
    "role_title": { "type": "string", "minLength": 1 },
    "batch_eligibility": { 
      "type": "array", 
      "items": { "type": "string" },
      "description": "Graduation years eligible (e.g. ['2024', '2025', '2026'])"
    },
    "compensation": {
      "type": "object",
      "properties": {
        "raw_text": { "type": "string" },
        "currency": { "type": "string", "default": "INR" },
        "amount_min": { "type": ["number", "null"] },
        "amount_max": { "type": ["number", "null"] },
        "frequency": { "type": "string", "enum": ["MONTHLY", "ANNUAL", "UNKNOWN"] }
      }
    },
    "location": {
      "type": "object",
      "properties": {
        "city": { "type": "string" },
        "workplace_type": { "type": "string", "enum": ["ON_SITE", "HYBRID", "REMOTE", "UNKNOWN"] }
      }
    },
    "channel_type": { 
      "type": "string", 
      "enum": ["GOOGLE_FORM", "DIRECT_EMAIL", "ATS_GREENHOUSE", "ATS_ASHBY", "ATS_WORKDAY", "MICROSOFT_FORM", "PORTAL_OTHER"] 
    },
    "application_target": {
      "type": "object",
      "description": "Destination target supporting web forms, direct email, or both",
      "anyOf": [
        { "required": ["web_url"] },
        { "required": ["email_target"] }
      ],
      "properties": {
        "web_url": { "type": "string", "format": "uri" },
        "email_target": {
          "type": "object",
          "required": ["to_address"],
          "properties": {
            "to_address": { "type": "string", "format": "email" },
            "cc_addresses": { "type": "array", "items": { "type": "string", "format": "email" } },
            "required_subject": { "type": "string" }
          }
        }
      }
    },
    "skills_required": { "type": "array", "items": { "type": "string" } },
    "provenance": {
      "type": "object",
      "required": ["telegram_chat_id", "telegram_message_id", "captured_at"],
      "properties": {
        "telegram_chat_id": { "type": "integer" },
        "telegram_message_id": { "type": "integer" },
        "captured_at": { "type": "string", "format": "date-time" },
        "is_multi_post": { "type": "boolean" },
        "post_sub_index": { "type": "integer" }
      }
    }
  }
}
```

### 3.2 Master Candidate Profile (`candidate_profile.json`)
```json
{
  "$schema": "https://json-schema.org/draft/2020-12/schema",
  "title": "CandidateMasterProfile",
  "type": "object",
  "required": ["factual_identity", "contact", "factual_education", "factual_experience", "skills"],
  "properties": {
    "factual_identity": {
      "type": "object",
      "description": "Immutable legal credentials",
      "required": ["full_legal_name", "first_name", "last_name"],
      "properties": {
        "full_legal_name": { "type": "string" },
        "first_name": { "type": "string" },
        "last_name": { "type": "string" },
        "gender": { "type": "string" },
        "citizenship": { "type": "string", "default": "Indian" }
      }
    },
    "contact": {
      "type": "object",
      "required": ["primary_email", "phone_number", "current_city", "country"],
      "properties": {
        "primary_email": { "type": "string", "format": "email" },
        "phone_number": { "type": "string", "pattern": "^\\+[1-9]\\d{1,14}$" },
        "whatsapp_number": { "type": "string" },
        "current_city": { "type": "string" },
        "state": { "type": "string" },
        "country": { "type": "string", "default": "India" },
        "linkedin_url": { "type": "string", "format": "uri" },
        "github_url": { "type": "string", "format": "uri" },
        "portfolio_url": { "type": "string", "format": "uri" }
      }
    },
    "factual_education": {
      "type": "array",
      "description": "Immutable academic credentials",
      "items": {
        "type": "object",
        "required": ["institution", "degree", "field_of_study", "graduation_year"],
        "properties": {
          "institution": { "type": "string" },
          "degree": { "type": "string" },
          "field_of_study": { "type": "string" },
          "graduation_year": { "type": "integer" },
          "cgpa_or_percentage": { "type": "string" }
        }
      }
    },
    "factual_experience": {
      "type": "array",
      "description": "Immutable verified employment history",
      "items": {
        "type": "object",
        "required": ["company", "role", "start_date"],
        "properties": {
          "company": { "type": "string" },
          "role": { "type": "string" },
          "start_date": { "type": "string" },
          "end_date": { "type": ["string", "null"] },
          "is_current": { "type": "boolean" },
          "verified_bullets": { "type": "array", "items": { "type": "string" } }
        }
      }
    },
    "application_preferences": {
      "type": "object",
      "description": "Configurable candidate preferences (mutable per role)",
      "properties": {
        "notice_period_days": { "type": "integer", "default": 0 },
        "notice_period_text": { "type": "string", "default": "Immediate (0 days)" },
        "willing_to_relocate": { "type": "boolean", "default": true },
        "expected_compensation_min_inr": { "type": "number" },
        "work_authorization": { "type": "string", "default": "Authorized to work in India" }
      }
    }
  }
}
```

---

## 4. Multi-Job Disambiguation Engine (Empirical Logic)

When a Telegram message contains multiple job postings, the ingestion parser applies a specialized segmentation algorithm:

### 4.1 Boundary Detection Rules
1. **Primary Numbered Delimiter**: Regex `/(?:^|\n)\s*(\d+)\)\s+Company\s*-\s*([^\n]+)/gmi`
   * Matches entries such as `4) Company - Beroe`, `5) Company - AtmousMind`, `6) Company - Hanging Panda`.
2. **Secondary Bullet Delimiter**: Regex `/(?:^|\n)\s*(?:[•\-\*]|\d+\.)\s*Company\s*:\s*([^\n]+)/gmi`
3. **Repeated Header Delimiter**: Multiple occurrences of `🚨 Referral Alert 🚨` in a single combined forwarded post.

### 4.2 Resolution Algorithm
```python
def disambiguate_multi_post(raw_text: str, user_directive: dict) -> list[JobPosting]:
    """
    Splits multi-job messages into discrete candidate payloads.
    Selects target based on user positional index or fuzzy role match.
    """
    matches = list(NUMBERED_POSTING_REGEX.finditer(raw_text))
    
    if not matches:
        return [parse_single_posting(raw_text)]
        
    postings = []
    for i in range(len(matches)):
        start = matches[i].start()
        end = matches[i+1].start() if i + 1 < len(matches) else len(raw_text)
        sub_text = raw_text[start:end]
        posting = parse_single_posting(sub_text)
        posting.provenance.is_multi_post = True
        posting.provenance.post_sub_index = i + 1
        postings.append(posting)
        
    return postings
```

---

## 5. Confidence Scoring & Uncertainty Protocol

To prevent erroneous data submission, every extracted field is assigned a confidence metric ($c \in [0.0, 1.0]$):

| Field Category | High Confidence ($c \ge 0.90$) | Medium Confidence ($0.70 \le c < 0.90$) | Low Confidence ($c < 0.70$) |
| :--- | :--- | :--- | :--- |
| **Email / URL** | Matches RFC 5322 regex; verified 200 HTTP response. | Valid URL format; redirects to login wall. | Ambiguous text; shortened link without expansion. |
| **Role / Title** | Explicit label `Role - SDE 2`. | Inferred from heading or email subject line. | Extracted from vague body paragraph. |
| **Field Mapping** | Direct label match (e.g. `Full Name` $\to$ `legal_name`). | Semantic synonym (e.g. `Handle` $\to$ `github_url`). | Ambiguous question (e.g. `Why should we hire you?`). |

### Uncertainty Mitigation Rule:
* Any field mapping with confidence $c < 0.80$ is highlighted with a warning badge in the pre-submission verification summary (`pre_submission_summary.json`), prompting the human operator to pay specific attention during the `/done` checkpoint.
