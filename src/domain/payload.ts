import crypto from 'node:crypto';
import type { CandidateMasterProfile } from '../config/schemas.ts';

const TRACKING_QUERY_PARAMS = new Set([
  'utm_source',
  'utm_medium',
  'utm_campaign',
  'utm_term',
  'utm_content',
  'utm_id',
  'fbclid',
  'gclid',
  'dclid',
  'msclkid',
  'yclid',
  'mc_cid',
  'mc_eid',
  'igshid',
  'si',
  '_hsenc',
  '_hsmi',
  'mkt_tok',
  'ref_src',
]);

/**
 * Normalizes a URL for deduplication:
 * - Lowercases scheme and host only (via URL parser)
 * - Preserves case-sensitive pathnames and non-tracking query param keys/values
 * - Strips URL hash fragment and known tracking parameters (utm_*, fbclid, gclid, etc.)
 * - Sorts remaining query parameters deterministically
 * - Strips trailing slashes on non-root pathnames
 */
export function normalizeCanonicalUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed.toLowerCase() === 'no_target') {
    return 'no_target';
  }
  if (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(trimmed)) {
    return trimmed.toLowerCase();
  }

  try {
    const parsed = new URL(trimmed);
    parsed.hash = '';
    const keysToDelete: string[] = [];
    for (const key of parsed.searchParams.keys()) {
      const lowerKey = key.toLowerCase();
      if (lowerKey.startsWith('utm_') || TRACKING_QUERY_PARAMS.has(lowerKey)) {
        keysToDelete.push(key);
      }
    }
    for (const key of keysToDelete) {
      parsed.searchParams.delete(key);
    }
    parsed.searchParams.sort();

    if (parsed.pathname.length > 1) {
      parsed.pathname = parsed.pathname.replace(/\/+$/, '') || '/';
    }

    return parsed.toString();
  } catch {
    return trimmed.replace(/\/+$/, '');
  }
}

/**
 * Computes candidate-scoped fingerprint for deduplication when profile is available.
 */
export function computeDedupProfileFingerprint(profile?: CandidateMasterProfile | null): string {
  if (!profile) return 'default_candidate';
  const email = profile.contact?.primary_email?.trim().toLowerCase() || '';
  const name = profile.factual_identity?.full_legal_name?.trim().toLowerCase() || '';
  const phone = profile.contact?.phone_number?.replace(/[\s\-().]/g, '').trim().toLowerCase() || '';
  return crypto.createHash('sha256').update(`${name}::${email}::${phone}`, 'utf8').digest('hex');
}

/**
 * Computes canonical deduplication hash:
 * SHA256(profile_fingerprint :: canonical_url :: company_name :: role_title)
 *
 * Per CONF-07 / AS-07: Applicant Telegram user_id MUST NOT affect the dedup hash,
 * so two authorized admins posting the same role for the same candidate share one hash.
 */
export function computeDedupHash(
  applicantIdOrFingerprint: number | string,
  targetUrl: string,
  company: string,
  role: string,
  profileFingerprint?: string
): string {
  const fp =
    profileFingerprint && profileFingerprint.trim().length > 0
      ? profileFingerprint.trim()
      : typeof applicantIdOrFingerprint === 'string' && applicantIdOrFingerprint.trim().length > 0
        ? applicantIdOrFingerprint.trim()
        : 'default_candidate';

  const normUrl = normalizeCanonicalUrl(targetUrl);
  const normCompany = company.trim().toLowerCase().replace(/[^a-z0-9]/g, '');
  const normRole = role.trim().toLowerCase().replace(/[^a-z0-9]/g, '');

  const raw = `${fp}::${normUrl}::${normCompany}::${normRole}`;
  return crypto.createHash('sha256').update(raw, 'utf8').digest('hex');
}

/**
 * Normalizes company and role names for filesystem and display purposes.
 */
export function sanitizeNameForFilename(name: string): string {
  const cleaned = name
    .trim()
    .replace(/[^\w\s-]/g, '')
    .replace(/\s+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 40);
  return cleaned || 'Unknown';
}
