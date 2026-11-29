import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { validPdf } from './attachmentGenerator.ts';
import {
  createJobAutomConfig,
  createSyntheticCandidateProfile,
  type JobAutomConfigInput,
  type SyntheticCandidateProfile,
} from './jobAndProfileFixtures.ts';

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT: string = path.resolve(THIS_DIR, '..', '..');
const DEFAULT_SCRATCH_BASE: string = path.join(REPO_ROOT, '.tmp-e2e');

export type CleanupFn = () => Promise<void> | void;

export type OptionalModuleResult<T = Record<string, unknown>> =
  | { ok: true; mod: T }
  | { ok: false; error: Error };

export async function importOptionalModule<T = Record<string, unknown>>(
  relPathFromRepoRoot: string
): Promise<OptionalModuleResult<T>> {
  const absPath = path.resolve(REPO_ROOT, relPathFromRepoRoot);
  try {
    const mod = (await import(pathToFileURL(absPath).href)) as T;
    return { ok: true, mod };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err : new Error(String(err)) };
  }
}

export async function requireModuleExport<T = unknown>(
  relPathFromRepoRoot: string,
  exportName: string
): Promise<T> {
  const res = await importOptionalModule<Record<string, unknown>>(relPathFromRepoRoot);
  if (!res.ok) {
    assert.fail(`Required contract module missing or failed to load (${relPathFromRepoRoot}): ${res.error.message}`);
  }
  const value = res.mod[exportName];
  if (value === undefined) {
    assert.fail(`Required export "${exportName}" missing from ${relPathFromRepoRoot}`);
  }
  return value as T;
}

export interface IsolatedE2EEnvironment {
  rootDir: string;
  dataDir: string;
  workspaceRoot: string;
  archiveDir: string;
  resumesDir: string;
  configDir: string;
  databasePath: string;
  configFilePath: string;
  profileFilePath: string;
  registerCleanup(fn: CleanupFn): void;
  trackDatabase(db: DatabaseSync): DatabaseSync;
  openDatabase(): DatabaseSync;
  writeConfig(overrides?: Partial<JobAutomConfigInput>): Record<string, unknown>;
  writeCandidateProfile(overrides?: Partial<SyntheticCandidateProfile>): SyntheticCandidateProfile;
  cleanup(): Promise<void>;
}

export interface CreateIsolatedEnvOptions {
  prefix?: string;
  configOverrides?: Partial<JobAutomConfigInput>;
  profileOverrides?: Partial<SyntheticCandidateProfile>;
  writeBaselineResumes?: boolean;
}

export function createIsolatedE2EEnvironment(
  options: CreateIsolatedEnvOptions = {}
): IsolatedE2EEnvironment {
  fs.mkdirSync(DEFAULT_SCRATCH_BASE, { recursive: true });
  const rootDir = fs.mkdtempSync(path.join(DEFAULT_SCRATCH_BASE, options.prefix ?? 'jobautom-e2e-'));

  const dataDir = path.join(rootDir, 'data');
  const workspaceRoot = path.join(rootDir, 'workspaces');
  const archiveDir = path.join(rootDir, 'appliedData');
  const resumesDir = path.join(rootDir, 'master_resumes');
  const configDir = path.join(rootDir, 'config');
  const databasePath = path.join(dataDir, 'queue.db');
  const configFilePath = path.join(configDir, 'jobautom.config.json');
  const profileFilePath = path.join(configDir, 'candidate_profile.json');

  for (const dir of [dataDir, workspaceRoot, archiveDir, resumesDir, configDir]) {
    fs.mkdirSync(dir, { recursive: true });
  }

  if (options.writeBaselineResumes !== false) {
    for (const cat of ['swe', 'data_analyst', 'fullstack']) {
      const catDir = path.join(resumesDir, cat);
      fs.mkdirSync(catDir, { recursive: true });
      fs.writeFileSync(path.join(catDir, 'baseline.pdf'), validPdf(1, `Aarav Kulkarni ${cat} Baseline`));
    }
  }

  const cleanups: CleanupFn[] = [];
  const openDbs = new Set<DatabaseSync>();

  function writeConfig(overrides: Partial<JobAutomConfigInput> = {}): Record<string, unknown> {
    const cfg = createJobAutomConfig({
      rootDir,
      dataDir,
      workspaceRoot,
      archiveDir,
      resumesDir,
      configDir,
      databasePath,
      ...overrides,
    });
    fs.writeFileSync(configFilePath, JSON.stringify(cfg, null, 2), 'utf8');
    return cfg;
  }

  function writeCandidateProfile(
    overrides: Partial<SyntheticCandidateProfile> = {}
  ): SyntheticCandidateProfile {
    const profile = createSyntheticCandidateProfile(overrides);
    fs.writeFileSync(profileFilePath, JSON.stringify(profile, null, 2), 'utf8');
    return profile;
  }

  writeConfig(options.configOverrides);
  writeCandidateProfile(options.profileOverrides);

  return {
    rootDir,
    dataDir,
    workspaceRoot,
    archiveDir,
    resumesDir,
    configDir,
    databasePath,
    configFilePath,
    profileFilePath,
    registerCleanup(fn: CleanupFn) {
      cleanups.push(fn);
    },
    trackDatabase(db: DatabaseSync): DatabaseSync {
      openDbs.add(db);
      return db;
    },
    openDatabase(): DatabaseSync {
      const db = new DatabaseSync(databasePath);
      db.exec('PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON;');
      openDbs.add(db);
      return db;
    },
    writeConfig,
    writeCandidateProfile,
    async cleanup() {
      // Run registered cleanups in LIFO order
      const errors: Error[] = [];
      for (let i = cleanups.length - 1; i >= 0; i--) {
        try {
          await cleanups[i]();
        } catch (err) {
          errors.push(err instanceof Error ? err : new Error(String(err)));
        }
      }
      cleanups.length = 0;

      for (const db of openDbs) {
        try {
          db.close();
        } catch {
          // Ignore already-closed handles
        }
      }
      openDbs.clear();

      try {
        fs.rmSync(rootDir, { recursive: true, force: true });
      } catch {
        // Ignore cleanup errors
      }

      try {
        if (fs.existsSync(DEFAULT_SCRATCH_BASE) && fs.readdirSync(DEFAULT_SCRATCH_BASE).length === 0) {
          fs.rmdirSync(DEFAULT_SCRATCH_BASE);
        }
      } catch {
        // Ignore if another parallel test is using DEFAULT_SCRATCH_BASE
      }

      if (errors.length > 0) {
        throw errors[0];
      }
    },
  };
}
