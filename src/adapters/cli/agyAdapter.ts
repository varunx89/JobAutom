import { spawn, type ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import type { AgySessionAdapter, AgySessionConfig, AgySessionInstance } from './types.ts';
import { terminateProcessTree } from './processTree.ts';

/**
 * Concrete Subprocess Adapter for antigravity-cli.
 * Executes CLI safely using argument arrays with ZERO shell string concatenation.
 */
export class SubprocessAgyAdapter implements AgySessionAdapter {
  async spawnSession(config: AgySessionConfig): Promise<AgySessionInstance> {
    const events = new EventEmitter();
    const sessionId = `agy-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;

    // Build argument array safely
    const args: string[] = [];
    if (config.modelTier && config.modelTier !== 'inherit') {
      args.push('--model', config.modelTier);
    }
    if (config.promptFilePath) {
      args.push('--prompt-file', config.promptFilePath);
    }
    if (config.extraFlags) {
      args.push(...config.extraFlags);
    }

    const child: ChildProcess = spawn(config.executablePath, args, {
      cwd: config.workspaceDir,
      env: {
        ...process.env,
        ...config.environment,
        JOBAUTOM_WORKSPACE_DIR: config.workspaceDir,
      },
      stdio: ['pipe', 'pipe', 'pipe'],
      detached: process.platform !== 'win32', // Allows process group killing on POSIX
    });

    let isAlive = true;

    child.stdout?.on('data', (chunk: Buffer) => {
      events.emit('stdout', chunk.toString('utf8'));
    });

    child.stderr?.on('data', (chunk: Buffer) => {
      events.emit('stderr', chunk.toString('utf8'));
    });

    child.on('exit', (code, signal) => {
      isAlive = false;
      events.emit('exit', code, signal);
    });

    child.on('error', (err) => {
      isAlive = false;
      events.emit('error', err);
    });

    const instance: AgySessionInstance = {
      sessionId,
      pid: child.pid,
      get isAlive() {
        return isAlive;
      },
      events,
      async sendInput(input: string) {
        if (!isAlive || !child.stdin?.writable) return;
        child.stdin.write(input + '\n');
      },
      async terminate(signal: NodeJS.Signals = 'SIGTERM') {
        if (!isAlive || !child.pid) return;
        await terminateProcessTree(child.pid, signal);
        isAlive = false;
      },
    };

    return instance;
  }

  async terminateSession(instance: AgySessionInstance, signal?: string): Promise<void> {
    await instance.terminate(signal as NodeJS.Signals);
  }
}
