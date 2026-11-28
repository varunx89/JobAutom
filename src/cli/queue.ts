import type { DatabaseSync } from 'node:sqlite';
import { QueueRepository } from '../db/queueRepo.ts';

export function showQueue(db: DatabaseSync, limit: number = 20): void {
  const repo = new QueueRepository(db);
  const jobs = repo.listJobs(limit);

  console.log(`================================================================================`);
  console.log(`ID    | TICKET       | STATUS                       | COMPANY           | ROLE`);
  console.log(`------+--------------+------------------------------+-------------------+-------------`);
  for (const j of jobs) {
    const idStr = String(j.queue_id).padEnd(5);
    const ticketStr = `#JOB-${j.job_uuid.slice(0, 8)}`.padEnd(12);
    const statusStr = j.status.padEnd(28);
    const companyStr = (j.company_name || '').slice(0, 17).padEnd(17);
    const roleStr = (j.role_title || '').slice(0, 20);
    console.log(`${idStr} | ${ticketStr} | ${statusStr} | ${companyStr} | ${roleStr}`);
  }
  console.log(`================================================================================`);
}
