import type { DatabaseSync } from 'node:sqlite';
import { QueueRepository } from '../db/queueRepo.ts';
import { getAuditEventsForJob } from '../db/auditRepo.ts';
import { scrubSecrets } from '../archiver/scrubber.ts';

function maskPii(text: string): string {
  let out = scrubSecrets(text);
  // Mask email addresses
  out = out.replace(/[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g, '[REDACTED_EMAIL]');
  // Mask phone numbers (7+ digits with optional +, spaces, dashes, parens)
  out = out.replace(/(?:\+?\d[\d\s\-().]{6,}\d)/g, (match) => {
    const digits = match.replace(/\D/g, '');
    // Avoid masking ISO timestamps or UUIDs
    if (digits.length >= 7 && digits.length <= 15 && !/^\d{4}-\d{2}-\d{2}/.test(match)) {
      return '[REDACTED_PHONE]';
    }
    return match;
  });
  return out;
}

export function inspectJob(
  db: DatabaseSync,
  identifier: string,
  options: { tail?: boolean; unmasked?: boolean } = {}
): void {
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
  const sanitize = (s: string) => (options.unmasked ? s : maskPii(s));

  console.log(`================================================================================`);
  console.log(`                       JOB INSPECTION: #JOB-${job.job_uuid.slice(0, 8)}`);
  console.log(`================================================================================`);
  console.log(sanitize(JSON.stringify(job, null, 2)));
  console.log(`\n--- AUDIT EVENT TRACE (${events.length} events) ---`);
  const displayEvents = options.tail ? events.slice(-20) : events;
  for (const e of displayEvents) {
    console.log(sanitize(`[${e.occurred_at}] ${e.from_state || 'NONE'} -> ${e.to_state} (by ${e.triggered_by})`));
    if (e.event_data_json) {
      console.log(sanitize(`   Data: ${e.event_data_json}`));
    }
  }
  console.log(`================================================================================`);
}
