import type { DatabaseSync } from 'node:sqlite';
import { getDatabaseConnection } from '../db/connection.ts';
import { runMigrations } from '../db/migrations.ts';
import { loadConfig } from '../config/env.ts';
import { showStatus } from './status.ts';
import { showQueue } from './queue.ts';
import { inspectJob } from './inspect.ts';
import { pauseQueue, resumeQueue, forceUnlock, rebuildAppliedCatalog, exportJobArchive } from './controls.ts';

export async function runCli(args: string[], customDb?: DatabaseSync): Promise<void> {
  const config = loadConfig();
  const db = customDb || getDatabaseConnection(config.paths.databasePath);
  runMigrations(db);

  const command = args[0] || 'status';

  switch (command) {
    case 'status':
      await showStatus(db, config);
      break;

    case 'queue':
      showQueue(db, parseInt(args[1] || '20', 10));
      break;

    case 'inspect':
      if (!args[1]) {
        console.error('Usage: jobautom inspect <uuid> [--tail]');
        process.exitCode = 1;
        return;
      }
      inspectJob(db, args[1], {
        tail: args.includes('--tail'),
        unmasked: args.includes('--unmasked'),
      });
      break;

    case 'pause':
      pauseQueue(db);
      break;

    case 'resume':
      resumeQueue(db);
      break;

    case 'force-unlock':
    case 'force_unlock':
      forceUnlock(db, args.slice(1).join(' ') || undefined);
      break;

    case 'catalog':
      if (args[1] === 'rebuild') {
        rebuildAppliedCatalog(db, config.paths.archiveDir);
      } else {
        console.error('Usage: jobautom catalog rebuild');
        process.exitCode = 1;
      }
      break;

    case 'archive':
      if (args[1] === 'export' && args[2]) {
        exportJobArchive(db, args[2], args[3]);
      } else {
        console.error('Usage: jobautom archive export <uuid> [destPath]');
        process.exitCode = 1;
      }
      break;

    default:
      console.log(`JobAutom Operator CLI`);
      console.log(`Commands:`);
      console.log(`  jobautom status                      Print system health and queue status`);
      console.log(`  jobautom queue                       List pending and active jobs`);
      console.log(`  jobautom inspect <id> [--tail]       Inspect details and logs for a job`);
      console.log(`  jobautom pause                       Pause FIFO dequeuing`);
      console.log(`  jobautom resume                      Resume FIFO dequeuing`);
      console.log(`  jobautom force-unlock                Emergency abort of stuck active job`);
      console.log(`  jobautom catalog rebuild             Rebuild applied_index.json catalog`);
      console.log(`  jobautom archive export <id> [dest]  Export verified ZIP archive`);
      break;
  }
}
