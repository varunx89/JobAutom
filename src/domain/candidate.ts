import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  validateCandidateProfile,
  type CandidateMasterProfile,
  type RoleOverrideSpec,
} from '../config/schemas.ts';

function normStr(val: unknown): string {
  return typeof val === 'string' ? val.trim().toLowerCase() : '';
}

function normPhone(val: unknown): string {
  if (typeof val !== 'string') return '';
  return val.replace(/[\s\-().]/g, '').trim().toLowerCase();
}

/**
 * Loads and validates the real candidate profile from ${configDir}/candidate_profile.json.
 * Fails closed when the file is missing, invalid JSON, or fails schema validation.
 */
export function loadCandidateProfile(configDir?: string): CandidateMasterProfile {
  const dir =
    configDir ||
    process.env.JOBAUTOM_CONFIG_DIR ||
    path.resolve(process.cwd(), 'config');
  const profilePath = path.join(dir, 'candidate_profile.json');

  if (!fs.existsSync(profilePath)) {
    throw new Error(
      `Candidate profile missing (ENOENT): expected ${profilePath}. Fail-closed: cannot run without a real candidate_profile.json.`
    );
  }

  let parsed: unknown;
  try {
    const raw = fs.readFileSync(profilePath, 'utf8');
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new Error(
      `Failed to parse candidate_profile.json at ${profilePath}: ${err instanceof Error ? err.message : String(err)}`
    );
  }

  const validation = validateCandidateProfile(parsed);
  if (!validation.valid) {
    throw new Error(
      `Invalid candidate_profile.json at ${profilePath}: ${validation.errors.join('; ')}`
    );
  }

  return parsed as CandidateMasterProfile;
}

export const loadAndValidateCandidateProfile = loadCandidateProfile;
export const readCandidateProfile = loadCandidateProfile;

/**
 * Resolves role_overrides for a given job role title (exact match first, then substring match).
 */
export function resolveRoleOverride(
  profile: CandidateMasterProfile,
  roleTitle?: string | null
): RoleOverrideSpec | null {
  if (!profile.role_overrides || !roleTitle || typeof roleTitle !== 'string') {
    return null;
  }
  const target = roleTitle.trim().toLowerCase();
  if (!target) return null;

  const entries = Object.entries(profile.role_overrides);
  // 1. Exact case-insensitive match
  for (const [key, spec] of entries) {
    if (key.trim().toLowerCase() === target) {
      return spec;
    }
  }

  // 2. Substring match (prefer longest matching key)
  let bestMatch: { len: number; spec: RoleOverrideSpec } | null = null;
  for (const [key, spec] of entries) {
    const k = key.trim().toLowerCase();
    if (!k) continue;
    if (target.includes(k) || k.includes(target)) {
      if (!bestMatch || k.length > bestMatch.len) {
        bestMatch = { len: k.length, spec };
      }
    }
  }

  return bestMatch ? bestMatch.spec : null;
}

export const applyRoleOverride = resolveRoleOverride;
export const getRoleProfileOverrides = resolveRoleOverride;

/**
 * Computes a deterministic candidate fingerprint for candidate-scoped deduplication and ledger checks.
 */
export function computeProfileFingerprint(profile: CandidateMasterProfile): string {
  const canonical = [
    normStr(profile.factual_identity?.full_legal_name),
    normStr(profile.contact?.primary_email),
    normPhone(profile.contact?.phone_number),
  ].join('::');
  return crypto.createHash('sha256').update(canonical, 'utf8').digest('hex');
}

/**
 * Factual Integrity Guard:
 * Ensures that immutable candidate facts (identity, contact, education, degrees,
 * graduation years, employers, employment tenure dates) are never altered or hallucinated.
 */
export function verifyFactualIntegrity(
  masterProfile: CandidateMasterProfile,
  submittedValues: Record<string, unknown>
): { verified: boolean; discrepancies: string[] } {
  const discrepancies: string[] = [];
  if (!submittedValues || typeof submittedValues !== 'object') {
    return { verified: false, discrepancies: ['Submitted values must be an object'] };
  }

  // 1. Identity checks
  const submittedFullName =
    submittedValues.full_legal_name ?? submittedValues.legal_name ?? submittedValues.name;
  if (submittedFullName !== undefined && submittedFullName !== null && String(submittedFullName).trim() !== '') {
    if (normStr(submittedFullName) !== normStr(masterProfile.factual_identity.full_legal_name)) {
      discrepancies.push(
        `Illegal alteration of legal name: master '${masterProfile.factual_identity.full_legal_name}' vs submitted '${submittedFullName}'`
      );
    }
  }

  if (submittedValues.first_name !== undefined && submittedValues.first_name !== null && String(submittedValues.first_name).trim() !== '') {
    if (normStr(submittedValues.first_name) !== normStr(masterProfile.factual_identity.first_name)) {
      discrepancies.push(
        `Illegal alteration of first_name: master '${masterProfile.factual_identity.first_name}' vs submitted '${submittedValues.first_name}'`
      );
    }
  }

  if (submittedValues.last_name !== undefined && submittedValues.last_name !== null && String(submittedValues.last_name).trim() !== '') {
    if (normStr(submittedValues.last_name) !== normStr(masterProfile.factual_identity.last_name)) {
      discrepancies.push(
        `Illegal alteration of last_name: master '${masterProfile.factual_identity.last_name}' vs submitted '${submittedValues.last_name}'`
      );
    }
  }

  // 2. Contact checks (email, phone)
  const submittedEmail = submittedValues.email ?? submittedValues.primary_email;
  if (submittedEmail !== undefined && submittedEmail !== null && String(submittedEmail).trim() !== '') {
    if (normStr(submittedEmail) !== normStr(masterProfile.contact.primary_email)) {
      discrepancies.push(
        `Illegal alteration of email: master '${masterProfile.contact.primary_email}' vs submitted '${submittedEmail}'`
      );
    }
  }

  const submittedPhone = submittedValues.phone ?? submittedValues.phone_number;
  if (submittedPhone !== undefined && submittedPhone !== null && String(submittedPhone).trim() !== '') {
    if (normPhone(submittedPhone) !== normPhone(masterProfile.contact.phone_number)) {
      discrepancies.push(
        `Illegal alteration of phone_number: master '${masterProfile.contact.phone_number}' vs submitted '${submittedPhone}'`
      );
    }
  }

  // 3. Education checks (correlate all supplied fields against a single consistent factual_education entry)
  const checkEducationEntry = (entry: Record<string, unknown>, prefix = '') => {
    const inst = entry.institution ?? entry.university ?? entry.university_name;
    const degree = entry.degree;
    const field = entry.field_of_study ?? entry.major;
    const gradYear = entry.graduation_year ?? entry.grad_year;

    let matchedEntries = masterProfile.factual_education;

    if (inst !== undefined && inst !== null && String(inst).trim() !== '') {
      const matched = matchedEntries.filter((e) => normStr(e.institution) === normStr(inst));
      if (matched.length === 0) {
        discrepancies.push(`${prefix}Illegal alteration of institution: '${inst}' is not in factual_education`);
      } else {
        matchedEntries = matched;
      }
    }

    if (degree !== undefined && degree !== null && String(degree).trim() !== '') {
      const matched = matchedEntries.filter((e) => normStr(e.degree) === normStr(degree));
      if (matched.length === 0) {
        discrepancies.push(`${prefix}Illegal alteration of degree: '${degree}' does not match factual_education`);
      } else {
        matchedEntries = matched;
      }
    }

    if (field !== undefined && field !== null && String(field).trim() !== '') {
      const matched = matchedEntries.filter((e) => normStr(e.field_of_study) === normStr(field));
      if (matched.length === 0) {
        discrepancies.push(`${prefix}Illegal alteration of field_of_study: '${field}' does not match factual_education`);
      } else {
        matchedEntries = matched;
      }
    }

    if (gradYear !== undefined && gradYear !== null && String(gradYear).trim() !== '') {
      const yrNum = Number(gradYear);
      const matched = Number.isInteger(yrNum)
        ? matchedEntries.filter((e) => e.graduation_year === yrNum)
        : [];
      if (matched.length === 0) {
        discrepancies.push(`${prefix}Illegal alteration of graduation_year: '${gradYear}' does not match factual_education`);
      } else {
        matchedEntries = matched;
      }
    }
  };

  checkEducationEntry(submittedValues);
  if (Array.isArray(submittedValues.education)) {
    submittedValues.education.forEach((item, idx) => {
      if (item && typeof item === 'object') {
        checkEducationEntry(item as Record<string, unknown>, `education[${idx}]: `);
      }
    });
  }

  // 4. Experience checks (correlate all supplied fields against a single consistent factual_experience entry)
  const checkExperienceEntry = (
    entry: Record<string, unknown>,
    allowGenericCompanyField: boolean,
    prefix = ''
  ) => {
    const employerVal =
      entry.recent_company ??
      entry.employer ??
      entry.experience_company ??
      (allowGenericCompanyField ? entry.company : undefined);
    const roleVal =
      entry.recent_role ??
      entry.experience_role ??
      (allowGenericCompanyField ? (entry.role ?? entry.title) : undefined);
    const startDate = entry.start_date;
    const endDate = entry.end_date;

    let matchedExps = masterProfile.factual_experience;
    if (employerVal !== undefined && employerVal !== null && String(employerVal).trim() !== '') {
      const matched = matchedExps.filter((e) => normStr(e.company) === normStr(employerVal));
      if (matched.length === 0) {
        discrepancies.push(
          `${prefix}Illegal alteration of employer/company: '${employerVal}' is not in factual_experience`
        );
      } else {
        matchedExps = matched;
      }
    }

    if (roleVal !== undefined && roleVal !== null && String(roleVal).trim() !== '') {
      const matched = matchedExps.filter((e) => normStr(e.role) === normStr(roleVal));
      if (matched.length === 0) {
        discrepancies.push(
          `${prefix}Illegal alteration of role/title: '${roleVal}' does not match factual_experience`
        );
      } else {
        matchedExps = matched;
      }
    }

    if (startDate !== undefined && startDate !== null && String(startDate).trim() !== '') {
      const matched = matchedExps.filter((e) => normStr(e.start_date) === normStr(startDate));
      if (matched.length === 0) {
        discrepancies.push(
          `${prefix}Illegal alteration of start_date: '${startDate}' does not match factual_experience`
        );
      } else {
        matchedExps = matched;
      }
    }

    if (endDate !== undefined && endDate !== null && String(endDate).trim() !== '') {
      const matched = matchedExps.filter(
        (e) => e.end_date !== null && normStr(e.end_date) === normStr(endDate)
      );
      if (matched.length === 0) {
        discrepancies.push(
          `${prefix}Illegal alteration of end_date: '${endDate}' does not match factual_experience`
        );
      } else {
        matchedExps = matched;
      }
    }
  };

  checkExperienceEntry(submittedValues, false);
  if (Array.isArray(submittedValues.experience)) {
    submittedValues.experience.forEach((item, idx) => {
      if (item && typeof item === 'object') {
        checkExperienceEntry(item as Record<string, unknown>, true, `experience[${idx}]: `);
      }
    });
  }

  return {
    verified: discrepancies.length === 0,
    discrepancies,
  };
}
