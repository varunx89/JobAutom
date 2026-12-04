/**
 * JSON Schema definitions and validator functions for JobAutom data interchange.
 */

export const CANONICAL_CHANNEL_TYPES = [
  'GOOGLE_FORM',
  'DIRECT_EMAIL',
  'ATS_GREENHOUSE',
  'ATS_ASHBY',
  'ATS_WORKDAY',
  'MICROSOFT_FORM',
  'PORTAL_OTHER',
] as const;

export type JobChannelType = (typeof CANONICAL_CHANNEL_TYPES)[number];

export interface CanonicalJobPosting {
  job_uuid: string;
  company_name: string;
  role_title: string;
  channel_type: JobChannelType;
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
    post_source?: 'TELEGRAM_LIVE' | 'LOCAL_CACHE_FALLBACK';
  };
}

export interface RoleOverrideSpec {
  default_resume?: string;
  preferred_template?: string;
  summary_focus?: string;
  highlighted_skills?: string[];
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
  links?: {
    linkedin?: string;
    github?: string;
    portfolio?: string;
    leetcode?: string;
    resume_drive_url?: string;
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
    current_year_or_graduation_status?: string;
    dsa_preparation_rating?: string;
    leetcode_problems_solved?: string;
    default_prior_referral_answer?: string;
    common_answers?: Record<string, string>;
  };
  default_resume?: string;
  role_overrides?: Record<string, RoleOverrideSpec>;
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

const PLACEHOLDER_COMPANY_NAMES = new Set(['unknown company', 'unknown', 'n/a', 'na', 'tbd']);
const PLACEHOLDER_ROLE_TITLES = new Set(['job opening', 'unknown role', 'unknown', 'n/a', 'na', 'tbd']);

function isNonEmptyString(val: unknown): val is string {
  return typeof val === 'string' && val.trim().length > 0;
}

/**
 * Validates CanonicalJobPosting schema compliance.
 */
export function validateJobPosting(payload: unknown): { valid: boolean; errors: string[] } {
  const errors: string[] = [];
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return { valid: false, errors: ['Payload must be an object'] };
  }
  const p = payload as Partial<CanonicalJobPosting>;

  if (!isNonEmptyString(p.job_uuid)) errors.push('job_uuid must be a non-empty string');

  if (!isNonEmptyString(p.company_name)) {
    errors.push('company_name must be a non-empty string');
  } else if (PLACEHOLDER_COMPANY_NAMES.has(p.company_name.trim().toLowerCase())) {
    errors.push('company_name cannot be a generic placeholder');
  }

  if (!isNonEmptyString(p.role_title)) {
    errors.push('role_title must be a non-empty string');
  } else if (PLACEHOLDER_ROLE_TITLES.has(p.role_title.trim().toLowerCase())) {
    errors.push('role_title cannot be a generic placeholder');
  }

  if (!isNonEmptyString(p.channel_type) || !(CANONICAL_CHANNEL_TYPES as readonly string[]).includes(p.channel_type)) {
    errors.push(`channel_type must be one of: ${CANONICAL_CHANNEL_TYPES.join(', ')}`);
  }

  if (!p.application_target || typeof p.application_target !== 'object') {
    errors.push('application_target must be an object');
  } else {
    const webUrl = p.application_target.web_url;
    const hasWeb = isNonEmptyString(webUrl);
    if (hasWeb) {
      try {
        const parsed = new URL(webUrl.trim());
        if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
          errors.push(`application_target.web_url must use http or https protocol, got '${parsed.protocol}'`);
        }
      } catch {
        errors.push('application_target.web_url must be a valid URL');
      }
    }
    const emailAddr = p.application_target.email_target?.to_address;
    const hasEmail = isNonEmptyString(emailAddr) && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(emailAddr.trim());
    if (!hasWeb && !hasEmail) {
      errors.push('application_target must have either a valid web_url or email_target.to_address');
    }
  }

  if (!p.provenance || typeof p.provenance !== 'object') {
    errors.push('provenance must be an object');
  } else {
    if (typeof p.provenance.telegram_chat_id !== 'number') errors.push('provenance.telegram_chat_id must be a number');
    if (typeof p.provenance.telegram_message_id !== 'number') errors.push('provenance.telegram_message_id must be a number');
    if (!isNonEmptyString(p.provenance.captured_at)) errors.push('provenance.captured_at must be provided');
  }

  return { valid: errors.length === 0, errors };
}

/**
 * Validates CandidateMasterProfile schema compliance.
 */
export function validateCandidateProfile(profile: unknown): { valid: boolean; errors: string[] } {
  const errors: string[] = [];
  if (!profile || typeof profile !== 'object' || Array.isArray(profile)) {
    return { valid: false, errors: ['Profile must be an object'] };
  }
  const p = profile as Partial<CandidateMasterProfile>;

  if (!isNonEmptyString(p.factual_identity?.full_legal_name)) {
    errors.push('factual_identity.full_legal_name is required');
  }
  if (!isNonEmptyString(p.factual_identity?.first_name)) {
    errors.push('factual_identity.first_name is required');
  }
  if (!isNonEmptyString(p.factual_identity?.last_name)) {
    errors.push('factual_identity.last_name is required');
  }
  if (!isNonEmptyString(p.factual_identity?.citizenship)) {
    errors.push('factual_identity.citizenship is required');
  }

  if (!isNonEmptyString(p.contact?.primary_email) || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(p.contact.primary_email.trim())) {
    errors.push('contact.primary_email must be a valid email address');
  }
  if (!isNonEmptyString(p.contact?.phone_number)) {
    errors.push('contact.phone_number is required');
  }
  if (!isNonEmptyString(p.contact?.current_city)) {
    errors.push('contact.current_city is required');
  }
  if (!isNonEmptyString(p.contact?.country)) {
    errors.push('contact.country is required');
  }

  if (!Array.isArray(p.factual_education) || p.factual_education.length === 0) {
    errors.push('factual_education must be a non-empty array');
  } else {
    p.factual_education.forEach((edu, idx) => {
      if (!edu || typeof edu !== 'object') {
        errors.push(`factual_education[${idx}] must be an object`);
        return;
      }
      if (!isNonEmptyString(edu.institution)) errors.push(`factual_education[${idx}].institution is required`);
      if (!isNonEmptyString(edu.degree)) errors.push(`factual_education[${idx}].degree is required`);
      if (!isNonEmptyString(edu.field_of_study)) errors.push(`factual_education[${idx}].field_of_study is required`);
      if (
        typeof edu.graduation_year !== 'number' ||
        !Number.isInteger(edu.graduation_year) ||
        edu.graduation_year < 1950 ||
        edu.graduation_year > 2100
      ) {
        errors.push(`factual_education[${idx}].graduation_year must be an integer between 1950 and 2100`);
      }
    });
  }

  if (!Array.isArray(p.factual_experience)) {
    errors.push('factual_experience must be an array');
  } else {
    p.factual_experience.forEach((exp, idx) => {
      if (!exp || typeof exp !== 'object') {
        errors.push(`factual_experience[${idx}] must be an object`);
        return;
      }
      if (!isNonEmptyString(exp.company)) errors.push(`factual_experience[${idx}].company is required`);
      if (!isNonEmptyString(exp.role)) errors.push(`factual_experience[${idx}].role is required`);
      if (!isNonEmptyString(exp.start_date)) errors.push(`factual_experience[${idx}].start_date is required`);
    });
  }

  if (
    !p.skills?.primary_technical ||
    !Array.isArray(p.skills.primary_technical) ||
    p.skills.primary_technical.length === 0 ||
    p.skills.primary_technical.some((s) => !isNonEmptyString(s))
  ) {
    errors.push('skills.primary_technical must be a non-empty array of non-empty strings');
  }

  if (p.role_overrides !== undefined) {
    if (!p.role_overrides || typeof p.role_overrides !== 'object' || Array.isArray(p.role_overrides)) {
      errors.push('role_overrides must be a plain object mapping role names to override specs');
    } else {
      for (const [roleKey, spec] of Object.entries(p.role_overrides)) {
        if (!spec || typeof spec !== 'object' || Array.isArray(spec)) {
          errors.push(`role_overrides['${roleKey}'] must be an object`);
          continue;
        }
        if (spec.default_resume !== undefined && typeof spec.default_resume !== 'string') {
          errors.push(`role_overrides['${roleKey}'].default_resume must be a string`);
        }
        if (spec.preferred_template !== undefined && typeof spec.preferred_template !== 'string') {
          errors.push(`role_overrides['${roleKey}'].preferred_template must be a string`);
        }
        if (spec.summary_focus !== undefined && typeof spec.summary_focus !== 'string') {
          errors.push(`role_overrides['${roleKey}'].summary_focus must be a string`);
        }
        if (
          spec.highlighted_skills !== undefined &&
          (!Array.isArray(spec.highlighted_skills) || spec.highlighted_skills.some((s) => !isNonEmptyString(s)))
        ) {
          errors.push(`role_overrides['${roleKey}'].highlighted_skills must be an array of non-empty strings`);
        }
      }
    }
  }

  return { valid: errors.length === 0, errors };
}
