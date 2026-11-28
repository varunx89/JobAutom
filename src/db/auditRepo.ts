import { DatabaseSync } from 'node:sqlite';

export interface AuditRecord {
  event_id: number;
  job_uuid: string;
  from_state: string | null;
  to_state: string;
  triggered_by: string;
  operator_id: number | null;
  event_data_json: string | null;
  occurred_at: string;
}

export function recordAuditEvent(
  db: DatabaseSync,
  jobUuid: string,
  fromState: string | null,
  toState: string,
  triggeredBy: 'SYSTEM' | 'WORKER' | 'ADMIN' | 'TIMEOUT',
  operatorId: number | null = null,
  eventData: Record<string, unknown> | null = null
): void {
  const stmt = db.prepare(`
    INSERT INTO audit_events (job_uuid, from_state, to_state, triggered_by, operator_id, event_data_json)
    VALUES (?, ?, ?, ?, ?, ?)
  `);
  stmt.run(
    jobUuid,
    fromState,
    toState,
    triggeredBy,
    operatorId,
    eventData ? JSON.stringify(eventData) : null
  );
}

export function getAuditEventsForJob(db: DatabaseSync, jobUuid: string): AuditRecord[] {
  const stmt = db.prepare(`
    SELECT event_id, job_uuid, from_state, to_state, triggered_by, operator_id, event_data_json, occurred_at
    FROM audit_events
    WHERE job_uuid = ?
    ORDER BY occurred_at ASC, event_id ASC
  `);
  return stmt.all(jobUuid) as unknown as AuditRecord[];
}
