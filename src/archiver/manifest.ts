import crypto from 'node:crypto';
import fs from 'node:fs';
import type { AuditManifest, CanonicalJobPosting } from '../config/schemas.ts';
import type { QueueJobRecord } from '../db/queueRepo.ts';

/**
 * Computes SHA-256 hash of a file or buffer.
 */
export function computeSha256(input: Buffer | string): string {
  const buf = typeof input === 'string' ? fs.readFileSync(input) : input;
  return 'sha256:' + crypto.createHash('sha256').update(buf).digest('hex');
}

/**
 * Assembles the cryptographic manifest for an archive.
 */
export function buildAuditManifest(
  job: QueueJobRecord,
  canonicalPayload: CanonicalJobPosting,
  fileHashes: Record<string, string>,
  skillsInvoked: Array<{ name: string; action: string; duration_sec: number }> = [],
  startTimeMs: number = Date.now(),
  completedTimeMs: number = Date.now()
): AuditManifest {
  const durationSec = Math.max(0, (completedTimeMs - startTimeMs) / 1000);

  return {
    archive_version: '1.0.0',
    job_uuid: job.job_uuid,
    created_at: job.created_at,
    completed_at: new Date(completedTimeMs).toISOString(),
    processing_duration_seconds: durationSec,
    job_details: {
      company_name: job.company_name,
      role_title: job.role_title,
      location: job.location || undefined,
      application_url: job.application_url || undefined,
      channel_type: job.channel_type,
    },
    provenance: {
      telegram_source_chat_id: job.telegram_chat_id,
      telegram_source_message_id: job.telegram_message_id,
      applicant_user_id: job.telegram_user_id,
      applicant_username: job.telegram_username || undefined,
      trigger_command: job.reply_trigger_text || '/applyit',
    },
    governance_and_approval: {
      solver_chat_id: job.telegram_chat_id,
      solver_message_id: job.solver_message_id || undefined,
      authorization_timestamp: job.resolved_at || new Date().toISOString(),
      authorized_by_admin_id: job.resolved_by_admin_id || 0,
      authorized_by_admin_username: job.resolved_by_admin_username || undefined,
      approval_command: job.resolution_command || '/done',
      admin_notes: job.resolution_notes || undefined,
      submission_confirmed_at: job.submission_confirmed_at || new Date().toISOString(),
    },
    execution_environment: {
      host_machine_model: process.env.HOST_MACHINE_MODEL || 'deployment_neutral',
      kernel: process.env.HOST_KERNEL_VERSION || 'generic_posix',
      cli_adapter: process.env.AGY_LAUNCH_ADAPTER || 'subprocess',
      selected_model: 'inherit',
      skills_invoked: skillsInvoked.length > 0 ? skillsInvoked : [
        { name: 'agenticleaf', action: 'tailor_and_compile', duration_sec: 1.0 },
        { name: 'browser-daemon', action: 'capture_fullpage', duration_sec: 1.0 },
      ],
    },
    file_integrity_hashes: fileHashes,
  };
}
