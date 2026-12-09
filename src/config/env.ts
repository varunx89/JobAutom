import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import type {
  AppConfig,
  DeepPartial,
  SystemPaths,
  TelegramConfig,
  AgyCliConfig,
  SkillsConfig,
  StatusUiConfig,
  TelemetryConfig,
  QueueConfig,
} from './types.ts';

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
  if (val === undefined || val.trim() === '') return fallback;
  const trimmed = val.trim();
  if (!/^-?\d+$/.test(trimmed)) return fallback;
  const parsed = Number.parseInt(trimmed, 10);
  return Number.isSafeInteger(parsed) ? parsed : fallback;
}

/**
 * Parses float with fallback.
 */
function parseFloatSafe(val: string | undefined, fallback: number): number {
  if (val === undefined || val.trim() === '') return fallback;
  const parsed = Number(val.trim());
  return Number.isFinite(parsed) ? parsed : fallback;
}

/**
 * Parses non-zero integer ID array from comma-separated string or JSON array string.
 * Fails closed (returns []) if input is empty, malformed, or contains invalid/zero entries.
 */
export function parseIntArray(val: string | undefined, fallback: number[] = []): number[] {
  if (val === undefined) return fallback;
  const trimmed = val.trim();
  if (!trimmed) return [];

  try {
    if (trimmed.startsWith('[')) {
      const parsed = JSON.parse(trimmed);
      if (!Array.isArray(parsed)) return [];
      const ids: number[] = [];
      for (const item of parsed) {
        if (typeof item === 'number') {
          if (!Number.isSafeInteger(item) || item === 0) return [];
          ids.push(item);
        } else if (typeof item === 'string' && /^-?\d+$/.test(item.trim())) {
          const n = Number.parseInt(item.trim(), 10);
          if (!Number.isSafeInteger(n) || n === 0) return [];
          ids.push(n);
        } else {
          return [];
        }
      }
      return ids;
    }

    const parts = trimmed.split(',').map((s) => s.trim());
    if (parts.some((p) => p.length === 0 || !/^-?\d+$/.test(p))) {
      return [];
    }
    const ids = parts.map((p) => Number.parseInt(p, 10));
    if (ids.some((n) => !Number.isSafeInteger(n) || n === 0)) {
      return [];
    }
    return ids;
  } catch {
    return [];
  }
}

function sanitizeIdArrayFromFile(raw: unknown): number[] | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw)) return [];
  const ids: number[] = [];
  for (const item of raw) {
    if (typeof item !== 'number' || !Number.isSafeInteger(item) || item === 0) {
      return [];
    }
    ids.push(item);
  }
  return ids;
}

function readJsonConfigFile(configDir: string): DeepPartial<AppConfig> {
  const filePath = path.join(configDir, 'jobautom.config.json');
  if (!fs.existsSync(filePath)) {
    return {};
  }
  const raw = fs.readFileSync(filePath, 'utf8');
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new Error(
      `Invalid JSON in configuration file ${filePath}: ${err instanceof Error ? err.message : String(err)}`
    );
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`Configuration file ${filePath} must contain a JSON object`);
  }
  return parsed as DeepPartial<AppConfig>;
}

/**
 * Loads configuration with precedence:
 *   explicit overrides > environment variables > ${JOBAUTOM_CONFIG_DIR}/jobautom.config.json > neutral defaults
 */
export function loadConfig(overrides: DeepPartial<AppConfig> = {}): AppConfig {
  const root = path.resolve(
    overrides.paths?.jobautomRoot || process.env.JOBAUTOM_ROOT || process.cwd()
  );
  const configDir = resolveSafePath(
    root,
    overrides.paths?.configDir || process.env.JOBAUTOM_CONFIG_DIR || path.join(root, 'config')
  );

  const fileCfg = readJsonConfigFile(configDir);

  const dataDir = resolveSafePath(
    root,
    overrides.paths?.dataDir ||
      process.env.JOBAUTOM_DATA_DIR ||
      fileCfg.paths?.dataDir ||
      path.join(root, 'data')
  );
  const workspaceRoot = resolveSafePath(
    root,
    overrides.paths?.workspaceRoot ||
      process.env.JOBAUTOM_WORKSPACE_ROOT ||
      fileCfg.paths?.workspaceRoot ||
      path.join(root, 'workspaces')
  );
  const archiveDir = resolveSafePath(
    root,
    overrides.paths?.archiveDir ||
      process.env.JOBAUTOM_ARCHIVE_DIR ||
      fileCfg.paths?.archiveDir ||
      path.join(root, 'appliedData')
  );
  const resumesDir = resolveSafePath(
    root,
    overrides.paths?.resumesDir ||
      process.env.JOBAUTOM_RESUMES_DIR ||
      fileCfg.paths?.resumesDir ||
      path.join(root, 'master_resumes')
  );
  const dbPathInput =
    overrides.paths?.databasePath ||
    process.env.JOBAUTOM_DATABASE_PATH ||
    process.env.JOBAUTOM_DB_PATH ||
    fileCfg.paths?.databasePath;
  const databasePath = dbPathInput
    ? resolveSafePath(root, dbPathInput)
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

  const fileAdminIds = sanitizeIdArrayFromFile(fileCfg.telegram?.adminUserIds);
  const fileMasterAdminIds = sanitizeIdArrayFromFile(fileCfg.telegram?.masterAdminUserIds);

  const telegram: TelegramConfig = {
    apiBaseUrl:
      process.env.TELEGRAM_API_BASE_URL !== undefined
        ? process.env.TELEGRAM_API_BASE_URL || undefined
        : fileCfg.telegram?.apiBaseUrl || undefined,
    ingestionBotToken:
      process.env.TELEGRAM_INGESTION_BOT_TOKEN ?? fileCfg.telegram?.ingestionBotToken ?? '',
    solverBotToken:
      process.env.TELEGRAM_SOLVER_BOT_TOKEN ?? fileCfg.telegram?.solverBotToken ?? '',
    primaryChatId:
      process.env.TELEGRAM_PRIMARY_CHAT_ID !== undefined
        ? parseIntSafe(process.env.TELEGRAM_PRIMARY_CHAT_ID, 0)
        : (fileCfg.telegram?.primaryChatId ?? 0),
    solverChatId:
      process.env.TELEGRAM_SOLVER_CHAT_ID !== undefined
        ? parseIntSafe(process.env.TELEGRAM_SOLVER_CHAT_ID, 0)
        : (fileCfg.telegram?.solverChatId ?? 0),
    adminUserIds:
      process.env.ADMIN_USER_IDS !== undefined
        ? parseIntArray(process.env.ADMIN_USER_IDS, [])
        : (fileAdminIds ?? []),
    masterAdminUserIds:
      process.env.MASTER_ADMIN_USER_IDS !== undefined
        ? parseIntArray(process.env.MASTER_ADMIN_USER_IDS, [])
        : (fileMasterAdminIds ?? []),
    pollingTimeoutSec:
      process.env.TELEGRAM_POLLING_TIMEOUT_SEC !== undefined
        ? parseIntSafe(process.env.TELEGRAM_POLLING_TIMEOUT_SEC, 20)
        : (fileCfg.telegram?.pollingTimeoutSec ?? 20),
    perUserRateLimitMax:
      process.env.TELEGRAM_RATE_LIMIT_MAX !== undefined
        ? parseIntSafe(process.env.TELEGRAM_RATE_LIMIT_MAX, 10)
        : (fileCfg.telegram?.perUserRateLimitMax ?? 10),
    perUserRateLimitWindowSec:
      process.env.TELEGRAM_RATE_LIMIT_WINDOW_SEC !== undefined
        ? parseIntSafe(process.env.TELEGRAM_RATE_LIMIT_WINDOW_SEC, 60)
        : (fileCfg.telegram?.perUserRateLimitWindowSec ?? 60),
  };

  const agy: AgyCliConfig = {
    executablePath:
      process.env.ANTIGRAVITY_CLI_PATH || fileCfg.agy?.executablePath || 'agy',
    launchAdapter:
      ((process.env.AGY_LAUNCH_ADAPTER as AgyCliConfig['launchAdapter'] | undefined) ||
        fileCfg.agy?.launchAdapter ||
        'subprocess'),
    defaultModel:
      process.env.AGY_DEFAULT_MODEL || fileCfg.agy?.defaultModel || 'inherit',
    sessionTimeoutSec:
      process.env.AGY_SESSION_TIMEOUT_SEC !== undefined
        ? parseIntSafe(process.env.AGY_SESSION_TIMEOUT_SEC, 600)
        : (fileCfg.agy?.sessionTimeoutSec ?? 600),
    submitTimeoutSec:
      process.env.AGY_SUBMIT_TIMEOUT_SEC !== undefined
        ? parseIntSafe(process.env.AGY_SUBMIT_TIMEOUT_SEC, 240)
        : (fileCfg.agy?.submitTimeoutSec ?? 240),
    strictSubmissionBoundary:
      process.env.AGY_STRICT_SUBMISSION_BOUNDARY !== undefined
        ? process.env.AGY_STRICT_SUBMISSION_BOUNDARY.toLowerCase() !== 'false'
        : (fileCfg.agy?.strictSubmissionBoundary ?? true),
    extraFlags: process.env.AGY_EXTRA_FLAGS
      ? process.env.AGY_EXTRA_FLAGS.split(' ').filter(Boolean)
      : (fileCfg.agy?.extraFlags ?? []),
    remoteSyncCmd:
      process.env.AGY_REMOTE_SYNC_CMD !== undefined
        ? process.env.AGY_REMOTE_SYNC_CMD.trim() || undefined
        : (fileCfg.agy?.remoteSyncCmd?.trim() || undefined),
    daemonDir:
      process.env.ANTIGRAVITY_DAEMON_DIR !== undefined
        ? process.env.ANTIGRAVITY_DAEMON_DIR.trim() || undefined
        : (fileCfg.agy?.daemonDir?.trim() || undefined),
    serverAddress:
      process.env.ANTIGRAVITY_SERVER_ADDRESS !== undefined
        ? process.env.ANTIGRAVITY_SERVER_ADDRESS.trim() || undefined
        : (fileCfg.agy?.serverAddress?.trim() || undefined),
    csrfToken:
      process.env.ANTIGRAVITY_SERVER_CSRF_TOKEN !== undefined
        ? process.env.ANTIGRAVITY_SERVER_CSRF_TOKEN.trim() || undefined
        : (fileCfg.agy?.csrfToken?.trim() || undefined),
    cascadeSource:
      process.env.ANTIGRAVITY_CASCADE_SOURCE !== undefined
        ? process.env.ANTIGRAVITY_CASCADE_SOURCE.trim() || undefined
        : (fileCfg.agy?.cascadeSource?.trim() || undefined),
    projectId:
      process.env.ANTIGRAVITY_SERVER_PROJECT_ID !== undefined
        ? process.env.ANTIGRAVITY_SERVER_PROJECT_ID.trim() || undefined
        : (fileCfg.agy?.projectId?.trim() || undefined),
    projectName:
      process.env.ANTIGRAVITY_SERVER_PROJECT_NAME !== undefined
        ? process.env.ANTIGRAVITY_SERVER_PROJECT_NAME.trim() || undefined
        : (fileCfg.agy?.projectName?.trim() || undefined),
    pollIntervalMs:
      process.env.ANTIGRAVITY_POLL_INTERVAL_MS !== undefined
        ? parseIntSafe(process.env.ANTIGRAVITY_POLL_INTERVAL_MS, 750)
        : fileCfg.agy?.pollIntervalMs,
  };

  const skills: SkillsConfig = {
    agenticleafEndpoint:
      process.env.AGENTICLEAF_ENDPOINT ?? fileCfg.skills?.agenticleafEndpoint ?? '',
    browserCdpEndpoint:
      process.env.BROWSER_CDP_ENDPOINT ?? fileCfg.skills?.browserCdpEndpoint ?? '',
    compilerBinPath:
      process.env.TECTONIC_BIN_PATH || fileCfg.skills?.compilerBinPath || 'tectonic',
    maxRepairCycles:
      process.env.LATEX_MAX_REPAIR_CYCLES !== undefined
        ? parseIntSafe(process.env.LATEX_MAX_REPAIR_CYCLES, 2)
        : (fileCfg.skills?.maxRepairCycles ?? 2),
    gformsInjectionDefenseLevel:
      ((process.env.GFORMS_INJECTION_DEFENSE_LEVEL as SkillsConfig['gformsInjectionDefenseLevel'] | undefined) ||
        fileCfg.skills?.gformsInjectionDefenseLevel ||
        'strict'),
    emailEnabled:
      process.env.EMAIL_ADAPTER_ENABLED !== undefined
        ? process.env.EMAIL_ADAPTER_ENABLED.toLowerCase() === 'true'
        : process.env.GMAIL_APPLY_ENABLED !== undefined
          ? process.env.GMAIL_APPLY_ENABLED.toLowerCase() === 'true'
          : (fileCfg.skills?.emailEnabled ?? false),
    gmailAccount:
      process.env.GMAIL_ACCOUNT !== undefined
        ? process.env.GMAIL_ACCOUNT.trim() || undefined
        : (fileCfg.skills?.gmailAccount?.trim() || undefined),
  };

  const telemetry: TelemetryConfig = {
    provider:
      ((process.env.RESOURCE_TELEMETRY_PROVIDER as TelemetryConfig['provider'] | undefined) ||
        fileCfg.telemetry?.provider ||
        'os_module'),
    endpointUrl:
      process.env.TELEMETRY_ENDPOINT_URL !== undefined
        ? process.env.TELEMETRY_ENDPOINT_URL || undefined
        : (fileCfg.telemetry?.endpointUrl ?? undefined),
    minFreeRamMb:
      process.env.MIN_FREE_RAM_MB !== undefined
        ? parseIntSafe(process.env.MIN_FREE_RAM_MB, 256)
        : (fileCfg.telemetry?.minFreeRamMb ?? 256),
    maxWorkerRssMb:
      process.env.MAX_WORKER_RSS_MB !== undefined
        ? parseIntSafe(process.env.MAX_WORKER_RSS_MB, 1024)
        : (fileCfg.telemetry?.maxWorkerRssMb ?? 1024),
    rssWatchdogGraceSec:
      process.env.RSS_WATCHDOG_GRACE_SEC !== undefined
        ? parseIntSafe(process.env.RSS_WATCHDOG_GRACE_SEC, 10)
        : ((fileCfg.telemetry as any)?.rssWatchdogGraceSec ?? 10),
    maxSocTempCelsius:
      process.env.MAX_SOC_TEMP_CELSIUS !== undefined
        ? parseIntSafe(process.env.MAX_SOC_TEMP_CELSIUS, 75)
        : (fileCfg.telemetry?.maxSocTempCelsius ?? 75),
    sensorsSupported:
      process.env.HOST_SENSORS_SUPPORTED !== undefined
        ? process.env.HOST_SENSORS_SUPPORTED === 'true'
        : (fileCfg.telemetry?.sensorsSupported ?? false),
  };

  const defaultWorkerId = `worker-${os.hostname()}-${process.pid}`;
  const queue: QueueConfig = {
    workerInstanceId:
      process.env.WORKER_INSTANCE_ID ||
      (fileCfg.queue?.workerInstanceId && fileCfg.queue.workerInstanceId.trim().length > 0
        ? fileCfg.queue.workerInstanceId.trim()
        : defaultWorkerId),
    leaseDurationSec:
      process.env.QUEUE_LEASE_DURATION_SEC !== undefined
        ? parseIntSafe(process.env.QUEUE_LEASE_DURATION_SEC, 900)
        : (fileCfg.queue?.leaseDurationSec ?? 900),
    heartbeatIntervalSec:
      process.env.QUEUE_HEARTBEAT_SEC !== undefined
        ? parseIntSafe(process.env.QUEUE_HEARTBEAT_SEC, 15)
        : (fileCfg.queue?.heartbeatIntervalSec ?? 15),
    maxRetries:
      process.env.QUEUE_MAX_RETRIES !== undefined
        ? parseIntSafe(process.env.QUEUE_MAX_RETRIES, 2)
        : (fileCfg.queue?.maxRetries ?? 2),
    maxPendingQueueSize:
      process.env.MAX_PENDING_QUEUE_SIZE !== undefined
        ? parseIntSafe(process.env.MAX_PENDING_QUEUE_SIZE, 50)
        : (fileCfg.queue?.maxPendingQueueSize ?? 50),
    staleLeaseThresholdSec:
      process.env.STALE_LEASE_THRESHOLD_SEC !== undefined
        ? parseIntSafe(process.env.STALE_LEASE_THRESHOLD_SEC, 900)
        : (fileCfg.queue?.staleLeaseThresholdSec ?? 900),
    estimatedWaitMinutesPerJob:
      process.env.ESTIMATED_WAIT_MINUTES_PER_JOB !== undefined
        ? parseFloatSafe(process.env.ESTIMATED_WAIT_MINUTES_PER_JOB, 8.5)
        : (fileCfg.queue?.estimatedWaitMinutesPerJob ?? 8.5),
  };

  const statusUi: StatusUiConfig = {
    enabled:
      process.env.STATUS_UI_ENABLED !== undefined
        ? process.env.STATUS_UI_ENABLED.toLowerCase() !== 'false'
        : (fileCfg.statusUi?.enabled ?? true),
    port:
      process.env.STATUS_UI_PORT !== undefined
        ? parseIntSafe(process.env.STATUS_UI_PORT, 3020)
        : (fileCfg.statusUi?.port ?? 3020),
    host:
      process.env.STATUS_UI_HOST?.trim() ||
      fileCfg.statusUi?.host?.trim() ||
      'local_and_tailscale',
  };

  return {
    paths,
    telegram: {
      ...telegram,
      ...overrides.telegram,
      adminUserIds: overrides.telegram?.adminUserIds ?? telegram.adminUserIds,
      masterAdminUserIds: overrides.telegram?.masterAdminUserIds ?? telegram.masterAdminUserIds,
    },
    agy: {
      ...agy,
      ...overrides.agy,
      extraFlags: overrides.agy?.extraFlags ?? agy.extraFlags,
    },
    skills: { ...skills, ...overrides.skills },
    telemetry: { ...telemetry, ...overrides.telemetry },
    queue: { ...queue, ...overrides.queue },
    statusUi: { ...statusUi, ...overrides.statusUi },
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
