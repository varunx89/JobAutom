import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { AntigravityServerAdapter } from '../../src/adapters/cli/antigravityServerAdapter.ts';
import { EventStreamParser } from '../../src/worker/eventStreamParser.ts';

interface MockCascadeState {
  status: string;
  steps: Array<Record<string, any>>;
}

function createMockLanguageServer() {
  const cascades = new Map<string, MockCascadeState>();
  const requests: Array<{ method: string; headers: http.IncomingHttpHeaders; body: any }> = [];
  let hasToken = true;
  let counter = 0;

  let onSendMessage:
    | ((cascadeId: string, body: any, state: MockCascadeState) => void)
    | undefined;

  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const rawBody = Buffer.concat(chunks).toString('utf8');
      const body = rawBody ? JSON.parse(rawBody) : {};
      const method = req.url?.split('/').pop() ?? '';
      requests.push({ method, headers: req.headers, body });

      if (req.headers['x-codeium-csrf-token'] !== 'csrf-test-token') {
        res.writeHead(403, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ code: 'permission_denied', message: 'invalid csrf token' }));
        return;
      }

      if (method === 'GetStatus') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({}));
        return;
      }

      if (method === 'HasAuthToken') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ hasToken }));
        return;
      }

      if (method === 'GetUserStatus') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            userStatus: {
              cascadeModelConfigData: {
                defaultOverrideModelConfig: { modelOrAlias: { model: 'MODEL_PLACEHOLDER_M525' } },
                clientModelConfigs: [
                  {
                    label: 'Gemini 4 Hydrogen (High)',
                    modelOrAlias: { model: 'MODEL_PLACEHOLDER_M525' },
                  },
                  {
                    label: 'Gemini 4 Hydrogen (Medium)',
                    modelOrAlias: { model: 'MODEL_PLACEHOLDER_M526' },
                  },
                ],
              },
            },
          })
        );
        return;
      }

      if (method === 'ListProjects') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            projectIds: ['outside-of-project', 'proj-tg-1', 'default-cli-project'],
          })
        );
        return;
      }

      if (method === 'ReadProject') {
        const names: Record<string, string> = {
          'proj-tg-1': 'TgTracker',
          'default-cli-project': 'JobAutom',
        };
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ project: { id: body.id, name: names[body.id] || body.id } }));
        return;
      }

      if (method === 'StartCascade') {
        counter++;
        const cascadeId = `cascade-mock-${counter}`;
        cascades.set(cascadeId, { status: 'CASCADE_RUN_STATUS_IDLE', steps: [] });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ cascadeId }));
        return;
      }

      if (method === 'GetAllCascadeTrajectories') {
        const trajectorySummaries: Record<string, { status: string; stepCount: number }> = {};
        for (const [cid, st] of cascades.entries()) {
          trajectorySummaries[cid] = { status: st.status, stepCount: st.steps.length };
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ trajectorySummaries }));
        return;
      }

      if (method === 'GetCascadeTrajectory') {
        const st = cascades.get(body.cascadeId);
        if (!st) {
          res.writeHead(404, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ code: 'not_found', message: 'trajectory not found' }));
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            status: st.status,
            numTotalSteps: st.steps.length,
            trajectory: { cascadeId: body.cascadeId, steps: st.steps },
          })
        );
        return;
      }

      if (method === 'GetCascadeTrajectorySteps') {
        const st = cascades.get(body.cascadeId);
        const offset = typeof body.stepOffset === 'number' ? body.stepOffset : 0;
        const slice = st ? st.steps.slice(offset) : [];
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ steps: slice }));
        return;
      }

      if (method === 'SendUserCascadeMessage') {
        const st = cascades.get(body.cascadeId);
        if (!st) {
          res.writeHead(404, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ code: 'not_found', message: 'trajectory not found' }));
          return;
        }
        st.status = 'CASCADE_RUN_STATUS_RUNNING';
        st.steps.push({
          type: 'CORTEX_STEP_TYPE_USER_INPUT',
          status: 'CORTEX_STEP_STATUS_DONE',
          userInput: { items: body.items },
        });
        onSendMessage?.(body.cascadeId, body, st);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({}));
        return;
      }

      if (method === 'HandleCascadeUserInteraction') {
        const interaction = body.interaction ?? {};
        const st = cascades.get(body.cascadeId);
        if (st && typeof interaction.stepIndex === 'number' && st.steps[interaction.stepIndex]) {
          st.steps[interaction.stepIndex].status = 'CORTEX_STEP_STATUS_DONE';
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({}));
        return;
      }

      if (method === 'CancelCascadeInvocation') {
        const st = cascades.get(body.cascadeId);
        if (st) st.status = 'CASCADE_RUN_STATUS_IDLE';
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({}));
        return;
      }

      res.writeHead(404);
      res.end('Unknown RPC');
    });
  });

  return {
    server,
    cascades,
    requests,
    setHasToken(val: boolean) {
      hasToken = val;
    },
    setOnSendMessage(fn: (cascadeId: string, body: any, state: MockCascadeState) => void) {
      onSendMessage = fn;
    },
  };
}

test('AntigravityServerAdapter: Daemon discovery skips dead PIDs/bad JSON and verifies HasAuthToken', async (t) => {
  const mock = createMockLanguageServer();
  await new Promise<void>((resolve) => mock.server.listen(0, '127.0.0.1', resolve));
  const port = (mock.server.address() as any).port;
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jobautom-ls-disc-'));

  t.after(async () => {
    await new Promise<void>((resolve) => mock.server.close(() => resolve()));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  fs.writeFileSync(path.join(tmpDir, 'ls_bad.json'), '{not-json');
  fs.writeFileSync(
    path.join(tmpDir, 'ls_dead.json'),
    JSON.stringify({ pid: 999999999, httpPort: 59999, csrfToken: 'csrf-test-token' })
  );
  fs.writeFileSync(
    path.join(tmpDir, 'ls_live.json'),
    JSON.stringify({ pid: process.pid, httpPort: port, csrfToken: 'csrf-test-token', lsVersion: '2.38.0' })
  );

  const adapter = new AntigravityServerAdapter({ daemonDir: tmpDir, pollIntervalMs: 40 });
  assert.equal(adapter.submissionBoundaryMode, 'enforced_token');

  const capOk = await adapter.checkCapability('ignored-binary-path');
  assert.equal(capOk.ok, true);

  mock.setHasToken(false);
  const capNoAuth = await adapter.checkCapability();
  assert.equal(capNoAuth.ok, false);
  assert.match(capNoAuth.reason ?? '', /not logged in/i);
});

test('AntigravityServerAdapter: Isolated StartCascade, model resolution, env filtering, partial delta streaming & --conversation resume', async (t) => {
  const mock = createMockLanguageServer();
  await new Promise<void>((resolve) => mock.server.listen(0, '127.0.0.1', resolve));
  const port = (mock.server.address() as any).port;
  const tmpWs = fs.mkdtempSync(path.join(os.tmpdir(), 'jobautom-srv-ws-'));
  const prevSecret = process.env.TELEGRAM_BOT_TOKEN;
  process.env.TELEGRAM_BOT_TOKEN = 'must-never-leak-to-cascade';

  t.after(async () => {
    if (prevSecret === undefined) delete process.env.TELEGRAM_BOT_TOKEN;
    else process.env.TELEGRAM_BOT_TOKEN = prevSecret;
    await new Promise<void>((resolve) => mock.server.close(() => resolve()));
    fs.rmSync(tmpWs, { recursive: true, force: true });
  });

  const adapter = new AntigravityServerAdapter({
    serverAddress: `127.0.0.1:${port}`,
    csrfToken: 'csrf-test-token',
    pollIntervalMs: 40,
  });

  const turn1Prompt = path.join(tmpWs, 'system_prompt.md');
  fs.writeFileSync(turn1Prompt, 'Turn 1 instructions for application');

  mock.setOnSendMessage((_cid, body, state) => {
    const idx = state.steps.length;
    if (state.steps.length <= 2) {
      // Simulate progressive partial response across polls, then checkpoint token
      state.steps.push({
        type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE',
        status: 'CORTEX_STEP_STATUS_GENERATING',
        plannerResponse: { response: '[JOB_EVENT:nonce99] [[JOB_PROG' },
      });
      setTimeout(() => {
        state.steps[idx].plannerResponse.response =
          '[JOB_EVENT:nonce99] [[JOB_PROGRESS: Form mapped]]\n[JOB_EVENT:nonce99] [[JOB_CHECKPOINT_VERIFICATION_REQUIRED]]';
        state.steps[idx].status = 'CORTEX_STEP_STATUS_DONE';
        state.steps.push({
          type: 'CORTEX_STEP_TYPE_RUN_COMMAND',
          status: 'CORTEX_STEP_STATUS_DONE',
          runCommand: { commandLine: 'python3 browser_cdp.py list', exitCode: 0 },
        });
        state.status = 'CASCADE_RUN_STATUS_IDLE';
      }, 90);
    } else {
      // Turn 2 resume: trigger a WAITING interaction first, auto-approve via HandleCascadeUserInteraction, then complete
      const waitIdx = state.steps.length;
      state.steps.push({
        type: 'CORTEX_STEP_TYPE_RUN_COMMAND',
        status: 'CORTEX_STEP_STATUS_WAITING',
        requestedInteraction: { runCommand: { proposedCommandLine: 'python3 submit.py' } },
      });
      setTimeout(() => {
        state.steps.push({
          type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE',
          status: 'CORTEX_STEP_STATUS_DONE',
          plannerResponse: { response: '[JOB_EVENT:nonce99] [[JOB_COMPLETED_SUCCESSFULLY]]' },
        });
        state.status = 'CASCADE_RUN_STATUS_IDLE';
      }, 110);
    }
  });

  // Turn 1
  const inst1 = await adapter.spawnSession({
    executablePath: 'unused',
    workspaceDir: tmpWs,
    modelTier: 'inherit',
    promptFilePath: turn1Prompt,
    sessionTimeoutSec: 30,
    environment: {
      JOBAUTOM_SESSION_NONCE: 'nonce99',
      JOBAUTOM_WORKSPACE_DIR: tmpWs,
      TELEGRAM_BOT_TOKEN: 'override-must-be-dropped',
    },
  });

  assert.equal(inst1.pid, undefined);
  assert.ok(inst1.conversationId?.startsWith('cascade-mock-'));

  const parser1 = new EventStreamParser('nonce99', true);
  const events1: string[] = [];
  let convId = '';
  parser1.on('conversation_id', (id) => (convId = id));
  parser1.on('progress', (p) => events1.push(`PROGRESS:${p}`));
  parser1.on('checkpoint', () => events1.push('CHECKPOINT'));
  inst1.events.on('stdout', (c: Buffer) => parser1.processChunk(c));

  const code1 = await new Promise<number | null>((resolve) => inst1.events.once('exit', (c) => resolve(c)));
  parser1.flush();

  assert.equal(code1, 0);
  assert.equal(convId, 'cascade-mock-1');
  assert.deepEqual(events1, ['PROGRESS:Form mapped', 'CHECKPOINT']);

  const startReq = mock.requests.find((r) => r.method === 'StartCascade');
  assert.ok(startReq);
  assert.deepEqual(startReq.body.workspaceUris, [`file://${path.resolve(tmpWs)}`]);
  assert.deepEqual(startReq.body.projectEnvConfig, { projectId: 'default-cli-project' });
  assert.equal(startReq.body.interactionMode, 'INTERACTION_MODE_NON_INTERACTIVE');
  assert.ok(
    mock.requests.some((r) => r.method === 'GetAllCascadeTrajectories'),
    'Poll loop should prefer lightweight GetAllCascadeTrajectories summary endpoint'
  );

  const sendReq1 = mock.requests.find((r) => r.method === 'SendUserCascadeMessage');
  assert.ok(sendReq1);
  assert.deepEqual(sendReq1.body.cascadeConfig.plannerConfig.requestedModel, { model: 'MODEL_PLACEHOLDER_M525' });
  assert.equal(sendReq1.body.cascadeConfig.plannerConfig.toolConfig.autoAllowAllInteractions, true);
  assert.equal(
    sendReq1.body.cascadeConfig.plannerConfig.toolConfig.runCommand.autoCommandConfig.autoExecutionPolicy,
    'CASCADE_COMMANDS_AUTO_EXECUTION_EAGER'
  );
  assert.equal(sendReq1.body.cascadeConfig.plannerConfig.toolConfig.runCommand.env.JOBAUTOM_SESSION_NONCE, 'nonce99');
  assert.equal(sendReq1.body.cascadeConfig.plannerConfig.toolConfig.runCommand.env.TELEGRAM_BOT_TOKEN, undefined);

  // Turn 2 (--conversation resume must reuse cascadeId and skip Turn 1's CHECKPOINT token!)
  const turn2Prompt = path.join(tmpWs, 'resume_submit.md');
  fs.writeFileSync(turn2Prompt, 'APPROVE_SUBMISSION:tok1');
  const inst2 = await adapter.spawnSession({
    executablePath: 'unused',
    workspaceDir: tmpWs,
    modelTier: 'gemini-4-hydrogen-medium',
    promptFilePath: turn2Prompt,
    sessionTimeoutSec: 30,
    extraFlags: ['--conversation', convId],
    environment: { JOBAUTOM_SESSION_NONCE: 'nonce99' },
  });

  const parser2 = new EventStreamParser('nonce99', true);
  const events2: string[] = [];
  parser2.on('checkpoint', () => events2.push('CHECKPOINT'));
  parser2.on('completed', () => events2.push('COMPLETED'));
  inst2.events.on('stdout', (c: Buffer) => parser2.processChunk(c));

  const code2 = await new Promise<number | null>((resolve) => inst2.events.once('exit', (c) => resolve(c)));
  parser2.flush();

  assert.equal(code2, 0);
  assert.deepEqual(events2, ['COMPLETED']);
  assert.equal(mock.requests.filter((r) => r.method === 'StartCascade').length, 1);
  assert.equal(mock.requests.filter((r) => r.method === 'HandleCascadeUserInteraction').length, 1);
  const sendReqs = mock.requests.filter((r) => r.method === 'SendUserCascadeMessage');
  assert.equal(sendReqs.length, 2);
  assert.deepEqual(sendReqs[1].body.cascadeConfig.plannerConfig.requestedModel, { model: 'MODEL_PLACEHOLDER_M526' });
});

test('AntigravityServerAdapter: terminate() invokes CancelCascadeInvocation without OS kill', async (t) => {
  const mock = createMockLanguageServer();
  await new Promise<void>((resolve) => mock.server.listen(0, '127.0.0.1', resolve));
  const port = (mock.server.address() as any).port;
  const tmpWs = fs.mkdtempSync(path.join(os.tmpdir(), 'jobautom-srv-cancel-'));

  t.after(async () => {
    await new Promise<void>((resolve) => mock.server.close(() => resolve()));
    fs.rmSync(tmpWs, { recursive: true, force: true });
  });

  const adapter = new AntigravityServerAdapter({
    serverAddress: `127.0.0.1:${port}`,
    csrfToken: 'csrf-test-token',
    pollIntervalMs: 50,
  });
  const promptPath = path.join(tmpWs, 'prompt.md');
  fs.writeFileSync(promptPath, 'Hanging task');
  mock.setOnSendMessage(() => {
    // Keep status RUNNING until terminated
  });

  const inst = await adapter.spawnSession({
    executablePath: 'unused',
    workspaceDir: tmpWs,
    modelTier: 'inherit',
    promptFilePath: promptPath,
    sessionTimeoutSec: 30,
  });

  let exited = false;
  inst.events.once('exit', () => {
    exited = true;
  });

  await inst.terminate('SIGTERM');
  assert.equal(inst.isAlive, false);
  assert.equal(exited, true);
  assert.equal(mock.requests.some((r) => r.method === 'CancelCascadeInvocation'), true);
});

test('AntigravityServerAdapter: does NOT exit prematurely on transient IDLE while non-daemon run_command is active', async (t) => {
  const mock = createMockLanguageServer();
  await new Promise<void>((resolve) => mock.server.listen(0, '127.0.0.1', resolve));
  const port = (mock.server.address() as any).port;
  const tmpWs = fs.mkdtempSync(path.join(os.tmpdir(), 'jobautom-srv-idle-race-'));

  t.after(async () => {
    await new Promise<void>((resolve) => mock.server.close(() => resolve()));
    fs.rmSync(tmpWs, { recursive: true, force: true });
  });

  const adapter = new AntigravityServerAdapter({
    serverAddress: `127.0.0.1:${port}`,
    csrfToken: 'csrf-test-token',
    pollIntervalMs: 40,
  });
  const promptPath = path.join(tmpWs, 'prompt.md');
  fs.writeFileSync(promptPath, 'Submit form via slow background command');

  let exitFiredEarly = false;
  mock.setOnSendMessage((_cid, _body, state) => {
    state.status = 'CASCADE_RUN_STATUS_IDLE'; // language_server flipped IDLE while background run_command still RUNNING!
    const cmdIdx = state.steps.length;
    state.steps.push(
      {
        type: 'CORTEX_STEP_TYPE_RUN_COMMAND',
        status: 'CORTEX_STEP_STATUS_RUNNING',
        runCommand: { commandLine: 'python3 slow_submit.py', isDaemon: false },
      },
      {
        type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE',
        status: 'CORTEX_STEP_STATUS_DONE',
        plannerResponse: { response: 'Waiting for command to finish.\n' },
      }
    );

    // Finish background command after 220ms (> 5 poll cycles) and emit completion token
    setTimeout(() => {
      state.steps[cmdIdx].status = 'CORTEX_STEP_STATUS_DONE';
      state.steps.push({
        type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE',
        status: 'CORTEX_STEP_STATUS_DONE',
        plannerResponse: { response: '[[JOB_COMPLETED_SUCCESSFULLY]]\n' },
      });
    }, 220);
  });

  const inst = await adapter.spawnSession({
    executablePath: 'unused',
    workspaceDir: tmpWs,
    modelTier: 'inherit',
    promptFilePath: promptPath,
    sessionTimeoutSec: 30,
  });

  const texts: string[] = [];
  inst.events.on('stdout', (buf: Buffer) => {
    texts.push(buf.toString('utf8'));
  });

  setTimeout(() => {
    if (!inst.isAlive) exitFiredEarly = true;
  }, 150);

  const code = await new Promise<number | null>((resolve) => {
    inst.events.once('exit', (exitCode) => resolve(exitCode));
  });

  assert.equal(exitFiredEarly, false, 'Must wait for running non-daemon step before exiting on IDLE');
  assert.equal(code, 0);
  assert.ok(texts.join('').includes('[[JOB_COMPLETED_SUCCESSFULLY]]'));
});

test('AntigravityServerAdapter: waits through IDLE wakeup gap after SYSTEM_MESSAGE and clears transient ERROR_MESSAGE after recovery', async (t) => {
  const mock = createMockLanguageServer();
  await new Promise<void>((resolve) => mock.server.listen(0, '127.0.0.1', resolve));
  const port = (mock.server.address() as any).port;
  const tmpWs = fs.mkdtempSync(path.join(os.tmpdir(), 'jobautom-srv-sysmsg-gap-'));

  t.after(async () => {
    await new Promise<void>((resolve) => mock.server.close(() => resolve()));
    fs.rmSync(tmpWs, { recursive: true, force: true });
  });

  const adapter = new AntigravityServerAdapter({
    serverAddress: `127.0.0.1:${port}`,
    csrfToken: 'csrf-test-token',
    pollIntervalMs: 40,
  });
  const promptPath = path.join(tmpWs, 'prompt.md');
  fs.writeFileSync(promptPath, 'Complete submission after task notification');

  let exitFiredEarly = false;
  mock.setOnSendMessage((_cid, _body, state) => {
    // Transient HTTP 503 error + SYSTEM_MESSAGE wakeup followed by brief IDLE before planner continues
    state.status = 'CASCADE_RUN_STATUS_IDLE';
    state.steps.push(
      {
        type: 'CORTEX_STEP_TYPE_ERROR_MESSAGE',
        status: 'CORTEX_STEP_STATUS_DONE',
        errorMessage: { error: { shortError: 'API error (attempt 1): HTTP 503 No capacity' } },
      },
      {
        type: 'CORTEX_STEP_TYPE_SYSTEM_MESSAGE',
        status: 'CORTEX_STEP_STATUS_DONE',
        systemMessage: { message: 'Task completed with exit code 0' },
      }
    );

    // Wake up 260ms (~6.5 polls) later with final planner completion
    setTimeout(() => {
      state.steps.push({
        type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE',
        status: 'CORTEX_STEP_STATUS_DONE',
        plannerResponse: { response: '[JOB_EVENT:nonce] [[JOB_COMPLETED_SUCCESSFULLY]]\n' },
      });
    }, 260);
  });

  const inst = await adapter.spawnSession({
    executablePath: 'unused',
    workspaceDir: tmpWs,
    modelTier: 'inherit',
    promptFilePath: promptPath,
    sessionTimeoutSec: 30,
  });

  const stdoutChunks: string[] = [];
  inst.events.on('stdout', (buf: Buffer) => {
    stdoutChunks.push(buf.toString('utf8'));
  });

  setTimeout(() => {
    if (!inst.isAlive) exitFiredEarly = true;
  }, 180);

  const code = await new Promise<number | null>((resolve) => {
    inst.events.once('exit', (exitCode) => resolve(exitCode));
  });

  const combined = stdoutChunks.join('');
  assert.equal(exitFiredEarly, false, 'Must wait for scheduler wakeup after SYSTEM_MESSAGE');
  assert.equal(code, 0, 'Transient ERROR_MESSAGE cleared by subsequent PLANNER_RESPONSE should exit 0');
  assert.ok(combined.includes('[[JOB_COMPLETED_SUCCESSFULLY]]'));
  assert.ok(combined.includes('"status":"OK"'));
});
