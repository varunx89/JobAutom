import type { DatabaseSync } from 'node:sqlite';
import { QueueRepository } from '../db/queueRepo.ts';
import { getAuditEventsForJob } from '../db/auditRepo.ts';

export function inspectJob(db: DatabaseSync, identifier: string): void {
  const repo = new QueueRepository(db);
  const cleanId = identifier.replace('#JOB-', '').trim();

  const all = repo.listJobs(100);
  const job = all.find((j) => j.job_uuid.startsWith(cleanId));

  if (!job) {
    console.error(`Error: Job not found for identifier: ${identifier}`);
    process.exitCode = 1;
    return;
  }

  const events = getAuditEventsForJob(db, job.job_uuid);

  console.log(`================================================================================`);
  console.log(`                       JOB INSPECTION: #JOB-${job.job_uuid.slice(0, 8)}`);
  console.log(`================================================================================`);
  console.log(JSON.stringify(job, null, 2));
  console.log(`\n--- AUDIT EVENT TRACE (${events.length} events) ---`);
  for (const e of events) {
    console.log(`[${e.occurred_at}] ${e.from_state || 'NONE'} -> ${e.to_state} (by ${e.triggered_by})`);
    if (e.event_data_json) {
      console.log(`   Data: ${e.event_data_json}`);
    }
  }
  console.log(`================================================================================`);
}
