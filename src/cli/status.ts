import type { DatabaseSync } from 'node:sqlite';
import { QueueRepository } from '../db/queueRepo.ts';
import { ResourceTelemetryProvider } from '../adapters/telemetry/resourceTelemetry.ts';
import type { AppConfig } from '../config/types.ts';

export async function showStatus(db: DatabaseSync, config: AppConfig): Promise<void> {
  const repo = new QueueRepository(db);
  const telemetry = new ResourceTelemetryProvider(config.telemetry);
  const metrics = await telemetry.getMetrics();
  const activeJob = repo.getActiveJob();
  const isPaused = repo.isQueuePaused();
  const pendingJobs = repo.listJobs(5).filter((j) => j.status === 'QUEUED');

  console.log(`================================================================================`);
  console.log(`                     JOBAUTOM ENGINE STATUS: ${isPaused ? 'PAUSED' : 'ACTIVE'}`);
  console.log(`================================================================================`);
  console.log(`Deployment Host: ${process.env.HOST_ENVIRONMENT_TYPE || 'TBD (Deployment-Neutral)'}`);
  const diskInfo = metrics.diskFreeMb >= 0
    ? `Disk: ${metrics.diskFreeMb}MB free / ${metrics.diskTotalMb}MB`
    : 'Disk: N/A';
  console.log(
    `System Health: Memory: ${metrics.freeRamMb}MB free / ${metrics.totalRamMb}MB | CPU Load (1m): ${metrics.cpuLoadAvg1m.toFixed(2)} | Temp: ${metrics.temperatureCelsius === 'unsupported' ? 'Unsupported' : `${metrics.temperatureCelsius}°C`} | ${diskInfo}`
  );
  console.log(`--------------------------------------------------------------------------------`);
  if (activeJob) {
    console.log(`QUEUE STATE: LOCKED (Concurrency = 1 Exclusive Lock Held)`);
    console.log(`  • Active Job: #JOB-${activeJob.job_uuid.slice(0, 8)} (${activeJob.company_name} — ${activeJob.role_title})`);
    console.log(`    Status: ${activeJob.status}`);
    console.log(`    Leased By: ${activeJob.leased_by_worker || 'None'} (Expires: ${activeJob.lease_expires_at || 'None'})`);
    console.log(`    Retries: ${activeJob.retry_count}/${activeJob.max_retries}`);
  } else {
    console.log(`QUEUE STATE: IDLE (Unlocked; Ready to Dequeue)`);
  }

  console.log(`  • Pending in Queue: ${pendingJobs.length} application(s)`);
  pendingJobs.forEach((j, idx) => {
    console.log(`    ${idx + 1}. #JOB-${j.job_uuid.slice(0, 8)}: ${j.company_name} — ${j.role_title} (Enqueued: ${j.created_at})`);
  });
  console.log(`================================================================================`);
}
