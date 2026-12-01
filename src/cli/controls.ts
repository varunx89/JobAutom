import fs from 'node:fs';
import type { DatabaseSync } from 'node:sqlite';
import { QueueRepository } from '../db/queueRepo.ts';
import { rebuildCatalog } from '../archiver/catalogRebuild.ts';
import { computeSha256 } from '../archiver/manifest.ts';

export function pauseQueue(db: DatabaseSync): void {
  const repo = new QueueRepository(db);
  repo.setQueuePaused(true);
  console.log('✅ Queue successfully PAUSED. No new jobs will be dequeued.');
}

export function resumeQueue(db: DatabaseSync): void {
  const repo = new QueueRepository(db);
  repo.setQueuePaused(false);
  console.log('✅ Queue successfully RESUMED. FIFO processing active.');
}

export function forceUnlock(db: DatabaseSync, reason: string = 'Operator force unlock via CLI'): void {
  const repo = new QueueRepository(db);
  const active = repo.getActiveJob();
  if (!active) {
    console.log('ℹ️ No active job holds the queue lock.');
    return;
  }
  repo.forceUnlock(active.job_uuid, 0, reason);
  console.log(`🔓 Emergency unlock successful: Job #JOB-${active.job_uuid.slice(0, 8)} marked ABORTED. Queue mutex released.`);
}

export function rebuildAppliedCatalog(db: DatabaseSync, archiveDir: string): void {
  const res = rebuildCatalog(db, archiveDir);
  console.log(`✅ Applied index rebuilt: ${res.rebuiltCount} completed application(s) indexed at ${res.catalogPath}`);
}

export function exportJobArchive(db: DatabaseSync, identifier: string, destPath?: string): void {
  const repo = new QueueRepository(db);
  const cleanId = identifier.replace('#JOB-', '').trim();
  const all = repo.listJobs(200);
  const job = all.find((j) => j.job_uuid.startsWith(cleanId));

  if (!job) {
    console.error(`Error: Job not found for identifier: ${identifier}`);
    process.exitCode = 1;
    return;
  }
  if (!job.archive_path || !fs.existsSync(job.archive_path)) {
    console.error(`Error: Archive not found on disk for #JOB-${job.job_uuid.slice(0, 8)}`);
    process.exitCode = 1;
    return;
  }
  if (job.archive_sha256) {
    const actualSha = computeSha256(job.archive_path);
    if (actualSha !== job.archive_sha256) {
      console.error(`Error: Archive checksum mismatch for #JOB-${job.job_uuid.slice(0, 8)}`);
      process.exitCode = 1;
      return;
    }
  }

  if (destPath) {
    fs.copyFileSync(job.archive_path, destPath);
    fs.chmodSync(destPath, 0o600);
    console.log(`✅ Exported verified archive for #JOB-${job.job_uuid.slice(0, 8)} to ${destPath}`);
  } else {
    console.log(job.archive_path);
  }
}
