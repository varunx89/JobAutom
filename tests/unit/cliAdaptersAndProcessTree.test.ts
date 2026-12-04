import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildAgyCliArgs, SubprocessAgyAdapter } from '../../src/adapters/cli/agyAdapter.ts';
import { FakeAgyAdapter } from '../../src/adapters/cli/fakeAgyAdapter.ts';
import {
  getProcessTreeRssMb,
  isPidAlive,
  terminateProcessTree,
} from '../../src/adapters/cli/processTree.ts';

test('ProcessTree: Guards Self/Zero PIDs, Reports Liveness & Measures RSS Safely', async () => {
  assert.equal(isPidAlive(0), false);
  assert.equal(isPidAlive(-1), false);
  assert.equal(isPidAlive(process.pid), true);
  assert.equal(isPidAlive(999999999), false);

  // Must NEVER throw or self-kill when passed 0, -5, or process.pid
  await terminateProcessTree(0);
  await terminateProcessTree(-5);
  await terminateProcessTree(process.pid);

  const selfRss = getProcessTreeRssMb(process.pid);
  assert.ok(Number.isFinite(selfRss) && selfRss >= 0);
  assert.equal(getProcessTreeRssMb(0), 0);
});

test('SubprocessAgyAdapter: Capability Check, Env Secret Isolation & Dead-Process sendInput Guard', async () => {
  const adapter = new SubprocessAgyAdapter();
  assert.equal(adapter.submissionBoundaryMode, 'enforced_token');

  const okCap = await adapter.checkCapability(process.execPath);
  assert.equal(okCap.ok, true);

  const badCap = await adapter.checkCapability('/nonexistent/path/to/agy-binary-xyz');
  assert.equal(badCap.ok, false);

  const tmpWs = fs.mkdtempSync(path.join(os.tmpdir(), 'jobautom-cli-test-'));
  const prevTg = process.env.TELEGRAM_INGESTION_BOT_TOKEN;
  const prevAdmins = process.env.ADMIN_USER_IDS;
  const prevNodeOpts = process.env.NODE_OPTIONS;
  process.env.TELEGRAM_INGESTION_BOT_TOKEN = 'secret-bot-token-should-not-leak';
  process.env.ADMIN_USER_IDS = '[12345]';
  process.env.NODE_OPTIONS = '--max-old-space-size=512';

  try {
    const scriptPath = path.join(tmpWs, 'probe.mjs');
    fs.writeFileSync(
      scriptPath,
      'console.log(JSON.stringify({ tg: process.env.TELEGRAM_INGESTION_BOT_TOKEN || null, admins: process.env.ADMIN_USER_IDS || null, nodeOpts: process.env.NODE_OPTIONS || null, nonce: process.env.JOBAUTOM_SESSION_NONCE || null }));\n'
    );

    const inst = await adapter.spawnSession({
      executablePath: process.execPath,
      workspaceDir: tmpWs,
      modelTier: 'inherit',
      sessionTimeoutSec: 5,
      extraFlags: [scriptPath],
      environment: {
        JOBAUTOM_SESSION_NONCE: 'nonce_cli_1',
        TELEGRAM_SOLVER_BOT_TOKEN: 'override-must-be-dropped',
      },
    });

    const stdoutChunks: string[] = [];
    inst.events.on('stdout', (c: Buffer) => stdoutChunks.push(c.toString('utf8')));

    await new Promise<void>((resolve) => {
      inst.events.once('exit', () => resolve());
    });

    const parsed = JSON.parse(stdoutChunks.join('').trim());
    assert.equal(parsed.tg, null);
    assert.equal(parsed.admins, null);
    assert.equal(parsed.nodeOpts, null);
    assert.equal(parsed.nonce, 'nonce_cli_1');

    // Sending input to a dead subprocess MUST throw (MF-C-01), never silently return
    await assert.rejects(() => inst.sendInput('hello'), /not alive|closed/i);
  } finally {
    if (prevTg === undefined) delete process.env.TELEGRAM_INGESTION_BOT_TOKEN;
    else process.env.TELEGRAM_INGESTION_BOT_TOKEN = prevTg;
    if (prevAdmins === undefined) delete process.env.ADMIN_USER_IDS;
    else process.env.ADMIN_USER_IDS = prevAdmins;
    if (prevNodeOpts === undefined) delete process.env.NODE_OPTIONS;
    else process.env.NODE_OPTIONS = prevNodeOpts;
    fs.rmSync(tmpWs, { recursive: true, force: true });
  }
});

test('FakeAgyAdapter: Unrestricted Mode, Safe Undefined PID & Deterministic SUBMIT_CRASH', async () => {
  const fake = new FakeAgyAdapter();
  assert.equal(fake.submissionBoundaryMode, 'unrestricted_agent');
  fake.scenario = 'SUBMIT_CRASH';
  fake.checkpointDelayMs = 10;

  const tmpWs = fs.mkdtempSync(path.join(os.tmpdir(), 'jobautom-fake-test-'));
  try {
    const inst = await fake.spawnSession({
      executablePath: 'fake',
      workspaceDir: tmpWs,
      modelTier: 'inherit',
      sessionTimeoutSec: 5,
      environment: { JOBAUTOM_SESSION_NONCE: 'nonce_fake_1' },
    });

    assert.equal(inst.pid, undefined);

    let exitCode: number | null = null;
    inst.events.on('exit', (code) => {
      exitCode = code;
    });

    await new Promise((r) => setTimeout(r, 40));
    assert.equal(inst.isAlive, true);

    await inst.sendInput('APPROVE_SUBMISSION:tok123');
    assert.equal(inst.isAlive, false);
    assert.equal(exitCode, 137);
  } finally {
    fs.rmSync(tmpWs, { recursive: true, force: true });
  }
});

test('buildAgyCliArgs: uses -p prompt text (never --prompt-file), stream-json, and --dangerously-skip-permissions for agy binary', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jobautom-args-test-'));
  try {
    const promptPath = path.join(tmpDir, 'system_prompt.md');
    fs.writeFileSync(promptPath, 'Execute job application workflow', 'utf8');

    const agyArgs = buildAgyCliArgs({
      executablePath: '/home/ubuntu/.local/bin/agy',
      workspaceDir: tmpDir,
      modelTier: 'gemini-4-hydrogen-medium',
      promptFilePath: promptPath,
      sessionTimeoutSec: 600,
      extraFlags: ['--continue'],
    });
    assert.equal(agyArgs.includes('--prompt-file'), false);
    assert.deepEqual(agyArgs, [
      '--model',
      'gemini-4-hydrogen-medium',
      '-p',
      'Execute job application workflow',
      '--output-format',
      'stream-json',
      '--dangerously-skip-permissions',
      '--continue',
    ]);

    const hugePromptPath = path.join(tmpDir, 'huge_prompt.md');
    fs.writeFileSync(hugePromptPath, 'x'.repeat(70_000), 'utf8');
    const hugeArgs = buildAgyCliArgs({
      executablePath: 'agy',
      workspaceDir: tmpDir,
      modelTier: 'inherit',
      promptFilePath: hugePromptPath,
      sessionTimeoutSec: 600,
    });
    assert.equal(hugeArgs[0], '-p');
    assert.match(hugeArgs[1], /Read and follow every instruction in/);
    assert.equal(hugeArgs.includes('--model'), false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
