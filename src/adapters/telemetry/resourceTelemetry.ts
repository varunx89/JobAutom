import os from 'node:os';
import fs from 'node:fs';
import type { TelemetryConfig } from '../../config/types.ts';

export interface SystemTelemetryMetrics {
  freeRamMb: number;
  totalRamMb: number;
  freeSwapMb?: number;
  totalSwapMb?: number;
  cpuLoadAvg1m: number;
  workerRssMb: number;
  temperatureCelsius: number | 'unsupported';
  sensorsSupported: boolean;
  /** Free disk space at the workspace/archive path, in MB. -1 if unsupported. */
  diskFreeMb: number;
  /** Total disk space at the workspace/archive path, in MB. -1 if unsupported. */
  diskTotalMb: number;
  healthy: boolean;
  warnings: string[];
}

export interface LinuxMemAndSwapMb {
  memAvailableMb: number | null;
  swapFreeMb: number | null;
  swapTotalMb: number | null;
}

/**
 * Parses `MemAvailable` (in MiB) from Linux `/proc/meminfo` text.
 * Returns null if `MemAvailable` is absent or invalid.
 */
export function parseLinuxMemAvailableMb(meminfoContent: string): number | null {
  const match = meminfoContent.match(/^MemAvailable:\s+(\d+)\s+kB\b/m);
  if (!match) return null;
  const kb = Number.parseInt(match[1], 10);
  if (!Number.isSafeInteger(kb) || kb < 0) return null;
  return Math.round(kb / 1024);
}

/**
 * Parses `MemAvailable`, `SwapFree`, and `SwapTotal` (in MiB) from Linux `/proc/meminfo` text.
 */
export function parseLinuxMemAndSwapMb(meminfoContent: string): LinuxMemAndSwapMb {
  const parseField = (field: string): number | null => {
    const match = meminfoContent.match(new RegExp(`^${field}:\\s+(\\d+)\\s+kB\\b`, 'm'));
    if (!match) return null;
    const kb = Number.parseInt(match[1], 10);
    if (!Number.isSafeInteger(kb) || kb < 0) return null;
    return Math.round(kb / 1024);
  };
  return {
    memAvailableMb: parseField('MemAvailable'),
    swapFreeMb: parseField('SwapFree'),
    swapTotalMb: parseField('SwapTotal'),
  };
}

function getLinuxMemoryMetrics(totalRamMb: number): {
  freeRamMb: number;
  freeSwapMb?: number;
  totalSwapMb?: number;
} {
  if (process.platform === 'linux') {
    try {
      const meminfo = fs.readFileSync('/proc/meminfo', 'utf8');
      const parsed = parseLinuxMemAndSwapMb(meminfo);
      if (parsed.memAvailableMb !== null) {
        return {
          freeRamMb: Math.min(parsed.memAvailableMb, totalRamMb),
          freeSwapMb: parsed.swapFreeMb ?? undefined,
          totalSwapMb: parsed.swapTotalMb ?? undefined,
        };
      }
    } catch {
      // Fall back to os.freemem() when /proc/meminfo is unavailable
    }
  }
  return { freeRamMb: Math.round(os.freemem() / (1024 * 1024)) };
}

export class ResourceTelemetryProvider {
  private config: TelemetryConfig;
  /** Path to watch for disk space (workspace root or archive dir). */
  private diskWatchPath: string;

  constructor(config: TelemetryConfig, diskWatchPath?: string) {
    this.config = config;
    this.diskWatchPath = diskWatchPath ?? os.tmpdir();
  }

  async getMetrics(): Promise<SystemTelemetryMetrics> {
    const totalRamMb = Math.round(os.totalmem() / (1024 * 1024));
    // Use Linux MemAvailable (free + reclaimable page cache) and read SwapFree/SwapTotal when present
    const memMetrics = getLinuxMemoryMetrics(totalRamMb);
    const freeRamMb = memMetrics.freeRamMb;
    const loadAvg = os.loadavg();
    const cpuLoadAvg1m = loadAvg.length > 0 ? loadAvg[0] : 0;
    const memoryUsage = process.memoryUsage();
    const workerRssMb = Math.round(memoryUsage.rss / (1024 * 1024));

    // ── Disk space watchdog (TC-19/TC-20) ─────────────────────────────────
    let diskFreeMb = -1;
    let diskTotalMb = -1;
    try {
      // statfsSync is available in Node.js >= 22
      if (typeof (fs as any).statfsSync === 'function') {
        const stat = (fs as any).statfsSync(this.diskWatchPath) as {
          bsize: number;
          bfree: number;
          blocks: number;
        };
        diskFreeMb = Math.round((stat.bfree * stat.bsize) / (1024 * 1024));
        diskTotalMb = Math.round((stat.blocks * stat.bsize) / (1024 * 1024));
      }
    } catch {
      // statfs not available or path does not exist — non-fatal
      diskFreeMb = -1;
      diskTotalMb = -1;
    }

    // ── Thermal telemetry (optional, deployment-specific) ─────────────────
    let temperatureCelsius: number | 'unsupported' = 'unsupported';
    if (this.config.sensorsSupported && this.config.endpointUrl) {
      try {
        const res = await fetch(`${this.config.endpointUrl}/api/status`, { signal: AbortSignal.timeout(1000) });
        if (res.ok) {
          const data = (await res.json()) as any;
          if (typeof data.temperature === 'number') {
            temperatureCelsius = data.temperature;
          }
        }
      } catch {
        temperatureCelsius = 'unsupported';
      }
    }

    // ── Threshold checks ─────────────────────────────────────────────────
    const warnings: string[] = [];
    if (freeRamMb < this.config.minFreeRamMb) {
      warnings.push(`Low available memory: ${freeRamMb}MB < ${this.config.minFreeRamMb}MB`);
    }
    if (workerRssMb > this.config.maxWorkerRssMb) {
      warnings.push(`High worker memory RSS: ${workerRssMb}MB > ${this.config.maxWorkerRssMb}MB`);
    }
    if (typeof temperatureCelsius === 'number' && temperatureCelsius > this.config.maxSocTempCelsius) {
      warnings.push(`High temperature: ${temperatureCelsius}°C > ${this.config.maxSocTempCelsius}°C`);
    }
    // Disk free threshold: warn if < 500 MB (configurable; fall back to 500 MB)
    const minDiskFreeMb = (this.config as any).minDiskFreeMb ?? 500;
    if (diskFreeMb >= 0 && diskFreeMb < minDiskFreeMb) {
      warnings.push(`Low disk space: ${diskFreeMb}MB free < ${minDiskFreeMb}MB threshold`);
    }

    return {
      freeRamMb,
      totalRamMb,
      freeSwapMb: memMetrics.freeSwapMb,
      totalSwapMb: memMetrics.totalSwapMb,
      cpuLoadAvg1m,
      workerRssMb,
      temperatureCelsius,
      sensorsSupported: this.config.sensorsSupported,
      diskFreeMb,
      diskTotalMb,
      healthy: warnings.length === 0,
      warnings,
    };
  }
}
