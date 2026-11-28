/**
 * JobAutom System Configuration Types
 */

export interface SystemPaths {
  jobautomRoot: string;
  dataDir: string;
  workspaceRoot: string;
  archiveDir: string;
  resumesDir: string;
  configDir: string;
  databasePath: string;
}

export interface TelegramConfig {
  ingestionBotToken: string;
  solverBotToken: string;
  primaryChatId: number;
  solverChatId: number;
  adminUserIds: number[];
}

export interface AgyCliConfig {
  executablePath: string;
  launchAdapter: 'subprocess' | 'fake' | 'ipc';
  defaultModel: string;
  sessionTimeoutSec: number;
  extraFlags: string[];
}

export interface SkillsConfig {
  agenticleafEndpoint: string;
  browserCdpEndpoint: string;
  compilerBinPath: string;
  maxRepairCycles: number;
  gformsInjectionDefenseLevel: 'strict' | 'standard';
}

export interface TelemetryConfig {
  provider: 'os_module' | 'procfs' | 'disabled';
  endpointUrl?: string;
  minFreeRamMb: number;
  maxWorkerRssMb: number;
  maxSocTempCelsius: number;
  sensorsSupported: boolean;
}

export interface QueueConfig {
  workerInstanceId: string;
  leaseDurationSec: number;
  heartbeatIntervalSec: number;
  maxRetries: number;
  maxPendingQueueSize: number;
  staleLeaseThresholdSec: number;
}

export interface AppConfig {
  paths: SystemPaths;
  telegram: TelegramConfig;
  agy: AgyCliConfig;
  skills: SkillsConfig;
  telemetry: TelemetryConfig;
  queue: QueueConfig;
}
