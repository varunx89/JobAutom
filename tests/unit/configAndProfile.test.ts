import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadConfig, parseIntArray } from '../../src/config/env.ts';
import { validateCandidateProfile, validateJobPosting } from '../../src/config/schemas.ts';
import {
  computeProfileFingerprint,
  loadCandidateProfile,
  resolveRoleOverride,
  verifyFactualIntegrity,
} from '../../src/domain/candidate.ts';
import { createSyntheticCandidateProfile } from '../fixtures/jobAndProfileFixtures.ts';

function withEnv(t: test.TestContext, vars: Record<string, string | undefined>): void {
  const prev = new Map<string, string | undefined>();
  for (const [k, v] of Object.entries(vars)) {
    prev.set(k, process.env[k]);
    if (v === undefined) {
      delete process.env[k];
    } else {
      process.env[k] = v;
    }
  }
  t.after(() => {
    for (const [k, v] of prev.entries()) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });
}

test('Config: Deployment-neutral defaults and Env > jobautom.config.json > defaults precedence (CONF-09)', (t) => {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jobautom-cfg-test-'));
  const configDir = path.join(rootDir, 'config');
  fs.mkdirSync(configDir, { recursive: true });
  t.after(() => fs.rmSync(rootDir, { recursive: true, force: true }));

  withEnv(t, {
    JOBAUTOM_ROOT: rootDir,
    JOBAUTOM_CONFIG_DIR: configDir,
    JOBAUTOM_DATABASE_PATH: undefined,
    JOBAUTOM_DB_PATH: undefined,
    AGY_LAUNCH_ADAPTER: undefined,
    ANTIGRAVITY_DAEMON_DIR: undefined,
    ANTIGRAVITY_SERVER_ADDRESS: undefined,
    ANTIGRAVITY_SERVER_CSRF_TOKEN: undefined,
    ANTIGRAVITY_CASCADE_SOURCE: undefined,
    ANTIGRAVITY_SERVER_PROJECT_ID: undefined,
    ANTIGRAVITY_SERVER_PROJECT_NAME: undefined,
    ANTIGRAVITY_POLL_INTERVAL_MS: undefined,
    AGENTICLEAF_ENDPOINT: undefined,
    BROWSER_CDP_ENDPOINT: undefined,
    MAX_PENDING_QUEUE_SIZE: undefined,
    ESTIMATED_WAIT_MINUTES_PER_JOB: undefined,
    TELEGRAM_API_BASE_URL: undefined,
    ADMIN_USER_IDS: undefined,
    MASTER_ADMIN_USER_IDS: undefined,
  });

  // 1. Neutral defaults when jobautom.config.json is absent
  const defaultsCfg = loadConfig();
  assert.equal(defaultsCfg.agy.launchAdapter, 'subprocess');
  assert.equal(defaultsCfg.agy.submitTimeoutSec, 240);
  assert.equal(defaultsCfg.agy.strictSubmissionBoundary, true);
  assert.equal(defaultsCfg.skills.agenticleafEndpoint, '');
  assert.equal(defaultsCfg.skills.browserCdpEndpoint, '');
  assert.equal(defaultsCfg.queue.maxPendingQueueSize, 50);
  assert.equal(defaultsCfg.queue.estimatedWaitMinutesPerJob, 8.5);
  assert.deepEqual(defaultsCfg.telegram.adminUserIds, []);
  assert.deepEqual(defaultsCfg.telegram.masterAdminUserIds, []);

  // 2. jobautom.config.json overrides defaults
  fs.writeFileSync(
    path.join(configDir, 'jobautom.config.json'),
    JSON.stringify({
      paths: { databasePath: './custom_data/app.db' },
      telegram: {
        apiBaseUrl: 'http://127.0.0.1:4100',
        adminUserIds: [101, 102],
        masterAdminUserIds: [101],
      },
      agy: {
        launchAdapter: 'ipc',
        submitTimeoutSec: 90,
        strictSubmissionBoundary: false,
      },
      queue: {
        maxPendingQueueSize: 25,
        estimatedWaitMinutesPerJob: 6.5,
      },
    }),
    'utf8'
  );

  const fileCfg = loadConfig();
  assert.equal(fileCfg.paths.databasePath, path.join(rootDir, 'custom_data', 'app.db'));
  assert.equal(fileCfg.telegram.apiBaseUrl, 'http://127.0.0.1:4100');
  assert.deepEqual(fileCfg.telegram.adminUserIds, [101, 102]);
  assert.deepEqual(fileCfg.telegram.masterAdminUserIds, [101]);
  assert.equal(fileCfg.agy.launchAdapter, 'ipc');
  assert.equal(fileCfg.agy.submitTimeoutSec, 90);
  assert.equal(fileCfg.agy.strictSubmissionBoundary, false);
  assert.equal(fileCfg.queue.maxPendingQueueSize, 25);
  assert.equal(fileCfg.queue.estimatedWaitMinutesPerJob, 6.5);

  // 3. Env vars override jobautom.config.json (including JOBAUTOM_DB_PATH)
  withEnv(t, {
    JOBAUTOM_DB_PATH: './env_data/override.db',
    MAX_PENDING_QUEUE_SIZE: '75',
    MASTER_ADMIN_USER_IDS: '[9001]',
    TELEGRAM_API_BASE_URL: 'http://127.0.0.1:4200',
  });
  const envCfg = loadConfig();
  assert.equal(envCfg.paths.databasePath, path.join(rootDir, 'env_data', 'override.db'));
  assert.equal(envCfg.queue.maxPendingQueueSize, 75);
  assert.deepEqual(envCfg.telegram.masterAdminUserIds, [9001]);
  assert.equal(envCfg.telegram.apiBaseUrl, 'http://127.0.0.1:4200');
});

test('Config: Fail-closed parseIntArray & malformed jobautom.config.json rejection (MF-A-02)', (t) => {
  assert.deepEqual(parseIntArray(''), []);
  assert.deepEqual(parseIntArray('[]'), []);
  assert.deepEqual(parseIntArray('[123, "abc"'), []);
  assert.deepEqual(parseIntArray('[123, ""]'), []);
  assert.deepEqual(parseIntArray('[0, 123]'), []);
  assert.deepEqual(parseIntArray('abc,123'), []);
  assert.deepEqual(parseIntArray('123, , 456'), []);
  assert.deepEqual(parseIntArray('[101, 202]'), [101, 202]);
  assert.deepEqual(parseIntArray('101, 202'), [101, 202]);

  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jobautom-badcfg-test-'));
  const configDir = path.join(rootDir, 'config');
  fs.mkdirSync(configDir, { recursive: true });
  t.after(() => fs.rmSync(rootDir, { recursive: true, force: true }));

  fs.writeFileSync(path.join(configDir, 'jobautom.config.json'), '{ bad json', 'utf8');
  assert.throws(
    () => loadConfig({ paths: { jobautomRoot: rootDir, configDir } }),
    /Invalid JSON/i
  );
});

test('Candidate Profile: Fail-closed loader, role_overrides, fingerprint & full verifyFactualIntegrity (CONF-11, MF-A-01)', (t) => {
  const configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jobautom-profile-test-'));
  t.after(() => fs.rmSync(configDir, { recursive: true, force: true }));

  // Missing file fails closed
  assert.throws(() => loadCandidateProfile(configDir), /missing|ENOENT/i);

  // Invalid JSON fails closed
  const profilePath = path.join(configDir, 'candidate_profile.json');
  fs.writeFileSync(profilePath, '{ invalid', 'utf8');
  assert.throws(() => loadCandidateProfile(configDir), /parse|JSON/i);

  // Missing required fields fails closed
  fs.writeFileSync(profilePath, JSON.stringify({ factual_identity: { full_legal_name: 'Test' } }), 'utf8');
  assert.throws(() => loadCandidateProfile(configDir), /Invalid candidate_profile\.json/i);

  // Valid synthetic profile loads cleanly
  const profile = createSyntheticCandidateProfile();
  fs.writeFileSync(profilePath, JSON.stringify(profile, null, 2), 'utf8');
  const loaded = loadCandidateProfile(configDir);
  assert.equal(loaded.factual_identity.full_legal_name, profile.factual_identity.full_legal_name);

  // Deterministic fingerprint
  const fp1 = computeProfileFingerprint(loaded);
  const fp2 = computeProfileFingerprint(profile);
  assert.equal(fp1, fp2);
  assert.equal(fp1.length, 64);

  // Role overrides (exact and substring match)
  const exact = resolveRoleOverride(loaded, 'Data Analyst');
  assert.equal(exact?.preferred_template, 'data_analytics_v1');
  const sub = resolveRoleOverride(loaded, 'Senior Data Analyst');
  assert.equal(sub?.default_resume, 'data_analyst/baseline.pdf');
  assert.equal(resolveRoleOverride(loaded, 'Astronaut'), null);

  // verifyFactualIntegrity positive & negative checks
  const validSummary = {
    full_legal_name: profile.factual_identity.full_legal_name,
    first_name: profile.factual_identity.first_name,
    last_name: profile.factual_identity.last_name,
    email: profile.contact.primary_email,
    phone_number: '+91 90000-00001',
    institution: profile.factual_education[0].institution,
    degree: profile.factual_education[0].degree,
    field_of_study: profile.factual_education[0].field_of_study,
    graduation_year: profile.factual_education[0].graduation_year,
    recent_company: profile.factual_experience[0].company,
    start_date: profile.factual_experience[0].start_date,
    end_date: profile.factual_experience[0].end_date,
  };
  assert.equal(verifyFactualIntegrity(loaded, validSummary).verified, true);

  const tamperedCases: Array<[string, Record<string, unknown>]> = [
    ['name', { ...validSummary, full_legal_name: 'Fake Candidate' }],
    ['email', { ...validSummary, email: 'spoof@example.invalid' }],
    ['phone', { ...validSummary, phone_number: '+911111111111' }],
    ['institution', { ...validSummary, institution: 'Fabricated University' }],
    ['degree', { ...validSummary, degree: 'PhD in Magic' }],
    ['graduation_year', { ...validSummary, graduation_year: 2029 }],
    ['recent_company', { ...validSummary, recent_company: 'Hallucinated Corp' }],
    ['start_date', { ...validSummary, start_date: '2020-01-01' }],
    ['end_date', { ...validSummary, end_date: '2026-12-31' }],
  ];
  for (const [label, tampered] of tamperedCases) {
    const res = verifyFactualIntegrity(loaded, tampered);
    assert.equal(res.verified, false, `Expected discrepancy for tampered ${label}`);
    assert.ok(res.discrepancies.length > 0);
  }

  // Cross-entry education field mixing must be rejected against multi-entry factual_education
  const multiEduProfile = structuredClone(loaded);
  multiEduProfile.factual_education = [
    {
      institution: 'State University',
      degree: 'B.S.',
      field_of_study: 'Computer Science',
      graduation_year: 2023,
    },
    {
      institution: 'Tech Institute',
      degree: 'M.S.',
      field_of_study: 'Data Science',
      graduation_year: 2025,
    },
  ];
  assert.equal(
    verifyFactualIntegrity(multiEduProfile, {
      institution: 'State University',
      degree: 'B.S.',
      field_of_study: 'Computer Science',
      graduation_year: 2023,
    }).verified,
    true
  );
  const crossMixTop = verifyFactualIntegrity(multiEduProfile, {
    institution: 'State University',
    degree: 'M.S.',
    graduation_year: 2025,
  });
  assert.equal(crossMixTop.verified, false);
  assert.ok(crossMixTop.discrepancies.some((d) => /degree|graduation_year/i.test(d)));

  const crossMixArr = verifyFactualIntegrity(multiEduProfile, {
    education: [
      {
        institution: 'Tech Institute',
        degree: 'M.S.',
        field_of_study: 'Computer Science',
        graduation_year: 2025,
      },
    ],
  });
  assert.equal(crossMixArr.verified, false);
  assert.ok(crossMixArr.discrepancies.some((d) => /education\[0\]:.*field_of_study/i.test(d)));

  // Cross-entry experience mixing must be rejected (both same-company multi-stint and omitted company)
  const multiExpProfile = structuredClone(loaded);
  multiExpProfile.factual_experience = [
    {
      company: 'Analytical Engines Ltd',
      role: 'Data Analyst',
      start_date: '2021-01',
      end_date: '2022-06',
      is_current: false,
      verified_bullets: ['Built ETL pipelines'],
    },
    {
      company: 'Analytical Engines Ltd',
      role: 'Senior Data Analyst',
      start_date: '2023-01',
      end_date: '2024-05',
      is_current: false,
      verified_bullets: ['Led analytics architecture'],
    },
  ];

  // Valid second stint passes
  assert.equal(
    verifyFactualIntegrity(multiExpProfile, {
      experience: [
        {
          company: 'Analytical Engines Ltd',
          role: 'Senior Data Analyst',
          start_date: '2023-01',
          end_date: '2024-05',
        },
      ],
    }).verified,
    true
  );

  // Top-level target role/title must not trigger false positive against past experience
  assert.equal(
    verifyFactualIntegrity(multiExpProfile, {
      role: 'Staff Analytics Engineer',
      recent_company: 'Analytical Engines Ltd',
      start_date: '2023-01',
      end_date: '2024-05',
    }).verified,
    true
  );

  // Same-company multi-stint date mixing (stint 1 start_date + stint 2 end_date) rejected
  const sameCompanyMix = verifyFactualIntegrity(multiExpProfile, {
    experience: [
      {
        company: 'Analytical Engines Ltd',
        start_date: '2021-01',
        end_date: '2024-05',
      },
    ],
  });
  assert.equal(sameCompanyMix.verified, false);
  assert.ok(sameCompanyMix.discrepancies.some((d) => /experience\[0\]:.*end_date/i.test(d)));

  // Omitted company/employer cross-entry date mixing rejected
  const omittedCompanyMix = verifyFactualIntegrity(multiExpProfile, {
    start_date: '2021-01',
    end_date: '2024-05',
  });
  assert.equal(omittedCompanyMix.verified, false);
  assert.ok(omittedCompanyMix.discrepancies.some((d) => /end_date/i.test(d)));

  // Role mismatch on same-company stint inside experience[] rejected
  const roleMismatch = verifyFactualIntegrity(multiExpProfile, {
    experience: [
      {
        company: 'Analytical Engines Ltd',
        role: 'Data Analyst',
        start_date: '2023-01',
        end_date: '2024-05',
      },
    ],
  });
  assert.equal(roleMismatch.verified, false);
  assert.ok(roleMismatch.discrepancies.some((d) => /experience\[0\]:.*start_date/i.test(d)));
});

test('Schemas: validateCandidateProfile and validateJobPosting enforce strict contracts', () => {
  const profile = createSyntheticCandidateProfile();
  assert.equal(validateCandidateProfile(profile).valid, true);

  const badProfile = structuredClone(profile);
  badProfile.contact.primary_email = 'not-an-email';
  badProfile.factual_education[0].graduation_year = 1800;
  const pCheck = validateCandidateProfile(badProfile);
  assert.equal(pCheck.valid, false);
  assert.ok(pCheck.errors.some((e) => e.includes('primary_email')));
  assert.ok(pCheck.errors.some((e) => e.includes('graduation_year')));

  const badPosting = validateJobPosting({
    job_uuid: 'u1',
    company_name: 'Unknown Company',
    role_title: 'Job Opening',
    channel_type: 'INVALID_CHANNEL',
    application_target: { web_url: 'file:///etc/passwd' },
    provenance: { telegram_chat_id: 1, telegram_message_id: 2, captured_at: new Date().toISOString() },
  });
  assert.equal(badPosting.valid, false);
  assert.ok(badPosting.errors.length >= 4);
});

test('Config: Parses Antigravity Desktop server env overrides (desktop_server, daemonDir, lsAddress, csrfToken, pollIntervalMs)', (t) => {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jobautom-cfg-srv-'));
  const configDir = path.join(rootDir, 'config');
  fs.mkdirSync(configDir, { recursive: true });
  t.after(() => fs.rmSync(rootDir, { recursive: true, force: true }));

  withEnv(t, {
    JOBAUTOM_ROOT: rootDir,
    JOBAUTOM_CONFIG_DIR: configDir,
    AGY_LAUNCH_ADAPTER: 'desktop_server',
    ANTIGRAVITY_DAEMON_DIR: '/tmp/custom-daemon',
    ANTIGRAVITY_SERVER_ADDRESS: '127.0.0.1:43210',
    ANTIGRAVITY_SERVER_CSRF_TOKEN: 'tok-xyz',
    ANTIGRAVITY_CASCADE_SOURCE: 'CORTEX_TRAJECTORY_SOURCE_CASCADE_CLIENT',
    ANTIGRAVITY_SERVER_PROJECT_ID: 'default-cli-project',
    ANTIGRAVITY_SERVER_PROJECT_NAME: 'JobAutom',
    ANTIGRAVITY_POLL_INTERVAL_MS: '250',
  });

  const cfg = loadConfig();
  assert.equal(cfg.agy.launchAdapter, 'desktop_server');
  assert.equal(cfg.agy.daemonDir, '/tmp/custom-daemon');
  assert.equal(cfg.agy.serverAddress, '127.0.0.1:43210');
  assert.equal(cfg.agy.csrfToken, 'tok-xyz');
  assert.equal(cfg.agy.cascadeSource, 'CORTEX_TRAJECTORY_SOURCE_CASCADE_CLIENT');
  assert.equal(cfg.agy.projectId, 'default-cli-project');
  assert.equal(cfg.agy.projectName, 'JobAutom');
  assert.equal(cfg.agy.pollIntervalMs, 250);
});
