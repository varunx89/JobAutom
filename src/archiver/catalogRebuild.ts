import fs from 'node:fs';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { computeSha256 } from './manifest.ts';

export interface AppliedCatalogEntry {
  job_uuid: string;
  company_name: string;
  role_title: string;
  applied_at: string;
  archive_filename: string;
  archive_sha256: string;
  verified: boolean;
}

/**
 * Rebuilds applied_index.json from the authoritative SQLite queue.db.
 */
export function rebuildCatalog(db: DatabaseSync, archiveDir: string): {
  rebuiltCount: number;
  catalogPath: string;
  entries: AppliedCatalogEntry[];
} {
  const stmt = db.prepare(`
    SELECT job_uuid, company_name, role_title, updated_at, archive_path, archive_sha256
    FROM queue_jobs
    WHERE status = 'DONE'
    ORDER BY updated_at DESC
  `);
  const rows = stmt.all() as any[];

  const entries: AppliedCatalogEntry[] = [];
  for (const r of rows) {
    const archivePath = r.archive_path || '';
    const exists = fs.existsSync(archivePath);
    let verified = false;

    if (exists && r.archive_sha256) {
      try {
        const hash = computeSha256(archivePath);
        verified = hash === r.archive_sha256;
      } catch {
        verified = false;
      }
    }

    entries.push({
      job_uuid: r.job_uuid,
      company_name: r.company_name,
      role_title: r.role_title,
      applied_at: r.updated_at,
      archive_filename: path.basename(archivePath),
      archive_sha256: r.archive_sha256 || '',
      verified,
    });
  }

  const catalogPath = path.join(archiveDir, 'applied_index.json');
  const tmpCatalogPath = `${catalogPath}.tmp.${process.pid}.${Date.now()}`;
  fs.writeFileSync(tmpCatalogPath, JSON.stringify(entries, null, 2), { mode: 0o600 });
  fs.renameSync(tmpCatalogPath, catalogPath);

  return {
    rebuiltCount: entries.length,
    catalogPath,
    entries,
  };
}
