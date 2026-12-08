import type { EventEmitter } from 'node:events';

export type SubmissionBoundaryMode = 'enforced_token' | 'unrestricted_agent';

export interface AgySessionConfig {
  executablePath: string;
  workspaceDir: string;
  modelTier: string;
  promptFilePath?: string;
  sessionTimeoutSec: number;
  extraFlags?: string[];
  environment?: Record<string, string>;
}

export interface AgySessionInstance {
  sessionId: string;
  conversationId?: string;
  pid?: number;
  isAlive: boolean;
  events: EventEmitter;
  readonly submissionBoundaryMode?: SubmissionBoundaryMode;
  sendInput(input: string): Promise<void>;
  terminate(signal?: string): Promise<void>;
}

export interface AgySessionAdapter {
  readonly submissionBoundaryMode?: SubmissionBoundaryMode;
  checkCapability?(executablePath: string): Promise<{ ok: boolean; reason?: string }>;
  spawnSession(config: AgySessionConfig): Promise<AgySessionInstance>;
  terminateSession(instance: AgySessionInstance, signal?: string): Promise<void>;
  cancelConversation?(conversationId: string): Promise<void>;
}
