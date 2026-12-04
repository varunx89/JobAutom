import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { getDatabaseConnection, closeDatabaseConnection } from '../../src/db/connection.ts';
import { runMigrations } from '../../src/db/migrations.ts';
import { QueueRepository } from '../../src/db/queueRepo.ts';
import { getCachedMessage } from '../../src/db/messageCacheRepo.ts';
import { CanonicalState } from '../../src/domain/states.ts';

interface WorkerResult {
  code: number | null;
  stdout: string;
  stderr: string;
  parsed?: unknown;
}

function runWorkerScript(scriptPath: string, args: string[]): Promise<WorkerResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--experimental-strip-types', scriptPath, ...args], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => {
      stdout += d.toString();
    });
    child.stderr.on('data', (d) => {
      stderr += d.toString();
    });
    child.on('error', reject);
    child.on('close', (code) => {
      let parsed: unknown;
      const lastLine = stdout.trim().split('\n').pop();
      if (lastLine) {
        try {
          parsed = JSON.parse(lastLine);
        } catch {
          // ignore non-JSON output
        }
      }
      resolve({ code, stdout, stderr, parsed });
    });
  });
}

test('Multi-Process WAL Concurrency: Concurrent Migrations, Dequeue Race (Concurrency=1), Duplicate Enqueue & /done vs /rejected CAS (TC-22)', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jobautom-mp-'));
  const repoRoot = process.cwd();
  const connUrl = pathToFileURL(path.join(repoRoot, 'src/db/connection.ts')).href;
  const migUrl = pathToFileURL(path.join(repoRoot, 'src/db/migrations.ts')).href;
  const repoUrl = pathToFileURL(path.join(repoRoot, 'src/db/queueRepo.ts')).href;
  const cacheUrl = pathToFileURL(path.join(repoRoot, 'src/db/messageCacheRepo.ts')).href;
  const statesUrl = pathToFileURL(path.join(repoRoot, 'src/domain/states.ts')).href;

  const workerScript = path.join(tmpDir, 'mp_worker.ts');
  fs.writeFileSync(
    workerScript,
    `
import { getDatabaseConnection, closeDatabaseConnection } from '${connUrl}';
import { runMigrations } from '${migUrl}';
import { QueueRepository, ConflictError } from '${repoUrl}';
import { cacheMessage } from '${cacheUrl}';
import { CanonicalState } from '${statesUrl}';

const [mode, dbPath, workerId, arg1, arg2] = process.argv.slice(2);
const db = getDatabaseConnection(dbPath);

try {
  if (mode === 'migrate') {
    runMigrations(db);
    const row = db.prepare('SELECT MAX(version) as v FROM schema_migrations').get() as { v: number };
    console.log(JSON.stringify({ ok: true, version: row.v }));
  } else if (mode === 'dequeue') {
    const repo = new QueueRepository(db);
    const job = repo.dequeueNext(workerId, 300, process.pid);
    console.log(JSON.stringify({ claimed: job ? job.job_uuid : null, epoch: job?.lease_epoch ?? null }));
  } else if (mode === 'enqueue') {
    const repo = new QueueRepository(db);
    const res = repo.enqueue({
      jobUuid: arg1,
      telegramChatId: -1001,
      telegramMessageId: 100,
      telegramUserId: 501,
      dedupHash: arg2,
      companyName: 'RaceCorp',
      roleTitle: 'Systems Engineer',
      channelType: 'GOOGLE_FORM',
      canonicalPayloadJson: '{}',
    });
    console.log(JSON.stringify({ ok: res.ok, duplicateOf: res.duplicateOf?.job_uuid ?? null }));
  } else if (mode === 'race_done') {
    const repo = new QueueRepository(db);
    try {
      const updated = repo.authorizeAndStartSubmission({
        jobUuid: arg1,
        checkpointId: 'cp-race',
        approvalNonceHash: 'race-nonce',
        approvedBy: 777,
      });
      console.log(JSON.stringify({ winner: 'done', status: updated.status }));
    } catch (err) {
      if (err instanceof ConflictError) {
        console.log(JSON.stringify({ winner: null, conflict: true, actual: err.actualStatus }));
      } else {
        throw err;
      }
    }
  } else if (mode === 'race_reject') {
    const repo = new QueueRepository(db);
    try {
      const updated = repo.transition({
        jobUuid: arg1,
        fromStatus: CanonicalState.PAUSED_WAITING_VERIFICATION,
        toStatus: CanonicalState.REJECTED,
        actor: 'ADMIN',
        operatorId: 778,
        reason: 'Rejected in race',
      });
      console.log(JSON.stringify({ winner: 'reject', status: updated.status }));
    } catch (err) {
      if (err instanceof ConflictError) {
        console.log(JSON.stringify({ winner: null, conflict: true, actual: err.actualStatus }));
      } else {
        throw err;
      }
    }
  } else if (mode === 'cache_edit') {
    const isEdit = arg2 === 'edit';
    cacheMessage(db, -1001, 9001, 501, 'alice', arg1, null, null, { isEdit });
    console.log(JSON.stringify({ ok: true, workerId, isEdit }));
  }
} finally {
  closeDatabaseConnection(dbPath);
}
`
  );

  try {
    // 1. Concurrent runMigrations across 4 processes on a brand-new DB
    const migDbPath = path.join(tmpDir, 'concurrent_mig.db');
    const migResults = await Promise.all(
      [1, 2, 3, 4].map((i) => runWorkerScript(workerScript, ['migrate', migDbPath, `m-${i}`]))
    );
    for (const r of migResults) {
      assert.equal(r.code, 0, `Concurrent migration failed: ${r.stderr}`);
      assert.deepEqual(r.parsed, { ok: true, version: 3 });
    }

    // 2. Concurrent dequeueNext across 4 processes (Concurrency=1 invariant)
    const raceDbPath = path.join(tmpDir, 'race.db');
    const db = getDatabaseConnection(raceDbPath);
    runMigrations(db);
    const repo = new QueueRepository(db);
    for (let i = 1; i <= 3; i++) {
      repo.enqueue({
        jobUuid: `mp-job-${i}`,
        telegramChatId: -1001,
        telegramMessageId: 100 + i,
        telegramUserId: 501,
        dedupHash: `mp-hash-${i}`,
        companyName: `Co-${i}`,
        roleTitle: 'Engineer',
        channelType: 'GOOGLE_FORM',
        canonicalPayloadJson: '{}',
        createdAtMs: 1700000000000 + i,
      });
    }
    closeDatabaseConnection(raceDbPath);

    const dequeueResults = await Promise.all(
      [1, 2, 3, 4].map((i) => runWorkerScript(workerScript, ['dequeue', raceDbPath, `worker-${i}`]))
    );
    for (const r of dequeueResults) {
      assert.equal(r.code, 0, `Dequeue child errored: ${r.stderr}`);
    }
    const winners = dequeueResults
      .map((r) => (r.parsed as { claimed: string | null }).claimed)
      .filter((id): id is string => id !== null);
    assert.equal(winners.length, 1, 'Exactly ONE process may claim the active job');
    assert.equal(winners[0], 'mp-job-1', 'Oldest FIFO job must be claimed');

    // 3. Concurrent duplicate enqueue across 4 processes
    const dupResults = await Promise.all(
      [1, 2, 3, 4].map((i) =>
        runWorkerScript(workerScript, ['enqueue', raceDbPath, `enq-${i}`, `dup-uuid-${i}`, 'shared-dedup-hash'])
      )
    );
    for (const r of dupResults) {
      assert.equal(r.code, 0, `Enqueue child errored: ${r.stderr}`);
    }
    const enqSuccesses = dupResults.filter((r) => (r.parsed as { ok: boolean }).ok);
    const enqDuplicates = dupResults.filter((r) => !(r.parsed as { ok: boolean }).ok);
    assert.equal(enqSuccesses.length, 1, 'Exactly ONE duplicate enqueue succeeds');
    assert.equal(enqDuplicates.length, 3, 'Other 3 must return clean duplicateOf without throwing');
    for (const d of enqDuplicates) {
      assert.ok((d.parsed as { duplicateOf: string | null }).duplicateOf);
    }

    // 4. Concurrent /done vs /rejected CAS race (TC-22)
    const db2 = getDatabaseConnection(raceDbPath);
    const repo2 = new QueueRepository(db2);
    repo2.transition('mp-job-1', CanonicalState.RUNNING, 'WORKER');
    repo2.setCheckpoint({
      jobUuid: 'mp-job-1',
      checkpointId: 'cp-race',
      approvalNonceHash: 'race-nonce',
      approvalExpiresAt: new Date(Date.now() + 60_000).toISOString(),
    });
    closeDatabaseConnection(raceDbPath);

    const [doneRes, rejectRes] = await Promise.all([
      runWorkerScript(workerScript, ['race_done', raceDbPath, 'admin-1', 'mp-job-1']),
      runWorkerScript(workerScript, ['race_reject', raceDbPath, 'admin-2', 'mp-job-1']),
    ]);
    assert.equal(doneRes.code, 0, doneRes.stderr);
    assert.equal(rejectRes.code, 0, rejectRes.stderr);

    const doneParsed = doneRes.parsed as { winner: string | null; conflict?: boolean };
    const rejectParsed = rejectRes.parsed as { winner: string | null; conflict?: boolean };
    const raceWinners = [doneParsed.winner, rejectParsed.winner].filter(Boolean);
    const raceConflicts = [doneParsed.conflict, rejectParsed.conflict].filter(Boolean);
    assert.equal(raceWinners.length, 1, 'Exactly ONE of /done vs /rejected must win');
    assert.equal(raceConflicts.length, 1, 'Loser must receive ConflictError');

    // 5. Concurrent MessageCacheRepo edit race smoke check across 4 processes
    const cacheSetup = await runWorkerScript(workerScript, [
      'cache_edit',
      raceDbPath,
      'cache-init',
      'Initial Original Post',
      'create',
    ]);
    assert.equal(cacheSetup.code, 0, cacheSetup.stderr);

    const cacheEditResults = await Promise.all(
      [1, 2, 3, 4].map((i) =>
        runWorkerScript(workerScript, ['cache_edit', raceDbPath, `cache-ed-${i}`, `Edited Version ${i}`, 'edit'])
      )
    );
    for (const r of cacheEditResults) {
      assert.equal(r.code, 0, `Concurrent cacheMessage edit failed: ${r.stderr}`);
      assert.equal((r.parsed as { ok: boolean }).ok, true);
    }
    const dbCacheVerify = getDatabaseConnection(raceDbPath);
    const cachedRow = getCachedMessage(dbCacheVerify, -1001, 9001);
    assert.ok(cachedRow);
    assert.equal(cachedRow.original_message_text, 'Initial Original Post');
    assert.match(cachedRow.message_text, /^Edited Version [1-4]$/);
    assert.ok(cachedRow.edited_at);
    closeDatabaseConnection(raceDbPath);
  } finally {
    closeDatabaseConnection();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
