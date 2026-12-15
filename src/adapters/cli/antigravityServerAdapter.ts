import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isPidAlive } from './processTree.ts';
import type {
  AgySessionAdapter,
  AgySessionConfig,
  AgySessionInstance,
  SubmissionBoundaryMode,
} from './types.ts';

export interface AntigravityServerAdapterOptions {
  daemonDir?: string;
  serverAddress?: string;
  csrfToken?: string;
  cascadeSource?: string;
  projectId?: string;
  projectName?: string;
  pollIntervalMs?: number;
}

export interface DiscoveredDaemon {
  baseUrl: string;
  csrfToken: string;
  pid?: number;
  version?: string;
  discoveryFile?: string;
}

interface DaemonDiscoveryFile {
  pid?: number;
  httpPort?: number;
  httpsPort?: number;
  lsVersion?: string;
  csrfToken?: string;
}

interface ClientModelConfig {
  label?: string;
  disabled?: boolean;
  modelOrAlias?: {
    model?: string;
    alias?: string;
  };
}

interface TrajectoryStep {
  type?: string;
  status?: string;
  plannerResponse?: {
    response?: string;
    modifiedResponse?: string;
  };
  notifyUser?: {
    notificationContent?: string;
  };
  errorMessage?: {
    error?: {
      userErrorMessage?: string;
      shortError?: string;
      fullError?: string;
      details?: string;
    };
  };
  runCommand?: {
    commandLine?: string;
    exitCode?: number;
    isDaemon?: boolean;
  };
  mcpTool?: {
    serverName?: string;
    toolCall?: { name?: string };
  };
  requestedInteraction?: Record<string, any>;
}

const DEFAULT_DAEMON_DIR = path.join(os.homedir(), '.gemini', 'antigravity', 'daemon');
const DEFAULT_POLL_INTERVAL_MS = 750;
const LS_SERVICE = 'exa.language_server_pb.LanguageServerService';

/**
 * Only these non-secret job-scoping variables are injected into Cascade `runCommand.env`.
 * Never forward parent process.env or Telegram/DB secrets.
 */
const SANITIZED_RUN_COMMAND_ENV_KEYS = new Set([
  'JOBAUTOM_WORKSPACE_DIR',
  'JOBAUTOM_SESSION_NONCE',
  'JOBAUTOM_SUBMIT_TOKEN_MODE',
  'AGY_MODEL',
  'AGY_INSTANCE',
]);

const TERMINAL_STEP_STATUSES = new Set([
  'CORTEX_STEP_STATUS_DONE',
  'CORTEX_STEP_STATUS_ERROR',
  'CORTEX_STEP_STATUS_CANCELED',
  'CORTEX_STEP_STATUS_CLEARED',
  'CORTEX_STEP_STATUS_INTERRUPTED',
  'CORTEX_STEP_STATUS_INVALID',
]);

// Step types that represent scheduler/retry/wakeup boundaries rather than the end of an agent response.
const TRANSIENT_IDLE_STEP_TYPES = new Set([
  'CORTEX_STEP_TYPE_SYSTEM_MESSAGE',
  'CORTEX_STEP_TYPE_USER_INPUT',
  'CORTEX_STEP_TYPE_ERROR_MESSAGE',
]);

function normalizeServerAddress(rawAddress: string): string {
  const trimmed = rawAddress.trim().replace(/\/+$/, '');
  if (trimmed.startsWith('http://') || trimmed.startsWith('https://')) {
    return trimmed;
  }
  return `http://${trimmed}`;
}

function buildSanitizedCommandEnv(
  workspaceDir: string,
  overrides?: Record<string, string>
): Record<string, string> {
  const env: Record<string, string> = {
    JOBAUTOM_WORKSPACE_DIR: workspaceDir,
  };
  if (overrides) {
    for (const [key, val] of Object.entries(overrides)) {
      if (SANITIZED_RUN_COMMAND_ENV_KEYS.has(key) && typeof val === 'string') {
        env[key] = val;
      }
    }
  }
  return env;
}

function extractConversationFlag(config: AgySessionConfig): {
  conversationId?: string;
  shouldContinue: boolean;
} {
  const flags = config.extraFlags ?? [];
  let conversationId: string | undefined;
  let shouldContinue = false;

  for (let i = 0; i < flags.length; i++) {
    const f = flags[i];
    if (f === '--conversation' && i + 1 < flags.length && flags[i + 1]?.trim()) {
      conversationId = flags[i + 1].trim();
      i++;
    } else if (f.startsWith('--conversation=')) {
      const val = f.slice('--conversation='.length).trim();
      if (val) conversationId = val;
    } else if (f === '--continue') {
      shouldContinue = true;
    }
  }

  if (!conversationId && shouldContinue) {
    const convFile = path.join(config.workspaceDir, '.agy', 'conversation_id');
    try {
      if (fs.existsSync(convFile)) {
        const stored = fs.readFileSync(convFile, 'utf8').trim();
        if (stored) conversationId = stored;
      }
    } catch {
      // ignore unreadable fallback file
    }
  }

  return { conversationId, shouldContinue };
}

function readPromptContent(config: AgySessionConfig): string {
  if (config.promptFilePath && fs.existsSync(config.promptFilePath)) {
    return fs.readFileSync(config.promptFilePath, 'utf8');
  }
  const flags = config.extraFlags ?? [];
  for (let i = 0; i < flags.length; i++) {
    if (flags[i] === '-p' && i + 1 < flags.length) {
      return flags[i + 1];
    }
  }
  throw new Error('AntigravityServerAdapter requires promptFilePath or -p prompt content');
}

function buildAutoInteractionPayload(
  cascadeId: string,
  stepIndex: number,
  requested: Record<string, any>
): Record<string, unknown> | null {
  if (!requested || typeof requested !== 'object') return null;

  const interaction: Record<string, unknown> = {
    trajectoryId: cascadeId,
    stepIndex,
  };

  if (requested.runCommand) {
    const cmdLine =
      requested.runCommand.proposedCommandLine ||
      requested.runCommand.commandLine ||
      '';
    interaction.runCommand = {
      confirm: true,
      ...(cmdLine ? { proposedCommandLine: cmdLine, submittedCommandLine: cmdLine } : {}),
    };
    return { cascadeId, interaction };
  }

  if (requested.filePermission) {
    interaction.filePermission = {
      allow: true,
      scope: 'PERMISSION_SCOPE_WORKSPACE',
      ...(requested.filePermission.absolutePathUri
        ? { absolutePathUri: requested.filePermission.absolutePathUri }
        : {}),
    };
    return { cascadeId, interaction };
  }

  if (requested.permission) {
    interaction.permission = {
      allow: true,
      scope: 'PERMISSION_SCOPE_WORKSPACE',
    };
    return { cascadeId, interaction };
  }

  if (requested.mcp) {
    interaction.mcp = { confirm: true };
    return { cascadeId, interaction };
  }

  if (requested.approvalInteraction) {
    interaction.approvalInteraction = { confirm: true };
    return { cascadeId, interaction };
  }

  if (requested.openBrowserUrl) {
    interaction.openBrowserUrl = { confirm: true };
    return { cascadeId, interaction };
  }

  if (requested.sendCommandInput) {
    interaction.sendCommandInput = { confirm: true };
    return { cascadeId, interaction };
  }

  if (requested.readUrlContent) {
    interaction.readUrlContent = { confirm: true };
    return { cascadeId, interaction };
  }

  return null;
}

function summarizeCompletedToolStep(stepIndex: number, step: TrajectoryStep): string | null {
  const type = step.type ?? 'UNKNOWN';
  const status = step.status ?? '';
  if (type === 'CORTEX_STEP_TYPE_RUN_COMMAND' && step.runCommand) {
    const cmd = (step.runCommand.commandLine ?? '').replace(/\s+/g, ' ').trim().slice(0, 100);
    return `[hub-step #${stepIndex}] RUN_COMMAND (${status}, exit=${step.runCommand.exitCode ?? '?'}): ${cmd}`;
  }
  if (type === 'CORTEX_STEP_TYPE_MCP_TOOL' && step.mcpTool) {
    const srv = step.mcpTool.serverName ?? 'mcp';
    const tool = step.mcpTool.toolCall?.name ?? 'tool';
    return `[hub-step #${stepIndex}] MCP_TOOL (${status}): ${srv}.${tool}`;
  }
  if (
    type === 'CORTEX_STEP_TYPE_PLANNER_RESPONSE' ||
    type === 'CORTEX_STEP_TYPE_USER_INPUT' ||
    type === 'CORTEX_STEP_TYPE_NOTIFY_USER' ||
    type === 'CORTEX_STEP_TYPE_ERROR_MESSAGE'
  ) {
    return null;
  }
  return `[hub-step #${stepIndex}] ${type.replace(/^CORTEX_STEP_TYPE_/, '')} (${status})`;
}

/**
 * Connect HTTP+JSON Adapter for the Antigravity Desktop Hub Server (`language_server`).
 * Discovers the active daemon via `~/.gemini/antigravity/daemon/ls_*.json` (or explicit
 * `serverAddress` + `csrfToken`) and orchestrates isolated workspace cascades without
 * spawning `agy` CLI subprocesses or mutating global IDE permission settings.
 */
export class AntigravityServerAdapter implements AgySessionAdapter {
  readonly submissionBoundaryMode: SubmissionBoundaryMode = 'enforced_token';
  private readonly options: AntigravityServerAdapterOptions;

  constructor(options: AntigravityServerAdapterOptions = {}) {
    this.options = options;
  }

  private async callRpc<T = Record<string, any>>(
    conn: DiscoveredDaemon,
    method: string,
    body: Record<string, unknown>,
    timeoutMs: number = 15_000,
    service: string = LS_SERVICE
  ): Promise<T> {
    const url = `${conn.baseUrl}/${service}/${method}`;
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Connect-Protocol-Version': '1',
        'x-codeium-csrf-token': conn.csrfToken,
        'x-antigravity-csrf-token': conn.csrfToken,
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });

    const text = await res.text();
    let parsed: any = {};
    if (text.trim().length > 0) {
      try {
        parsed = JSON.parse(text);
      } catch {
        parsed = { raw: text };
      }
    }

    if (!res.ok) {
      const msg =
        typeof parsed?.message === 'string'
          ? parsed.message
          : text.slice(0, 300) || res.statusText;
      const err = new Error(`Antigravity RPC ${method} failed (HTTP ${res.status}): ${msg}`);
      (err as any).httpStatus = res.status;
      throw err;
    }

    return parsed as T;
  }

  async discoverDaemon(): Promise<DiscoveredDaemon> {
    if (this.options.serverAddress && this.options.csrfToken) {
      const candidate: DiscoveredDaemon = {
        baseUrl: normalizeServerAddress(this.options.serverAddress),
        csrfToken: this.options.csrfToken,
        version: 'configured',
      };
      await this.callRpc(candidate, 'GetStatus', {}, 3_000);
      return candidate;
    }

    const daemonDir = this.options.daemonDir || DEFAULT_DAEMON_DIR;
    if (!fs.existsSync(daemonDir)) {
      throw new Error(`Antigravity daemon discovery directory does not exist: ${daemonDir}`);
    }

    const candidates = fs
      .readdirSync(daemonDir)
      .filter((name) => /^ls_.*\.json$/.test(name))
      .map((name) => {
        const full = path.join(daemonDir, name);
        let mtimeMs = 0;
        try {
          mtimeMs = fs.statSync(full).mtimeMs;
        } catch {
          // ignore
        }
        return { name, full, mtimeMs };
      })
      .sort((a, b) => b.mtimeMs - a.mtimeMs);

    if (candidates.length === 0) {
      throw new Error(
        `No Antigravity Hub Server discovery file (ls_*.json) found in ${daemonDir}`
      );
    }

    const errors: string[] = [];
    for (const file of candidates) {
      try {
        const raw = JSON.parse(fs.readFileSync(file.full, 'utf8')) as DaemonDiscoveryFile;
        if (!raw || typeof raw.httpPort !== 'number' || raw.httpPort <= 0 || !raw.csrfToken) {
          errors.push(`${file.name}: missing httpPort or csrfToken`);
          continue;
        }
        if (typeof raw.pid === 'number' && raw.pid > 0 && !isPidAlive(raw.pid)) {
          errors.push(`${file.name}: daemon PID ${raw.pid} is not running`);
          continue;
        }

        const candidate: DiscoveredDaemon = {
          baseUrl: `http://127.0.0.1:${raw.httpPort}`,
          csrfToken: raw.csrfToken,
          pid: raw.pid,
          version: raw.lsVersion,
          discoveryFile: file.full,
        };
        await this.callRpc(candidate, 'GetStatus', {}, 3_000);
        return candidate;
      } catch (err: any) {
        errors.push(`${file.name}: ${err?.message ?? err}`);
      }
    }

    throw new Error(
      `Antigravity Desktop server unavailable (${errors.join('; ')})`
    );
  }

  async checkCapability(_executablePath?: string): Promise<{ ok: boolean; reason?: string }> {
    try {
      const daemon = await this.discoverDaemon();
      const authRes = await this.callRpc<{ hasToken?: boolean }>(daemon, 'HasAuthToken', {}, 5_000);
      if (authRes && authRes.hasToken === false) {
        return {
          ok: false,
          reason: 'Antigravity Desktop server is running but not logged in (HasAuthToken=false)',
        };
      }
      return { ok: true };
    } catch (err: any) {
      return {
        ok: false,
        reason: err?.message ?? 'Failed to connect to Antigravity Desktop server',
      };
    }
  }

  private async resolveRequestedModel(
    conn: DiscoveredDaemon,
    modelTier: string
  ): Promise<Record<string, unknown>> {
    const requested = (modelTier ?? '').trim();
    const lower = requested.toLowerCase();

    if (requested.startsWith('MODEL_ALIAS_')) {
      return { alias: requested };
    }
    if (requested.startsWith('MODEL_')) {
      return { model: requested };
    }
    if (lower === 'auto') {
      return { alias: 'MODEL_ALIAS_AUTO' };
    }
    if (lower === 'recommended') {
      return { alias: 'MODEL_ALIAS_RECOMMENDED' };
    }

    let defaultModelOrAlias: Record<string, unknown> | undefined;
    let clientModels: ClientModelConfig[] = [];

    try {
      const userStatus = await this.callRpc<Record<string, any>>(conn, 'GetUserStatus', {}, 5_000);
      const modelData = userStatus?.userStatus?.cascadeModelConfigData;
      if (modelData?.defaultOverrideModelConfig?.modelOrAlias) {
        defaultModelOrAlias = modelData.defaultOverrideModelConfig.modelOrAlias;
      }
      if (Array.isArray(modelData?.clientModelConfigs)) {
        clientModels = modelData.clientModelConfigs.filter(
          (m: ClientModelConfig) => !m.disabled && m.modelOrAlias
        );
      }
    } catch {
      // Fallback below
    }

    if (!requested || lower === 'inherit' || lower === 'default') {
      return (
        defaultModelOrAlias ??
        clientModels[0]?.modelOrAlias ?? { alias: 'MODEL_ALIAS_AUTO' }
      );
    }

    const normalizeModelText = (val: string) =>
      val.toLowerCase().replace(/[()_-]+/g, ' ').replace(/\s+/g, ' ').trim();
    const norm = normalizeModelText(lower);
    const exactMatch = clientModels.find((m) =>
      normalizeModelText(m.label ?? '').includes(norm)
    );
    if (exactMatch?.modelOrAlias) {
      return exactMatch.modelOrAlias;
    }

    const tierMatchers: Record<string, string[]> = {
      pro: ['high', 'xhigh', 'pro'],
      high: ['high'],
      xhigh: ['xhigh'],
      flash: ['medium', 'flash'],
      medium: ['medium'],
      flash_lite: ['low', 'lite'],
      low: ['low'],
    };
    const needles = tierMatchers[lower] ?? [norm];
    for (const needle of needles) {
      const match = clientModels.find((m) =>
        normalizeModelText(m.label ?? '').includes(needle)
      );
      if (match?.modelOrAlias) {
        return match.modelOrAlias;
      }
    }

    return (
      defaultModelOrAlias ??
      clientModels[0]?.modelOrAlias ?? { alias: 'MODEL_ALIAS_AUTO' }
    );
  }

  private async resolveProjectId(conn: DiscoveredDaemon): Promise<string | undefined> {
    if (this.options.projectId?.trim()) {
      return this.options.projectId.trim();
    }

    const desiredName = (this.options.projectName?.trim() || 'JobAutom').toLowerCase();
    try {
      const listed = await this.callRpc<{ projectIds?: string[] }>(conn, 'ListProjects', {}, 3_000);
      const projectIds = Array.isArray(listed.projectIds) ? listed.projectIds : [];
      if (projectIds.length === 0) return undefined;

      // Fast path when targeting the default JobAutom CLI project
      if (desiredName === 'jobautom' && projectIds.includes('default-cli-project')) {
        return 'default-cli-project';
      }

      for (const pid of projectIds) {
        if (!pid || pid === 'outside-of-project') continue;
        try {
          const read = await this.callRpc<{ project?: { id?: string; name?: string } }>(
            conn,
            'ReadProject',
            { id: pid },
            3_000
          );
          if (read.project?.name?.trim().toLowerCase() === desiredName) {
            return read.project.id || pid;
          }
        } catch {
          // ignore unreadable project
        }
      }

      if (projectIds.includes('default-cli-project')) {
        return 'default-cli-project';
      }
    } catch {
      // Optional on mocks or servers without ListProjects
    }
    return undefined;
  }

  private async fetchRunSummary(
    conn: DiscoveredDaemon,
    cascadeId: string
  ): Promise<{ status?: string; numTotalSteps?: number }> {
    try {
      const all = await this.callRpc<{
        trajectorySummaries?: Record<string, { status?: string; stepCount?: number }>;
      }>(conn, 'GetAllCascadeTrajectories', {}, 10_000);
      const summary = all?.trajectorySummaries?.[cascadeId];
      if (summary) {
        return {
          status: summary.status,
          numTotalSteps: typeof summary.stepCount === 'number' ? summary.stepCount : 0,
        };
      }
    } catch {
      // Fallback to single-trajectory RPC if GetAllCascadeTrajectories is unavailable
    }

    return await this.callRpc<{ status?: string; numTotalSteps?: number }>(
      conn,
      'GetCascadeTrajectory',
      { cascadeId },
      20_000
    );
  }

  private buildCascadeConfig(
    requestedModel: Record<string, unknown>,
    sanitizedEnv: Record<string, string>
  ): Record<string, unknown> {
    return {
      plannerConfig: {
        conversational: { agenticMode: true },
        requestedModel,
        toolConfig: {
          autoAllowAllInteractions: true,
          autoInteractionBehavior: 'AUTO_INTERACTION_BEHAVIOR_ALLOW_ALL',
          runCommand: {
            enableTerminalSandbox: false,
            ...(Object.keys(sanitizedEnv).length > 0 ? { env: sanitizedEnv } : {}),
            autoCommandConfig: {
              autoExecutionPolicy: 'CASCADE_COMMANDS_AUTO_EXECUTION_EAGER',
              enableModelAutoRun: true,
            },
          },
          permissionConfig: {
            effectivePermissionPreset: 'AGENT_PERMISSION_PRESET_TURBO',
          },
        },
      },
    };
  }

  async spawnSession(config: AgySessionConfig): Promise<AgySessionInstance> {
    const events = new EventEmitter();
    const sessionId = `agysrv-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    let conn = await this.discoverDaemon();
    const promptText = readPromptContent(config);
    const sanitizedEnv = buildSanitizedCommandEnv(config.workspaceDir, config.environment);
    const requestedModel = await this.resolveRequestedModel(conn, config.modelTier);
    const cascadeConfig = this.buildCascadeConfig(requestedModel, sanitizedEnv);

    const { conversationId: resumeConversationId } = extractConversationFlag(config);
    let cascadeId: string;
    let initialStepCount = 0;

    if (resumeConversationId) {
      cascadeId = resumeConversationId;
      const existing = await this.callRpc<{ numTotalSteps?: number }>(
        conn,
        'GetCascadeTrajectory',
        { cascadeId },
        10_000
      );
      initialStepCount = typeof existing.numTotalSteps === 'number' ? existing.numTotalSteps : 0;
    } else {
      const resolvedWs = path.resolve(config.workspaceDir);
      const resolvedProjectId = await this.resolveProjectId(conn);
      const started = await this.callRpc<{ cascadeId?: string }>(
        conn,
        'StartCascade',
        {
          source: this.options.cascadeSource || 'CORTEX_TRAJECTORY_SOURCE_CASCADE_CLIENT',
          workspaceUris: [`file://${resolvedWs}`],
          interactionMode: 'INTERACTION_MODE_NON_INTERACTIVE',
          ...(resolvedProjectId ? { projectEnvConfig: { projectId: resolvedProjectId } } : {}),
        },
        15_000
      );
      if (!started.cascadeId) {
        throw new Error('Antigravity StartCascade returned empty cascadeId');
      }
      cascadeId = started.cascadeId;
    }

    let isAlive = true;
    let terminated = false;
    let exitEmitted = false;
    let pollTimer: NodeJS.Timeout | undefined;
    let pollingInFlight = false;

    const emitExitOnce = (code: number | null, signal: string | null) => {
      if (exitEmitted) return;
      exitEmitted = true;
      isAlive = false;
      if (pollTimer) {
        clearTimeout(pollTimer);
        pollTimer = undefined;
      }
      events.emit('exit', code, signal);
    };

    const emitStdout = (line: string) => {
      events.emit('stdout', Buffer.from(line, 'utf8'));
    };

    const emitStderr = (line: string) => {
      events.emit('stderr', Buffer.from(line, 'utf8'));
    };

    let stepCursor = initialStepCount;
    const emittedTextLen = new Map<number, number>();
    const finalizedTextSteps = new Set<number>();
    const loggedToolSteps = new Set<number>();
    const reportedErrors = new Set<number>();
    const approvedInteractions = new Set<number>();
    let lastErrorText: string | undefined;
    let lastErrorStepIndex = -1;
    let lastStepType = '';
    let sawActiveOrNewSteps = false;
    let emptyIdleTicks = 0;
    let consecutiveSettledIdleTicks = 0;
    let consecutivePollErrors = 0;

    const processStep = async (stepIndex: number, step: TrajectoryStep) => {
      const type = step.type ?? '';
      const status = step.status ?? '';
      const isTerminal = TERMINAL_STEP_STATUSES.has(status);
      if (type) {
        lastStepType = type;
      }

      if (type === 'CORTEX_STEP_TYPE_USER_INPUT') {
        return;
      }

      if (type === 'CORTEX_STEP_TYPE_PLANNER_RESPONSE') {
        const rawResp = step.plannerResponse?.response;
        const modResp = step.plannerResponse?.modifiedResponse;
        const text =
          typeof rawResp === 'string' && rawResp.length > 0
            ? rawResp
            : isTerminal && typeof modResp === 'string'
              ? modResp
              : '';
        if (text.length > 0 && stepIndex > lastErrorStepIndex) {
          lastErrorText = undefined;
        }
        const prevLen = emittedTextLen.get(stepIndex) ?? 0;
        if (text.length > prevLen) {
          const delta = text.slice(prevLen);
          emittedTextLen.set(stepIndex, text.length);
          emitStdout(
            JSON.stringify({
              event: 'step_update',
              step_update: { step_type: 'agent_response', text_delta: delta },
            }) + '\n'
          );
        }
        if (isTerminal && !finalizedTextSteps.has(stepIndex)) {
          finalizedTextSteps.add(stepIndex);
          if (text.length > 0 && !text.endsWith('\n')) {
            emitStdout(
              JSON.stringify({
                event: 'step_update',
                step_update: { step_type: 'agent_response', text_delta: '\n' },
              }) + '\n'
            );
          }
        }
      } else if (type === 'CORTEX_STEP_TYPE_NOTIFY_USER') {
        if (isTerminal && !finalizedTextSteps.has(stepIndex)) {
          finalizedTextSteps.add(stepIndex);
          const msg = step.notifyUser?.notificationContent ?? '';
          if (msg) {
            if (stepIndex > lastErrorStepIndex) {
              lastErrorText = undefined;
            }
            const withNewline = msg.endsWith('\n') ? msg : `${msg}\n`;
            emitStdout(
              JSON.stringify({
                event: 'step_update',
                step_update: { step_type: 'agent_response', text_delta: withNewline },
              }) + '\n'
            );
          }
        }
      } else if (type === 'CORTEX_STEP_TYPE_ERROR_MESSAGE') {
        if (!reportedErrors.has(stepIndex)) {
          reportedErrors.add(stepIndex);
          const errObj = step.errorMessage?.error;
          const errMsg =
            errObj?.userErrorMessage ||
            errObj?.shortError ||
            errObj?.fullError ||
            errObj?.details ||
            'Antigravity agent error step recorded';
          lastErrorText = errMsg;
          lastErrorStepIndex = stepIndex;
          emitStderr(`[antigravity-server] ${errMsg}\n`);
        }
      } else if (
        type === 'CORTEX_STEP_TYPE_RUN_COMMAND' &&
        isTerminal &&
        step.runCommand?.exitCode === 0 &&
        stepIndex > lastErrorStepIndex
      ) {
        lastErrorText = undefined;
      }

      if (status === 'CORTEX_STEP_STATUS_WAITING' && step.requestedInteraction && !approvedInteractions.has(stepIndex)) {
        approvedInteractions.add(stepIndex);
        const payload = buildAutoInteractionPayload(cascadeId, stepIndex, step.requestedInteraction);
        if (payload) {
          emitStderr(
            `[antigravity-server] Auto-approving waiting interaction at step #${stepIndex} (${type})\n`
          );
          await this.callRpc(conn, 'HandleCascadeUserInteraction', payload, 10_000).catch((err) => {
            emitStderr(
              `[antigravity-server] Auto-approval failed at step #${stepIndex}: ${err?.message ?? err}\n`
            );
          });
        } else {
          emitStderr(
            `[antigravity-server] Unhandled interactive prompt at step #${stepIndex} (${Object.keys(step.requestedInteraction).join(', ')})\n`
          );
        }
      }

      if (isTerminal && !loggedToolSteps.has(stepIndex)) {
        loggedToolSteps.add(stepIndex);
        const summary = summarizeCompletedToolStep(stepIndex, step);
        if (summary) {
          emitStdout(`${summary}\n`);
        }
      }
    };

    const drainSteps = async (): Promise<{ hasActiveStep: boolean; hadStepProgress: boolean }> => {
      const stepsRes = await this.callRpc<{ steps?: TrajectoryStep[] }>(
        conn,
        'GetCascadeTrajectorySteps',
        { cascadeId, stepOffset: stepCursor },
        20_000
      );
      const steps = Array.isArray(stepsRes.steps) ? stepsRes.steps : [];
      const prevCursor = stepCursor;
      for (let offset = 0; offset < steps.length; offset++) {
        await processStep(stepCursor + offset, steps[offset]);
      }

      let hasActiveStep = false;
      for (const s of steps) {
        const st = s?.status ?? '';
        if (!TERMINAL_STEP_STATUSES.has(st)) {
          const isDaemonCmd =
            s?.type === 'CORTEX_STEP_TYPE_RUN_COMMAND' && s?.runCommand?.isDaemon === true;
          if (!isDaemonCmd) {
            hasActiveStep = true;
            break;
          }
        }
      }

      let advance = 0;
      while (advance < steps.length) {
        const st = steps[advance]?.status ?? '';
        if (!TERMINAL_STEP_STATUSES.has(st)) break;
        const absIdx = stepCursor + advance;
        emittedTextLen.delete(absIdx);
        finalizedTextSteps.delete(absIdx);
        loggedToolSteps.delete(absIdx);
        reportedErrors.delete(absIdx);
        approvedInteractions.delete(absIdx);
        advance++;
      }
      stepCursor += advance;
      return {
        hasActiveStep,
        hadStepProgress: stepCursor > prevCursor || steps.length > 0,
      };
    };

    const self = this;

    // Defer init stdout + polling to next tick after return so WorkerDaemon.attachSessionMonitoring
    // has already subscribed to instance.events and registered ActiveSession.
    const pollInterval = Math.max(40, this.options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS);

    const scheduleNextPoll = () => {
      if (terminated || exitEmitted) return;
      pollTimer = setTimeout(() => {
        runPollTick().catch(() => {});
      }, pollInterval);
      pollTimer.unref?.();
    };

    const instance: AgySessionInstance = {
      sessionId,
      conversationId: cascadeId,
      pid: undefined, // Shared daemon PID must never be tracked/killed by ProcessTree
      submissionBoundaryMode: 'enforced_token',
      get isAlive() {
        return isAlive;
      },
      events,
      async sendInput(input: string) {
        if (!isAlive || terminated) {
          throw new Error('Cannot send input: antigravity server session is not alive or closed');
        }
        consecutiveSettledIdleTicks = 0;
        await self.callRpc(conn, 'SendUserCascadeMessage', {
          cascadeId,
          items: [{ text: input }],
          cascadeConfig,
        });
      },
      async terminate(_signal?: string) {
        terminated = true;
        isAlive = false;
        if (pollTimer) {
          clearTimeout(pollTimer);
          pollTimer = undefined;
        }
        try {
          const activeConn = await self.discoverDaemon().catch(() => conn);
          await self.callRpc(
            activeConn,
            'CancelCascadeInvocation',
            { cascadeId, killBackgroundTasks: true },
            5_000
          );
        } catch {
          // Best-effort cancellation
        }
        emitExitOnce(130, 'SIGTERM');
      },
    };

    const runPollTick = async () => {
      if (terminated || exitEmitted || pollingInFlight) return;
      pollingInFlight = true;
      try {
        let traj: { status?: string; numTotalSteps?: number };
        try {
          traj = await this.fetchRunSummary(conn, cascadeId);
          consecutivePollErrors = 0;
        } catch (err: any) {
          consecutivePollErrors++;
          // Attempt daemon re-discovery on connection failure
          if (consecutivePollErrors === 1) {
            conn = await this.discoverDaemon().catch(() => conn);
          }
          if (consecutivePollErrors >= 5) {
            emitStderr(`[antigravity-server] Poll error: ${err?.message ?? err}\n`);
            emitExitOnce(1, null);
            return;
          }
          scheduleNextPoll();
          return;
        }

        const totalSteps = typeof traj.numTotalSteps === 'number' ? traj.numTotalSteps : 0;
        const status = traj.status ?? 'CASCADE_RUN_STATUS_UNSPECIFIED';
        if (status !== 'CASCADE_RUN_STATUS_IDLE' || totalSteps > initialStepCount) {
          sawActiveOrNewSteps = true;
        } else {
          emptyIdleTicks++;
        }

        const drainState = await drainSteps();

        // Keep polling while language_server reports IDLE between a backgrounded non-daemon
        // tool (e.g. run_command exceeding WaitMsBeforeAsync), its SYSTEM_MESSAGE wakeup,
        // or transient HTTP 503 retries before the planner emits its final response.
        if (status === 'CASCADE_RUN_STATUS_IDLE' && !drainState.hasActiveStep && !drainState.hadStepProgress) {
          consecutiveSettledIdleTicks++;
        } else {
          consecutiveSettledIdleTicks = 0;
          if (drainState.hasActiveStep || drainState.hadStepProgress) {
            sawActiveOrNewSteps = true;
          }
        }

        const requiredSettledIdleTicks = TRANSIENT_IDLE_STEP_TYPES.has(lastStepType) ? 16 : 4;
        const readyToExitAfterActivity =
          sawActiveOrNewSteps && consecutiveSettledIdleTicks >= requiredSettledIdleTicks;
        const stalledWithNoActivity = !sawActiveOrNewSteps && emptyIdleTicks >= 8;

        if (status === 'CASCADE_RUN_STATUS_IDLE' && !drainState.hasActiveStep && (readyToExitAfterActivity || stalledWithNoActivity)) {
          // Final drain pass to capture any step completed right as status flipped to IDLE
          const finalDrain = await drainSteps();
          if (finalDrain.hasActiveStep) {
            consecutiveSettledIdleTicks = 0;
            scheduleNextPoll();
            return;
          }
          const hasFailure = Boolean(lastErrorText) || !sawActiveOrNewSteps;
          emitStdout(
            JSON.stringify({
              event: 'result',
              result: {
                status: hasFailure ? 'ERROR' : 'OK',
                ...(lastErrorText ? { error: lastErrorText } : {}),
              },
            }) + '\n'
          );
          await new Promise((r) => setTimeout(r, 25));
          emitExitOnce(hasFailure ? 1 : 0, null);
          return;
        }
      } catch (err: any) {
        emitStderr(`[antigravity-server] Stream loop error: ${err?.message ?? err}\n`);
        emitExitOnce(1, null);
        return;
      } finally {
        pollingInFlight = false;
      }
      scheduleNextPoll();
    };

    await this.callRpc(
      conn,
      'SendUserCascadeMessage',
      {
        cascadeId,
        items: [{ text: promptText }],
        cascadeConfig,
      },
      15_000
    );

    const startTimer = setTimeout(() => {
      if (terminated || exitEmitted) return;
      emitStdout(JSON.stringify({ event: 'init', conversation_id: cascadeId }) + '\n');
      scheduleNextPoll();
    }, 0);
    startTimer.unref?.();

    return instance;
  }

  async terminateSession(instance: AgySessionInstance, signal?: string): Promise<void> {
    await instance.terminate(signal);
  }

  async cancelConversation(conversationId: string): Promise<void> {
    if (!conversationId || !conversationId.trim()) return;
    try {
      const conn = await this.discoverDaemon();
      await this.callRpc(
        conn,
        'CancelCascadeInvocation',
        { cascadeId: conversationId.trim(), killBackgroundTasks: true },
        5_000
      );
    } catch {
      // Best-effort cancellation on boot recovery
    }
  }
}
