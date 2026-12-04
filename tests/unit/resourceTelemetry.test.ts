import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import {
  parseLinuxMemAvailableMb,
  parseLinuxMemAndSwapMb,
  ResourceTelemetryProvider,
} from '../../src/adapters/telemetry/resourceTelemetry.ts';

test('parseLinuxMemAvailableMb: parses MemAvailable even when MemFree is near zero due to page cache', () => {
  const sampleMeminfo = [
    'MemTotal:         974848 kB',
    'MemFree:           12288 kB',
    'MemAvailable:     590848 kB',
    'Buffers:           45120 kB',
    'Cached:           561152 kB',
    'SwapTotal:       2097148 kB',
    'SwapFree:        1572864 kB',
  ].join('\n');

  const parsed = parseLinuxMemAvailableMb(sampleMeminfo);
  assert.equal(parsed, 577);

  const memAndSwap = parseLinuxMemAndSwapMb(sampleMeminfo);
  assert.equal(memAndSwap.memAvailableMb, 577);
  assert.equal(memAndSwap.swapTotalMb, 2048);
  assert.equal(memAndSwap.swapFreeMb, 1536);
});

test('parseLinuxMemAvailableMb: returns null when MemAvailable is missing or malformed', () => {
  assert.equal(parseLinuxMemAvailableMb('MemTotal: 974848 kB\nMemFree: 12288 kB\n'), null);
  assert.equal(parseLinuxMemAvailableMb('MemAvailable: abc kB\n'), null);
  assert.equal(parseLinuxMemAvailableMb(''), null);
});

test('ResourceTelemetryProvider: reports positive freeRamMb <= totalRamMb and checks thresholds', async () => {
  const provider = new ResourceTelemetryProvider(
    {
      provider: 'os_module',
      minFreeRamMb: 1,
      maxWorkerRssMb: 8192,
      maxSocTempCelsius: 75,
      sensorsSupported: false,
    },
    os.tmpdir()
  );

  const metrics = await provider.getMetrics();
  assert.ok(metrics.totalRamMb > 0);
  assert.ok(metrics.freeRamMb > 0 && metrics.freeRamMb <= metrics.totalRamMb);
  assert.ok(metrics.diskTotalMb > 0);
  assert.ok(metrics.diskFreeMb >= 0);
  assert.equal(metrics.temperatureCelsius, 'unsupported');
  assert.equal(metrics.healthy, true);
  assert.deepEqual(metrics.warnings, []);
});
