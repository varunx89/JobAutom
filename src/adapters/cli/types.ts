import type { EventEmitter } from 'node:events';

export interface AgySessionConfig {
  executablePath: string;
  workspaceDir: string;
  modelTier: string;
  promptFilePath: string;
  sessionTimeoutSec: number;
  extraFlags?: string[];
  environment?: Record<string, string>;
}

export interface AgySessionInstance {
  sessionId: string;
  pid?: number;
  isAlive: boolean;
  events: EventEmitter;
  sendInput(input: string): Promise<void>;
  terminate(signal?: string): Promise<void>;
}

export interface AgySessionAdapter {
  spawnSession(config: AgySessionConfig): Promise<AgySessionInstance>;
  terminateSession(instance: AgySessionInstance, signal?: string): Promise<void>;
}
