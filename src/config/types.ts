/**
 * JobAutom System Configuration Types
 */

export type DeepPartial<T> = {
  [P in keyof T]?: T[P] extends Array<infer U>
    ? Array<U>
    : T[P] extends object
      ? DeepPartial<T[P]>
      : T[P];
};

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
  apiBaseUrl?: string;
  ingestionBotToken: string;
  solverBotToken: string;
  primaryChatId: number;
  solverChatId: number;
  adminUserIds: number[];
  masterAdminUserIds: number[];
  pollingTimeoutSec?: number;
  perUserRateLimitMax?: number;
  perUserRateLimitWindowSec?: number;
}

export type AgyLaunchAdapter = 'subprocess' | 'fake' | 'ipc' | 'desktop_server';

export interface AgyCliConfig {
  executablePath: string;
  launchAdapter: AgyLaunchAdapter;
  defaultModel: string;
  sessionTimeoutSec: number;
  submitTimeoutSec: number;
  strictSubmissionBoundary: boolean;
  extraFlags: string[];
  remoteSyncCmd?: string;
  daemonDir?: string;
  serverAddress?: string;
  csrfToken?: string;
  cascadeSource?: string;
  projectId?: string;
  projectName?: string;
  pollIntervalMs?: number;
}

export interface SkillsConfig {
  agenticleafEndpoint: string;
  browserCdpEndpoint: string;
  compilerBinPath: string;
  maxRepairCycles: number;
  gformsInjectionDefenseLevel: 'strict' | 'standard';
  emailEnabled?: boolean;
  gmailAccount?: string;
}

export interface TelemetryConfig {
  provider: 'os_module' | 'procfs' | 'http_daemon' | 'disabled';
  endpointUrl?: string | null;
  minFreeRamMb: number;
  maxWorkerRssMb: number;
  rssWatchdogGraceSec?: number;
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
  estimatedWaitMinutesPerJob: number;
}

export interface StatusUiConfig {
  enabled: boolean;
  port: number;
  host: string;
}

export interface AppConfig {
  paths: SystemPaths;
  telegram: TelegramConfig;
  agy: AgyCliConfig;
  skills: SkillsConfig;
  telemetry: TelemetryConfig;
  queue: QueueConfig;
  statusUi: StatusUiConfig;
}
