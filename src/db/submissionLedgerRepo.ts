import type { DatabaseSync } from 'node:sqlite';

export interface SubmissionLedgerRecord {
  ledger_id: number;
  job_uuid: string;
  dedup_hash: string;
  canonical_url: string | null;
  company_name: string;
  role_title: string;
  candidate_fingerprint: string;
  submission_confirmed_at: string;
  confirmed_by: number | null;
  archive_sha256: string | null;
  created_at: string;
}

export interface RecordSubmissionParams {
  jobUuid: string;
  dedupHash: string;
  canonicalUrl?: string | null;
  companyName: string;
  roleTitle: string;
  candidateFingerprint?: string;
  submissionConfirmedAt?: string | null;
  confirmedBy?: number | null;
  archiveSha256?: string | null;
}

export interface FindDuplicateSubmissionParams {
  dedupHash?: string;
  canonicalUrl?: string | null;
  companyName?: string;
  roleTitle?: string;
  candidateFingerprint?: string;
}

/**
 * Append-only external submission ledger repository.
 * Records confirmed submissions independently of queue_jobs FK constraints
 * so restored DB backups retain/rehydrate historical submission truth.
 * Intentionally provides NO update or delete methods.
 */
export class SubmissionLedgerRepo {
  private db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.db = db;
  }

  recordSubmission(params: RecordSubmissionParams): { inserted: boolean; record: SubmissionLedgerRecord } {
    const stmt = this.db.prepare(`
      INSERT OR IGNORE INTO submission_ledger (
        job_uuid, dedup_hash, canonical_url, company_name, role_title,
        candidate_fingerprint, submission_confirmed_at, confirmed_by, archive_sha256
      ) VALUES (?, ?, ?, ?, ?, ?, COALESCE(?, CURRENT_TIMESTAMP), ?, ?)
    `);

    const res = stmt.run(
      params.jobUuid,
      params.dedupHash,
      params.canonicalUrl ?? null,
      params.companyName,
      params.roleTitle,
      params.candidateFingerprint ?? '',
      params.submissionConfirmedAt ?? null,
      params.confirmedBy ?? null,
      params.archiveSha256 ?? null
    );

    const record = this.getByJobUuid(params.jobUuid)!;
    return {
      inserted: Number(res.changes) > 0,
      record,
    };
  }

  findDuplicate(params: FindDuplicateSubmissionParams): SubmissionLedgerRecord | null {
    if (params.dedupHash) {
      const byHash = this.db
        .prepare(`
          SELECT * FROM submission_ledger
          WHERE dedup_hash = ?
          ORDER BY ledger_id DESC
          LIMIT 1
        `)
        .get(params.dedupHash) as unknown as SubmissionLedgerRecord | undefined;
      if (byHash) return byHash;
    }

    if (params.canonicalUrl) {
      if (params.candidateFingerprint !== undefined) {
        const byUrlAndCandidate = this.db
          .prepare(`
            SELECT * FROM submission_ledger
            WHERE canonical_url = ?
              AND candidate_fingerprint = ?
            ORDER BY ledger_id DESC
            LIMIT 1
          `)
          .get(params.canonicalUrl, params.candidateFingerprint) as unknown as SubmissionLedgerRecord | undefined;
        if (byUrlAndCandidate) return byUrlAndCandidate;
      } else {
        const byUrl = this.db
          .prepare(`
            SELECT * FROM submission_ledger
            WHERE canonical_url = ?
            ORDER BY ledger_id DESC
            LIMIT 1
          `)
          .get(params.canonicalUrl) as unknown as SubmissionLedgerRecord | undefined;
        if (byUrl) return byUrl;
      }
    }

    if (params.companyName && params.roleTitle) {
      if (params.candidateFingerprint !== undefined) {
        const byCompanyRoleFp = this.db
          .prepare(`
            SELECT * FROM submission_ledger
            WHERE LOWER(TRIM(company_name)) = LOWER(TRIM(?))
              AND LOWER(TRIM(role_title)) = LOWER(TRIM(?))
              AND candidate_fingerprint = ?
            ORDER BY ledger_id DESC
            LIMIT 1
          `)
          .get(params.companyName, params.roleTitle, params.candidateFingerprint) as unknown as SubmissionLedgerRecord | undefined;
        if (byCompanyRoleFp) return byCompanyRoleFp;
      } else {
        const byCompanyRole = this.db
          .prepare(`
            SELECT * FROM submission_ledger
            WHERE LOWER(TRIM(company_name)) = LOWER(TRIM(?))
              AND LOWER(TRIM(role_title)) = LOWER(TRIM(?))
            ORDER BY ledger_id DESC
            LIMIT 1
          `)
          .get(params.companyName, params.roleTitle) as unknown as SubmissionLedgerRecord | undefined;
        if (byCompanyRole) return byCompanyRole;
      }
    }

    return null;
  }

  getByJobUuid(jobUuid: string): SubmissionLedgerRecord | null {
    const row = this.db
      .prepare('SELECT * FROM submission_ledger WHERE job_uuid = ?')
      .get(jobUuid);
    return (row as unknown as SubmissionLedgerRecord) || null;
  }

  listSubmissions(limit: number = 100, offset: number = 0): SubmissionLedgerRecord[] {
    return this.db
      .prepare('SELECT * FROM submission_ledger ORDER BY ledger_id DESC LIMIT ? OFFSET ?')
      .all(limit, offset) as unknown as SubmissionLedgerRecord[];
  }
}
