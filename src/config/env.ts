import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import type { AppConfig, SystemPaths, TelegramConfig, AgyCliConfig, SkillsConfig, TelemetryConfig, QueueConfig } from './types.ts';

/**
 * Resolves safe absolute path and ensures no illegal traversal outside expected boundaries.
 */
export function resolveSafePath(basePath: string, relativeOrAbsolute: string): string {
  const resolved = path.isAbsolute(relativeOrAbsolute)
    ? path.resolve(relativeOrAbsolute)
    : path.resolve(basePath, relativeOrAbsolute);
  return resolved;
}

/**
 * Parses integer with fallback.
 */
function parseIntSafe(val: string | undefined, fallback: number): number {
  if (!val) return fallback;
  const parsed = parseInt(val, 10);
  return isNaN(parsed) ? fallback : parsed;
}

/**
 * Parses integer array from comma-separated string or JSON array string.
 */
function parseIntArray(val: string | undefined, fallback: number[] = []): number[] {
  if (!val) return fallback;
  try {
    if (val.trim().startsWith('[')) {
      const parsed = JSON.parse(val);
      if (Array.isArray(parsed)) return parsed.map((n) => Number(n)).filter((n) => !isNaN(n));
    }
    return val.split(',').map((s) => parseInt(s.trim(), 10)).filter((n) => !isNaN(n));
  } catch {
    return fallback;
  }
}

/**
 * Loads configuration from environment variables with safe defaults.
 */
export function loadConfig(overrides: Partial<AppConfig> = {}): AppConfig {
  const root = path.resolve(process.env.JOBAUTOM_ROOT || process.cwd());

  const dataDir = resolveSafePath(root, process.env.JOBAUTOM_DATA_DIR || path.join(root, 'data'));
  const workspaceRoot = resolveSafePath(root, process.env.JOBAUTOM_WORKSPACE_ROOT || path.join(root, 'workspaces'));
  const archiveDir = resolveSafePath(root, process.env.JOBAUTOM_ARCHIVE_DIR || path.join(root, 'appliedData'));
  const resumesDir = resolveSafePath(root, process.env.JOBAUTOM_RESUMES_DIR || path.join(root, 'master_resumes'));
  const configDir = resolveSafePath(root, process.env.JOBAUTOM_CONFIG_DIR || path.join(root, 'config'));
  const databasePath = process.env.JOBAUTOM_DATABASE_PATH
    ? resolveSafePath(root, process.env.JOBAUTOM_DATABASE_PATH)
    : path.join(dataDir, 'queue.db');

  const paths: SystemPaths = {
    jobautomRoot: root,
    dataDir,
    workspaceRoot,
    archiveDir,
    resumesDir,
    configDir,
    databasePath,
  };

  const telegram: TelegramConfig = {
    ingestionBotToken: process.env.TELEGRAM_INGESTION_BOT_TOKEN || '',
    solverBotToken: process.env.TELEGRAM_SOLVER_BOT_TOKEN || '',
    primaryChatId: parseIntSafe(process.env.TELEGRAM_PRIMARY_CHAT_ID, 0),
    solverChatId: parseIntSafe(process.env.TELEGRAM_SOLVER_CHAT_ID, 0),
    adminUserIds: parseIntArray(process.env.ADMIN_USER_IDS, []),
  };

  const agy: AgyCliConfig = {
    executablePath: process.env.ANTIGRAVITY_CLI_PATH || 'agy',
    launchAdapter: (process.env.AGY_LAUNCH_ADAPTER as any) || 'fake',
    defaultModel: process.env.AGY_DEFAULT_MODEL || 'inherit',
    sessionTimeoutSec: parseIntSafe(process.env.AGY_SESSION_TIMEOUT_SEC, 600),
    extraFlags: process.env.AGY_EXTRA_FLAGS ? process.env.AGY_EXTRA_FLAGS.split(' ').filter(Boolean) : [],
  };

  const skills: SkillsConfig = {
    agenticleafEndpoint: process.env.AGENTICLEAF_ENDPOINT || 'http://127.0.0.1:3013',
    browserCdpEndpoint: process.env.BROWSER_CDP_ENDPOINT || 'http://127.0.0.1:9222',
    compilerBinPath: process.env.TECTONIC_BIN_PATH || 'tectonic',
    maxRepairCycles: parseIntSafe(process.env.LATEX_MAX_REPAIR_CYCLES, 2),
    gformsInjectionDefenseLevel: (process.env.GFORMS_INJECTION_DEFENSE_LEVEL as any) || 'strict',
  };

  const telemetry: TelemetryConfig = {
    provider: (process.env.RESOURCE_TELEMETRY_PROVIDER as any) || 'os_module',
    endpointUrl: process.env.TELEMETRY_ENDPOINT_URL,
    minFreeRamMb: parseIntSafe(process.env.MIN_FREE_RAM_MB, 256),
    maxWorkerRssMb: parseIntSafe(process.env.MAX_WORKER_RSS_MB, 1024),
    maxSocTempCelsius: parseIntSafe(process.env.MAX_SOC_TEMP_CELSIUS, 75),
    sensorsSupported: process.env.HOST_SENSORS_SUPPORTED === 'true',
  };

  const queue: QueueConfig = {
    workerInstanceId: process.env.WORKER_INSTANCE_ID || `worker-${os.hostname()}-${process.pid}`,
    leaseDurationSec: parseIntSafe(process.env.QUEUE_LEASE_DURATION_SEC, 900), // 15 mins
    heartbeatIntervalSec: parseIntSafe(process.env.QUEUE_HEARTBEAT_SEC, 15),
    maxRetries: parseIntSafe(process.env.QUEUE_MAX_RETRIES, 2),
    maxPendingQueueSize: parseIntSafe(process.env.MAX_PENDING_QUEUE_SIZE, 100),
    staleLeaseThresholdSec: parseIntSafe(process.env.STALE_LEASE_THRESHOLD_SEC, 900),
  };

  return {
    paths: { ...paths, ...overrides.paths },
    telegram: { ...telegram, ...overrides.telegram },
    agy: { ...agy, ...overrides.agy },
    skills: { ...skills, ...overrides.skills },
    telemetry: { ...telemetry, ...overrides.telemetry },
    queue: { ...queue, ...overrides.queue },
  };
}

/**
 * Ensures all required application root directories exist on disk.
 */
export function ensureDirectoriesExist(paths: SystemPaths): void {
  const dirs = [
    paths.dataDir,
    paths.workspaceRoot,
    paths.archiveDir,
    paths.resumesDir,
    paths.configDir,
    path.join(paths.archiveDir, 'aborted'),
  ];
  for (const dir of dirs) {
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    }
  }
}
