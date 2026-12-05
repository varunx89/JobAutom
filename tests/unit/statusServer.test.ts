import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { loadConfig } from '../../src/config/env.ts';
import { runMigrations } from '../../src/db/migrations.ts';
import { QueueRepository } from '../../src/db/queueRepo.ts';
import { CanonicalState } from '../../src/domain/states.ts';
import {
  isAllowedLocalOrTailscaleIp,
  resolveStatusBindHosts,
  startStatusServer,
} from '../../src/web/statusServer.ts';

test('StatusServer network binding & CIDR access control forbid public exposure', () => {
  assert.equal(isAllowedLocalOrTailscaleIp('127.0.0.1'), true);
  assert.equal(isAllowedLocalOrTailscaleIp('::1'), true);
  assert.equal(isAllowedLocalOrTailscaleIp('::ffff:100.122.203.1'), true);
  assert.equal(isAllowedLocalOrTailscaleIp('192.168.1.45'), true);
  assert.equal(isAllowedLocalOrTailscaleIp('10.0.0.5'), true);
  assert.equal(isAllowedLocalOrTailscaleIp('8.8.8.8'), false);
  assert.equal(isAllowedLocalOrTailscaleIp('203.0.113.10'), false);
  assert.equal(isAllowedLocalOrTailscaleIp(undefined), false);

  const mockIfaces = {
    lo: [{ address: '127.0.0.1', netmask: '255.0.0.0', family: 'IPv4', mac: '', internal: true, cidr: '127.0.0.1/8' }],
    ens3: [{ address: '10.0.0.5', netmask: '255.255.255.0', family: 'IPv4', mac: '', internal: false, cidr: '10.0.0.5/24' }],
    tailscale0: [{ address: '100.122.203.1', netmask: '255.255.255.255', family: 'IPv4', mac: '', internal: false, cidr: '100.122.203.1/32' }],
  } as unknown as NodeJS.Dict<os.NetworkInterfaceInfo[]>;

  assert.deepEqual(resolveStatusBindHosts('local_and_tailscale', mockIfaces), ['127.0.0.1', '100.122.203.1']);
  assert.deepEqual(resolveStatusBindHosts('loopback', mockIfaces), ['127.0.0.1']);
  assert.deepEqual(resolveStatusBindHosts('0.0.0.0, ::', mockIfaces), ['127.0.0.1']);
});

test('StatusServer: serves minimalistic HTML, masked /api/status, /api/jobs/:id timeline & blocks writes', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jobautom-status-ui-'));
  const cfgDir = path.join(tmpDir, 'config');
  fs.mkdirSync(cfgDir, { recursive: true });
  fs.writeFileSync(
    path.join(cfgDir, 'candidate_profile.json'),
    JSON.stringify({
      factual_identity: { full_legal_name: 'Varun Test', first_name: 'Varun', last_name: 'Test', citizenship: 'IN' },
      contact: { primary_email: 'varun.secret@example.com', phone_number: '+919876543210', current_city: 'Bengaluru', country: 'India' },
      factual_education: [{ institution: 'IIIT', degree: 'B.Tech', field_of_study: 'CS', graduation_year: 2026 }],
      factual_experience: [],
      skills: { primary_technical: ['TypeScript'] },
    }),
    'utf8'
  );

  const db = new DatabaseSync(':memory:');
  runMigrations(db);
  const repo = new QueueRepository(db);
  const uuid = 'aabbccdd-1111-4222-8333-444455556666';
  repo.enqueue({
    jobUuid: uuid,
    telegramChatId: -1001,
    telegramMessageId: 10,
    telegramUserId: 777,
    dedupHash: 'status-ui-hash-1',
    companyName: 'Optiver',
    roleTitle: 'Software Engineer',
    channelType: 'GOOGLE_FORM',
    applicationUrl: 'https://docs.google.com/forms/d/e/test/viewform',
    canonicalPayloadJson: '{}',
  });
  repo.dequeueNext('worker-test', 300);
  repo.transition(uuid, CanonicalState.RUNNING, 'WORKER');
  repo.transition(
    uuid,
    CanonicalState.AWAITING_INPUT,
    'WORKER',
    null,
    'Need input; leaked ghp_1234567890abcdefghij123456 should be scrubbed'
  );

  const cfg = loadConfig({
    paths: { jobautomRoot: tmpDir, configDir: cfgDir, workspaceRoot: tmpDir },
    statusUi: { enabled: true, port: 0, host: 'loopback' },
  });

  const handle = await startStatusServer(db, cfg, Date.now() - 5000);
  t.after(async () => {
    await handle.stop();
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  assert.equal(handle.urls.length, 1);
  const baseUrl = handle.urls[0];

  const htmlRes = await fetch(baseUrl + '/');
  assert.equal(htmlRes.status, 200);
  assert.match(htmlRes.headers.get('content-type') || '', /text\/html/);
  assert.equal(htmlRes.headers.get('x-frame-options'), 'DENY');
  const html = await htmlRes.text();
  assert.ok(html.includes('<title>JobAutom Status</title>'));

  const statusRes = await fetch(baseUrl + '/api/status');
  assert.equal(statusRes.status, 200);
  const statusJson = (await statusRes.json()) as any;
  assert.equal(statusJson.engine.queueLocked, true);
  assert.equal(statusJson.candidate.maskedEmail, 'v***@example.com');
  assert.equal(statusJson.activeJob.shortCode, '01');
  assert.equal(statusJson.activeJob.status, 'AWAITING_INPUT');
  assert.ok(!JSON.stringify(statusJson).includes('ghp_1234567890abcdefghij123456'));
  assert.ok(!JSON.stringify(statusJson).includes('varun.secret@example.com'));

  const detailRes = await fetch(baseUrl + '/api/jobs/01');
  assert.equal(detailRes.status, 200);
  const detailJson = (await detailRes.json()) as any;
  assert.equal(detailJson.job.jobUuid, uuid);
  assert.ok(detailJson.events.length >= 3);

  const methodErr = await fetch(baseUrl + '/api/status', { method: 'POST' });
  assert.equal(methodErr.status, 405);
});
