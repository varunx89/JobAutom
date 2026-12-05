import fs from 'node:fs';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { scrubSecrets } from '../archiver/scrubber.ts';
import {
  DEFAULT_MAX_PEEK_BYTES,
  readZipEntry,
  readZipIndex,
  type ZipEntryInfo,
} from '../archiver/zipReader.ts';
import { parseSqliteTimestampMs, QueueRepository, type QueueJobRecord } from '../db/queueRepo.ts';
import { CanonicalState } from '../domain/states.ts';
import { scrubCardSecrets } from '../telegram/cards.ts';

export type ArchiveWindow = '24h' | '5d';
export type ArchiveScope = 'done' | 'aborted' | 'all';
export type ArchiveEntryKind = 'markdown' | 'json' | 'jsonl' | 'log' | 'tex' | 'image' | 'pdf' | 'binary';

export interface ArchivedEntrySummary {
  path: string;
  displayPath: string;
  name: string;
  group: string;
  kind: ArchiveEntryKind;
  mimeType: string;
  compressedSize: number;
  uncompressedSize: number;
  method: number;
}

export interface ArchivedJobSummary {
  jobUuid: string;
  shortUuid: string;
  shortCode: string | null;
  companyName: string;
  roleTitle: string;
  status: string;
  channelType: string;
  archivedAt: string;
  archiveFilename: string;
  archiveSizeBytes: number;
  entryCount: number;
  entries: ArchivedEntrySummary[];
}

export interface ArchiveListingResult {
  window: ArchiveWindow;
  scope: ArchiveScope;
  cutoffIso: string;
  jobs: ArchivedJobSummary[];
}

const MAX_TEXT_PEEK_BYTES = 2 * 1024 * 1024;

export function parseArchiveWindow(raw: string | null | undefined): ArchiveWindow {
  return raw === '5d' ? '5d' : '24h';
}

export function parseArchiveScope(raw: string | null | undefined): ArchiveScope {
  if (raw === 'aborted' || raw === 'all') return raw;
  return 'done';
}

export function classifyEntry(displayPath: string): { kind: ArchiveEntryKind; mimeType: string; group: string; order: number } {
  const lower = displayPath.toLowerCase();
  const ext = path.extname(lower);
  let kind: ArchiveEntryKind = 'binary';
  let mimeType = 'application/octet-stream';

  if (ext === '.md') {
    kind = 'markdown';
    mimeType = 'text/markdown; charset=utf-8';
  } else if (ext === '.json') {
    kind = 'json';
    mimeType = 'application/json; charset=utf-8';
  } else if (ext === '.jsonl') {
    kind = 'jsonl';
    mimeType = 'text/plain; charset=utf-8';
  } else if (ext === '.log' || ext === '.txt') {
    kind = 'log';
    mimeType = 'text/plain; charset=utf-8';
  } else if (ext === '.tex') {
    kind = 'tex';
    mimeType = 'text/plain; charset=utf-8';
  } else if (ext === '.png') {
    kind = 'image';
    mimeType = 'image/png';
  } else if (ext === '.jpg' || ext === '.jpeg') {
    kind = 'image';
    mimeType = 'image/jpeg';
  } else if (ext === '.webp') {
    kind = 'image';
    mimeType = 'image/webp';
  } else if (ext === '.pdf') {
    kind = 'pdf';
    mimeType = 'application/pdf';
  }

  if (lower.startsWith('screenshots/') || kind === 'image') {
    return { kind, mimeType, group: 'Screenshots', order: 20 };
  }
  if (kind === 'pdf' || kind === 'tex') {
    return { kind, mimeType, group: 'Resume', order: 30 };
  }
  if (lower === 'jd.md' || lower === 'input_jd.md') {
    return { kind, mimeType, group: 'Overview', order: 10 };
  }
  if (lower.startsWith('logs/') || kind === 'log' || kind === 'jsonl') {
    return { kind, mimeType, group: 'Logs', order: 50 };
  }
  return { kind, mimeType, group: 'Data & Manifest', order: 40 };
}

function isWithinDirectory(candidatePath: string, rootDir: string): boolean {
  const resolvedRoot = path.resolve(rootDir);
  const resolvedCandidate = path.resolve(candidatePath);
  return (
    resolvedCandidate === resolvedRoot ||
    resolvedCandidate.startsWith(resolvedRoot + path.sep)
  );
}

function findAbortedEvidenceZip(archiveDir: string, jobUuid: string): string | null {
  const abortedDir = path.join(archiveDir, 'aborted');
  if (!fs.existsSync(abortedDir)) return null;

  const shortUuid = jobUuid.slice(0, 8).toLowerCase();
  const needle = `_${shortUuid}_evidence.zip`;
  let matches: Array<{ fullPath: string; mtimeMs: number }> = [];

  try {
    for (const fileName of fs.readdirSync(abortedDir)) {
      if (fileName.toLowerCase().endsWith(needle)) {
        const fullPath = path.join(abortedDir, fileName);
        const st = fs.statSync(fullPath);
        if (st.isFile()) {
          matches.push({ fullPath, mtimeMs: st.mtimeMs });
        }
      }
    }
  } catch {
    return null;
  }

  if (matches.length === 0) return null;
  matches.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return matches[0].fullPath;
}

/**
 * Resolves the on-disk ZIP archive path for a DONE or ABORTED job, strictly bounded under `archiveDir`.
 */
export function resolveJobArchiveZipPath(job: QueueJobRecord, archiveDir: string): string | null {
  if (job.status === CanonicalState.DONE) {
    if (!job.archive_path) return null;
    const resolved = path.resolve(job.archive_path);
    if (!isWithinDirectory(resolved, archiveDir)) return null;
    return fs.existsSync(resolved) ? resolved : null;
  }

  if (job.status === CanonicalState.ABORTED) {
    const resolved = findAbortedEvidenceZip(archiveDir, job.job_uuid);
    if (!resolved || !isWithinDirectory(resolved, archiveDir)) return null;
    return resolved;
  }

  return null;
}

function summarizeEntries(entries: ZipEntryInfo[]): ArchivedEntrySummary[] {
  return entries
    .map((entry) => {
      const meta = classifyEntry(entry.displayPath);
      return {
        entryOrder: meta.order,
        summary: {
          path: entry.name,
          displayPath: entry.displayPath,
          name: path.basename(entry.displayPath),
          group: meta.group,
          kind: meta.kind,
          mimeType: meta.mimeType,
          compressedSize: entry.compressedSize,
          uncompressedSize: entry.uncompressedSize,
          method: entry.method,
        },
      };
    })
    .sort((a, b) => a.entryOrder - b.entryOrder || a.summary.displayPath.localeCompare(b.summary.displayPath))
    .map((item) => item.summary);
}

/**
 * Lists recent archived jobs aggregated with their ZIP Central Directory entries (no extraction).
 */
export async function listRecentArchivedJobs(
  db: DatabaseSync,
  archiveDir: string,
  options: { window?: ArchiveWindow; scope?: ArchiveScope; nowMs?: number } = {}
): Promise<ArchiveListingResult> {
  const window = options.window ?? '24h';
  const scope = options.scope ?? 'done';
  const nowMs = options.nowMs ?? Date.now();
  const windowMs = (window === '5d' ? 5 : 1) * 24 * 60 * 60 * 1000;
  const cutoffMs = nowMs - windowMs;

  const targetStatuses: string[] =
    scope === 'done'
      ? [CanonicalState.DONE]
      : scope === 'aborted'
        ? [CanonicalState.ABORTED]
        : [CanonicalState.DONE, CanonicalState.ABORTED];

  const placeholders = targetStatuses.map(() => '?').join(', ');
  const rows = db
    .prepare(
      `SELECT * FROM queue_jobs WHERE status IN (${placeholders}) ORDER BY status_updated_at DESC, updated_at DESC LIMIT 200`
    )
    .all(...targetStatuses) as unknown as QueueJobRecord[];

  const jobs: ArchivedJobSummary[] = [];

  for (const row of rows) {
    const zipPath = resolveJobArchiveZipPath(row, archiveDir);
    if (!zipPath) continue;

    let tsMs = parseSqliteTimestampMs(row.status_updated_at || row.updated_at);
    if (!tsMs) {
      try {
        tsMs = fs.statSync(zipPath).mtimeMs;
      } catch {
        tsMs = 0;
      }
    }
    if (tsMs < cutoffMs) continue;

    try {
      const index = await readZipIndex(zipPath);
      const entries = summarizeEntries(index.entries);
      jobs.push({
        jobUuid: row.job_uuid,
        shortUuid: row.job_uuid.slice(0, 8),
        shortCode: typeof row.short_code === 'string' && row.short_code.trim() ? row.short_code.trim() : null,
        companyName: scrubCardSecrets(row.company_name),
        roleTitle: scrubCardSecrets(row.role_title),
        status: row.status,
        channelType: row.channel_type,
        archivedAt: row.status_updated_at || row.updated_at,
        archiveFilename: path.basename(zipPath),
        archiveSizeBytes: index.fileSizeBytes,
        entryCount: entries.length,
        entries,
      });
    } catch {
      // Skip unreadable or partially written ZIPs cleanly
    }
  }

  return {
    window,
    scope,
    cutoffIso: new Date(cutoffMs).toISOString(),
    jobs,
  };
}

export interface PeekEntryResponse {
  mimeType: string;
  body: Buffer;
  truncated: boolean;
  uncompressedSize: number;
  displayPath: string;
}

/**
 * Reads and prepares a single ZIP entry for inline browser preview without disk extraction.
 */
export async function peekJobArchiveEntry(
  db: DatabaseSync,
  archiveDir: string,
  jobId: string,
  entryPath: string
): Promise<{ status: 200; payload: PeekEntryResponse } | { status: 400 | 404 | 409; error: string }> {
  const repo = new QueueRepository(db);
  let job: QueueJobRecord | null = null;
  try {
    job = repo.getByShortUuid(jobId);
  } catch (err: any) {
    return { status: 409, error: err?.message ?? 'Ambiguous job ID' };
  }

  if (!job) {
    return { status: 404, error: 'Job not found' };
  }

  const zipPath = resolveJobArchiveZipPath(job, archiveDir);
  if (!zipPath) {
    return { status: 404, error: 'Archive not found for this job' };
  }

  const meta = classifyEntry(entryPath);
  const maxBytes =
    meta.kind === 'log' || meta.kind === 'jsonl' || meta.kind === 'markdown' || meta.kind === 'tex' || meta.kind === 'json'
      ? MAX_TEXT_PEEK_BYTES
      : DEFAULT_MAX_PEEK_BYTES;

  const entryResult = await readZipEntry(zipPath, entryPath, { maxBytes });
  if (!entryResult) {
    return { status: 404, error: 'Entry not found in archive' };
  }

  const resolvedMeta = classifyEntry(entryResult.entry.displayPath);
  let body = entryResult.data;

  // Defense-in-depth scrubbing for log & trace entries
  if (resolvedMeta.kind === 'log' || resolvedMeta.kind === 'jsonl') {
    const scrubbed = scrubCardSecrets(scrubSecrets(body.toString('utf8')));
    body = Buffer.from(scrubbed, 'utf8');
  }

  return {
    status: 200,
    payload: {
      mimeType: resolvedMeta.mimeType,
      body,
      truncated: entryResult.truncated,
      uncompressedSize: entryResult.entry.uncompressedSize,
      displayPath: entryResult.entry.displayPath,
    },
  };
}
