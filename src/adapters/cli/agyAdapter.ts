import { spawn, type ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import type {
  AgySessionAdapter,
  AgySessionConfig,
  AgySessionInstance,
  SubmissionBoundaryMode,
} from './types.ts';
import { terminateProcessTree } from './processTree.ts';

/**
 * Minimal environment variable allowlist for agy subprocess.
 * Only variables on this list are passed to the child process.
 * Prevents inadvertently leaking bot tokens, DB paths, admin IDs, or API secrets.
 */
const ENV_ALLOWLIST = new Set([
  // Runtime essentials
  'PATH',
  'HOME',
  'USER',
  'LOGNAME',
  'SHELL',
  'TERM',
  'LANG',
  'LC_ALL',
  'LC_CTYPE',
  'TZ',
  // Node.js runtime mode (NODE_OPTIONS omitted intentionally to avoid preload injection)
  'NODE_ENV',
  // agy-cli configuration
  'AGY_CONFIG_DIR',
  'AGY_MODEL',
  'AGY_LOG_LEVEL',
  'AGY_INSTANCE',
  // Workspace injection (injected by JobAutom, not inherited)
  'JOBAUTOM_WORKSPACE_DIR',
  'JOBAUTOM_SESSION_NONCE',
  'JOBAUTOM_SUBMIT_TOKEN_MODE',
  // Temporary directory
  'TMPDIR',
  'TEMP',
  'TMP',
  // XDG
  'XDG_CACHE_HOME',
  'XDG_CONFIG_HOME',
  'XDG_DATA_HOME',
  // macOS
  'DEVELOPER_DIR',
]);

/**
 * Builds a minimal sanitized environment for the agy subprocess.
 * Starts from a clean slate (not process.env) to prevent accidental leakage.
 */
function buildSanitizedEnv(
  workspaceDir: string,
  sessionNonce: string,
  overrides?: Record<string, string>
): Record<string, string> {
  const env: Record<string, string> = {};

  for (const key of ENV_ALLOWLIST) {
    const val = process.env[key];
    if (val !== undefined) {
      env[key] = val;
    }
  }

  env['JOBAUTOM_WORKSPACE_DIR'] = workspaceDir;
  env['JOBAUTOM_SESSION_NONCE'] = sessionNonce;

  if (overrides) {
    for (const [k, v] of Object.entries(overrides)) {
      if (ENV_ALLOWLIST.has(k)) {
        env[k] = v;
      }
    }
  }

  return env;
}

function resolveExecutableOnPath(executablePath: string): string | null {
  if (!executablePath || !executablePath.trim()) return null;
  const trimmed = executablePath.trim();
  const mode = process.platform === 'win32' ? fs.constants.F_OK : fs.constants.X_OK;

  if (trimmed.includes('/') || trimmed.includes('\\')) {
    try {
      fs.accessSync(trimmed, mode);
      return fs.statSync(trimmed).isFile() ? trimmed : null;
    } catch {
      return null;
    }
  }

  const pathVar = process.env.PATH || '';
  for (const dir of pathVar.split(path.delimiter)) {
    if (!dir) continue;
    const candidate = path.join(dir, trimmed);
    try {
      fs.accessSync(candidate, mode);
      if (fs.statSync(candidate).isFile()) {
        return candidate;
      }
    } catch {
      // keep searching PATH
    }
  }

  return null;
}

const MAX_INLINE_PROMPT_BYTES = 65_536;

/**
 * Builds the CLI argument vector for spawning `agy` (or a compatible test fixture).
 * Uses `-p <prompt>` + `--output-format stream-json` + `--dangerously-skip-permissions`
 * for real `agy` headless runs unless overridden via `extraFlags`.
 */
export function buildAgyCliArgs(config: AgySessionConfig): string[] {
  const args: string[] = [];
  if (config.modelTier && config.modelTier !== 'inherit') {
    args.push('--model', config.modelTier);
  }
  if (config.promptFilePath) {
    let promptArg: string | undefined;
    try {
      const content = fs.readFileSync(config.promptFilePath, 'utf8');
      if (Buffer.byteLength(content, 'utf8') <= MAX_INLINE_PROMPT_BYTES) {
        promptArg = content;
      } else {
        promptArg = `Read and follow every instruction in ${config.promptFilePath}`;
      }
    } catch {
      promptArg = `Read and follow every instruction in ${config.promptFilePath}`;
    }
    args.push('-p', promptArg);
  }

  const exeBase = path.basename(config.executablePath).replace(/\.exe$/i, '').toLowerCase();
  const extraFlags = (config.extraFlags ?? []).filter(
    (flag): flag is string => typeof flag === 'string' && !flag.includes('\0')
  );

  if (exeBase === 'agy') {
    if (!extraFlags.some((f) => f === '--output-format' || f.startsWith('--output-format='))) {
      args.push('--output-format', 'stream-json');
    }
    if (
      !extraFlags.some(
        (f) => f === '--dangerously-skip-permissions' || f === '--mode' || f.startsWith('--mode=')
      )
    ) {
      args.push('--dangerously-skip-permissions');
    }
  }

  args.push(...extraFlags);
  return args;
}

/**
 * Concrete Subprocess Adapter for antigravity-cli.
 * Executes CLI safely using argument arrays with ZERO shell string concatenation.
 * Passes only allowlisted environment variables to the subprocess.
 */
export class SubprocessAgyAdapter implements AgySessionAdapter {
  readonly submissionBoundaryMode: SubmissionBoundaryMode = 'enforced_token';

  async checkCapability(executablePath: string): Promise<{ ok: boolean; reason?: string }> {
    const resolved = resolveExecutableOnPath(executablePath);
    if (!resolved) {
      return {
        ok: false,
        reason: `Configured agy executable '${executablePath}' does not exist or is not executable`,
      };
    }
    return { ok: true };
  }

  async spawnSession(config: AgySessionConfig): Promise<AgySessionInstance> {
    const events = new EventEmitter();
    const sessionId = `agy-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;

    const args = buildAgyCliArgs(config);

    const sessionNonce = config.environment?.['JOBAUTOM_SESSION_NONCE'] ?? sessionId;
    const sanitizedEnv = buildSanitizedEnv(
      config.workspaceDir,
      sessionNonce,
      config.environment
    );

    const child: ChildProcess = spawn(config.executablePath, args, {
      cwd: config.workspaceDir,
      env: sanitizedEnv,
      stdio: ['pipe', 'pipe', 'pipe'],
      // Detached on POSIX enables process-group kill (kills entire agy + children tree)
      detached: process.platform !== 'win32',
    });

    let isAlive = true;
    let settledExit = false;
    let resolveExit!: () => void;
    const exitPromise = new Promise<void>((resolve) => {
      resolveExit = resolve;
    });

    const closePipes = () => {
      try {
        if (child.stdin && !child.stdin.destroyed) {
          child.stdin.destroy();
        }
      } catch {
        // ignore
      }
      try {
        child.stdout?.removeAllListeners('data');
        if (child.stdout && !child.stdout.destroyed) {
          child.stdout.destroy();
        }
      } catch {
        // ignore
      }
      try {
        child.stderr?.removeAllListeners('data');
        if (child.stderr && !child.stderr.destroyed) {
          child.stderr.destroy();
        }
      } catch {
        // ignore
      }
    };

    const finishExit = () => {
      if (!settledExit) {
        settledExit = true;
        resolveExit();
      }
    };

    child.stdout?.on('data', (chunk: Buffer) => {
      events.emit('stdout', chunk);
    });

    child.stderr?.on('data', (chunk: Buffer) => {
      events.emit('stderr', chunk);
    });

    // Swallow EPIPE on stdin if child dies while writing
    child.stdin?.on('error', () => {
      isAlive = false;
    });

    // Emit 'exit' on 'close' so all buffered stdout/stderr data events are delivered before exit flush
    child.once('close', (code: number | null, signal: string | null) => {
      isAlive = false;
      closePipes();
      finishExit();
      events.emit('exit', code, signal);
    });

    child.on('error', (err: Error) => {
      isAlive = false;
      closePipes();
      finishExit();
      events.emit('error', err);
    });

    const instance: AgySessionInstance = {
      sessionId,
      pid: child.pid,
      submissionBoundaryMode: 'enforced_token',
      get isAlive() {
        return isAlive;
      },
      events,
      async sendInput(input: string) {
        if (!isAlive || !child.stdin || child.stdin.destroyed || !child.stdin.writable) {
          throw new Error('Cannot send input: agy subprocess is not alive or stdin is closed');
        }
        await new Promise<void>((resolve, reject) => {
          child.stdin!.write(input + '\n', (err) => {
            if (err) reject(err);
            else resolve();
          });
        });
      },
      async terminate(signal: NodeJS.Signals = 'SIGTERM') {
        isAlive = false;
        try {
          if (child.stdin && !child.stdin.destroyed) {
            child.stdin.end();
          }
        } catch {
          // ignore
        }
        if (child.pid) {
          await terminateProcessTree(child.pid, signal);
        }
        closePipes();
        await Promise.race([
          exitPromise,
          new Promise<void>((r) => setTimeout(r, 1000)),
        ]);
      },
    };

    return instance;
  }

  async terminateSession(instance: AgySessionInstance, signal?: string): Promise<void> {
    await instance.terminate(signal as NodeJS.Signals);
  }
}
