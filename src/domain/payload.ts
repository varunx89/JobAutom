import crypto from 'node:crypto';
import type { CanonicalJobPosting } from '../config/schemas.ts';

/**
 * Computes canonical deduplication hash:
 * SHA256(applicant_id || canonical_url || company_name || role_title)
 */
export function computeDedupHash(
  applicantId: number,
  targetUrl: string,
  company: string,
  role: string
): string {
  const normUrl = targetUrl.trim().toLowerCase().replace(/\/+$/, '');
  const normCompany = company.trim().toLowerCase().replace(/[^a-z0-9]/g, '');
  const normRole = role.trim().toLowerCase().replace(/[^a-z0-9]/g, '');

  const raw = `${applicantId}::${normUrl}::${normCompany}::${normRole}`;
  return crypto.createHash('sha256').update(raw, 'utf8').digest('hex');
}

/**
 * Normalizes company and role names for filesystem and display purposes.
 */
export function sanitizeNameForFilename(name: string): string {
  return name
    .trim()
    .replace(/[^\w\s-]/g, '')
    .replace(/\s+/g, '_')
    .slice(0, 40);
}
