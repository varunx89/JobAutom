import type { DatabaseSync } from 'node:sqlite';
import { QueueRepository } from '../db/queueRepo.ts';
import { rebuildCatalog } from '../archiver/catalogRebuild.ts';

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
