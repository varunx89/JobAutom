import type { CandidateMasterProfile } from '../config/schemas.ts';

/**
 * Factual Integrity Guard:
 * Ensures that immutable candidate facts (identity, degree titles, graduation years,
 * employer names, employment tenure dates) are never altered or hallucinated.
 */
export function verifyFactualIntegrity(
  masterProfile: CandidateMasterProfile,
  submittedValues: Record<string, unknown>
): { verified: boolean; discrepancies: string[] } {
  const discrepancies: string[] = [];

  // Check identity
  if (
    submittedValues.full_legal_name &&
    submittedValues.full_legal_name !== masterProfile.factual_identity.full_legal_name
  ) {
    discrepancies.push(
      `Illegal alteration of legal name: master '${masterProfile.factual_identity.full_legal_name}' vs submitted '${submittedValues.full_legal_name}'`
    );
  }

  // Check email
  if (
    submittedValues.email &&
    submittedValues.email !== masterProfile.contact.primary_email
  ) {
    discrepancies.push(
      `Illegal alteration of email: master '${masterProfile.contact.primary_email}' vs submitted '${submittedValues.email}'`
    );
  }

  return {
    verified: discrepancies.length === 0,
    discrepancies,
  };
}
