/**
 * JSON Schema definitions and validator functions for JobAutom data interchange.
 */

export interface CanonicalJobPosting {
  job_uuid: string;
  company_name: string;
  role_title: string;
  channel_type: 'GOOGLE_FORM' | 'DIRECT_EMAIL' | 'ATS_GREENHOUSE' | 'ATS_ASHBY' | 'ATS_WORKDAY' | 'MICROSOFT_FORM' | 'PORTAL_OTHER';
  application_target: {
    web_url?: string;
    email_target?: {
      to_address: string;
      cc_addresses?: string[];
      required_subject?: string;
    };
  };
  batch_eligibility?: string[];
  compensation?: {
    raw_text?: string;
    currency?: string;
    amount_min?: number | null;
    amount_max?: number | null;
    frequency?: 'MONTHLY' | 'ANNUAL' | 'UNKNOWN';
  };
  location?: {
    city?: string;
    workplace_type?: 'ON_SITE' | 'HYBRID' | 'REMOTE' | 'UNKNOWN';
  };
  skills_required?: string[];
  provenance: {
    telegram_chat_id: number;
    telegram_message_id: number;
    captured_at: string;
    is_multi_post?: boolean;
    post_sub_index?: number;
    forward_origin?: string;
  };
}

export interface CandidateMasterProfile {
  factual_identity: {
    full_legal_name: string;
    first_name: string;
    last_name: string;
    gender?: string;
    citizenship: string;
  };
  contact: {
    primary_email: string;
    phone_number: string;
    whatsapp_number?: string;
    current_city: string;
    state?: string;
    country: string;
    linkedin_url?: string;
    github_url?: string;
    portfolio_url?: string;
  };
  factual_education: Array<{
    institution: string;
    degree: string;
    field_of_study: string;
    graduation_year: number;
    cgpa_or_percentage?: string;
  }>;
  factual_experience: Array<{
    company: string;
    role: string;
    start_date: string;
    end_date: string | null;
    is_current: boolean;
    verified_bullets: string[];
  }>;
  skills: {
    primary_technical: string[];
    secondary_technical?: string[];
    frameworks?: string[];
    tools?: string[];
  };
  application_preferences?: {
    notice_period_days?: number;
    notice_period_text?: string;
    willing_to_relocate?: boolean;
    expected_compensation_min_inr?: number;
    work_authorization?: string;
  };
}

export interface UserInstructions {
  job_uuid: string;
  target_sub_index?: number;
  template_override?: string;
  model_tier?: string;
  custom_notes?: string;
  resume_attachment_type?: 'NONE' | 'PDF_OVERRIDE' | 'LATEX_ARCHIVE';
  staged_attachment_path?: string;
}

export interface AuditManifest {
  archive_version: string;
  job_uuid: string;
  created_at: string;
  completed_at: string;
  processing_duration_seconds: number;
  job_details: {
    company_name: string;
    role_title: string;
    location?: string;
    compensation?: string;
    application_url?: string;
    channel_type: string;
  };
  provenance: {
    telegram_source_chat_id: number;
    telegram_source_message_id: number;
    applicant_user_id: number;
    applicant_username?: string;
    trigger_command: string;
  };
  governance_and_approval: {
    solver_chat_id: number;
    solver_message_id?: number;
    authorization_timestamp: string;
    authorized_by_admin_id: number;
    authorized_by_admin_username?: string;
    approval_command: string;
    admin_notes?: string;
    submission_confirmed_at: string;
  };
  execution_environment: {
    host_machine_model: string;
    kernel: string;
    cli_adapter: string;
    selected_model: string;
    skills_invoked: Array<{
      name: string;
      action: string;
      duration_sec: number;
    }>;
  };
  file_integrity_hashes: Record<string, string>;
}

/**
 * Validates CanonicalJobPosting schema compliance.
 */
export function validateJobPosting(payload: unknown): { valid: boolean; errors: string[] } {
  const errors: string[] = [];
  if (!payload || typeof payload !== 'object') {
    return { valid: false, errors: ['Payload must be an object'] };
  }
  const p = payload as Partial<CanonicalJobPosting>;

  if (!p.job_uuid || typeof p.job_uuid !== 'string') errors.push('job_uuid must be a string');
  if (!p.company_name || typeof p.company_name !== 'string') errors.push('company_name must be a non-empty string');
  if (!p.role_title || typeof p.role_title !== 'string') errors.push('role_title must be a non-empty string');
  if (!p.channel_type || typeof p.channel_type !== 'string') errors.push('channel_type must be a valid string');

  if (!p.application_target || typeof p.application_target !== 'object') {
    errors.push('application_target must be an object');
  } else {
    const hasWeb = typeof p.application_target.web_url === 'string' && p.application_target.web_url.length > 0;
    const hasEmail = p.application_target.email_target && typeof p.application_target.email_target.to_address === 'string';
    if (!hasWeb && !hasEmail) {
      errors.push('application_target must have either web_url or email_target.to_address');
    }
  }

  if (!p.provenance || typeof p.provenance !== 'object') {
    errors.push('provenance must be an object');
  } else {
    if (typeof p.provenance.telegram_chat_id !== 'number') errors.push('provenance.telegram_chat_id must be a number');
    if (typeof p.provenance.telegram_message_id !== 'number') errors.push('provenance.telegram_message_id must be a number');
    if (!p.provenance.captured_at) errors.push('provenance.captured_at must be provided');
  }

  return { valid: errors.length === 0, errors };
}

/**
 * Validates CandidateMasterProfile schema compliance.
 */
export function validateCandidateProfile(profile: unknown): { valid: boolean; errors: string[] } {
  const errors: string[] = [];
  if (!profile || typeof profile !== 'object') {
    return { valid: false, errors: ['Profile must be an object'] };
  }
  const p = profile as Partial<CandidateMasterProfile>;

  if (!p.factual_identity?.full_legal_name) errors.push('factual_identity.full_legal_name is required');
  if (!p.contact?.primary_email) errors.push('contact.primary_email is required');
  if (!p.contact?.phone_number) errors.push('contact.phone_number is required');
  if (!Array.isArray(p.factual_education) || p.factual_education.length === 0) {
    errors.push('factual_education must be a non-empty array');
  }
  if (!Array.isArray(p.factual_experience)) {
    errors.push('factual_experience must be an array');
  }
  if (!p.skills?.primary_technical || !Array.isArray(p.skills.primary_technical)) {
    errors.push('skills.primary_technical must be an array of strings');
  }

  return { valid: errors.length === 0, errors };
}
