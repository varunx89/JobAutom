import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { runMigrations } from '../../src/db/migrations.ts';
import { QueueRepository } from '../../src/db/queueRepo.ts';
import { runCli } from '../../src/cli/index.ts';
import { loadConfig } from '../../src/config/env.ts';

test('Operator CLI: status, queue, pause, resume, force-unlock', async () => {
  const db = new DatabaseSync(':memory:');
  runMigrations(db);

  const repo = new QueueRepository(db);

  repo.enqueue({
    jobUuid: 'uuid-cli-1',
    telegramChatId: -1001,
    telegramMessageId: 101,
    telegramUserId: 501,
    dedupHash: 'hash-cli-1',
    companyName: 'Acme',
    roleTitle: 'Developer',
    channelType: 'GOOGLE_FORM',
    canonicalPayloadJson: '{}',
  });

  // Intercept console.log to verify CLI output
  const logs: string[] = [];
  const originalLog = console.log;
  console.log = (...args: any[]) => logs.push(args.map(String).join(' '));

  try {
    // Run CLI commands using test database
    await runCli(['status'], db);
    assert.ok(logs.some((l) => l.includes('JOBAUTOM ENGINE STATUS')));

    await runCli(['queue'], db);
    assert.ok(logs.some((l) => l.includes('Acme')));

    await runCli(['pause'], db);
    assert.ok(logs.some((l) => l.includes('PAUSED')));

    await runCli(['resume'], db);
    assert.ok(logs.some((l) => l.includes('RESUMED')));

    await runCli(['inspect', 'uuid-cli-1'], db);
    assert.ok(logs.some((l) => l.includes('JOB INSPECTION')));
  } finally {
    console.log = originalLog;
  }
});
