import os from 'node:os';
import type { TelemetryConfig } from '../../config/types.ts';

export interface SystemTelemetryMetrics {
  freeRamMb: number;
  totalRamMb: number;
  cpuLoadAvg1m: number;
  workerRssMb: number;
  temperatureCelsius: number | 'unsupported';
  sensorsSupported: boolean;
  healthy: boolean;
  warnings: string[];
}

export class ResourceTelemetryProvider {
  private config: TelemetryConfig;

  constructor(config: TelemetryConfig) {
    this.config = config;
  }

  async getMetrics(): Promise<SystemTelemetryMetrics> {
    const freeRamMb = Math.round(os.freemem() / (1024 * 1024));
    const totalRamMb = Math.round(os.totalmem() / (1024 * 1024));
    const loadAvg = os.loadavg();
    const cpuLoadAvg1m = loadAvg.length > 0 ? loadAvg[0] : 0;
    const memoryUsage = process.memoryUsage();
    const workerRssMb = Math.round(memoryUsage.rss / (1024 * 1024));

    // Thermal telemetry: only queried if sensors are explicitly supported on deployment target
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

    return {
      freeRamMb,
      totalRamMb,
      cpuLoadAvg1m,
      workerRssMb,
      temperatureCelsius,
      sensorsSupported: this.config.sensorsSupported,
      healthy: warnings.length === 0,
      warnings,
    };
  }
}
