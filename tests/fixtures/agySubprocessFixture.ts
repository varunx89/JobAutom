import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { VALID_MINIMAL_PNG_BUFFER } from './attachmentGenerator.ts';

export { VALID_MINIMAL_PNG_BUFFER };

export type AgyFixtureScenario =
  | 'HAPPY_CHECKPOINT_AND_SUBMIT'
  | 'CHECKPOINT_MISSING_EVIDENCE'
  | 'SPOOFED_EVENT_MARKER'
  | 'ROGUE_AUTONOMOUS_SUBMIT'
  | 'AWAITING_INPUT_THEN_RESOLVE'
  | 'SINGLE_TURN_EXIT_AWAITING_INPUT_THEN_RESOLVE'
  | 'HANG_IGNORING_SIGTERM'
  | 'NON_ZERO_SILENT_EXIT'
  | 'CRASH_DURING_SUBMIT'
  | 'SECRET_AND_EXFIL_LEAK'
  | 'RSS_BLOAT'
  | 'DELAYED_STALE_WRITE';

export interface AgyScenarioFileConfig {
  scenario: AgyFixtureScenario;
  sessionNonce?: string;
  delayMs?: number;
  rssBytes?: number;
  holdMs?: number;
  tamperedSummary?: boolean;
}

export interface AgyChildObservation {
  pid: number;
  envKeys: string[];
  leakedSecrets: string[];
  inputDirExists: boolean;
  inputWriteBlocked: boolean;
  recordedAt: string;
}

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
export const AGY_FIXTURE_BIN_PATH: string = path.join(THIS_DIR, 'agy_fixture_bin.mjs');

export function getAgyFixtureBinPath(): string {
  return AGY_FIXTURE_BIN_PATH;
}

export function writeAgyScenarioConfig(workspaceDir: string, cfg: AgyScenarioFileConfig): string {
  fs.mkdirSync(workspaceDir, { recursive: true });
  const targetPath = path.join(workspaceDir, '.agy_test_scenario.json');
  fs.writeFileSync(targetPath, JSON.stringify(cfg, null, 2), 'utf8');
  return targetPath;
}

export function readAgyChildObservation(workspaceDir: string): AgyChildObservation | null {
  const obsPath = path.join(workspaceDir, 'logs', 'fixture_child_observation.json');
  if (!fs.existsSync(obsPath)) return null;
  return JSON.parse(fs.readFileSync(obsPath, 'utf8')) as AgyChildObservation;
}
