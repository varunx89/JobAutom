import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { loadConfig } from '../../src/config/env.ts';
import { buildZipBuffer } from '../../src/archiver/zipPackager.ts';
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
  assert.match(htmlRes.headers.get('content-security-policy') || '', /frame-src 'self'/);
  assert.ok(html.includes('Archives'));
  assert.ok(html.includes('data-scope="done"'));
  assert.ok(html.includes('data-window="5d"'));
  assert.ok(html.includes('id="archive-sidebar"'));
  assert.ok(html.includes('id="mobile-file-strip"'));
  assert.ok(html.includes('id="open-archive-drawer"'));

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

test('StatusServer Archive Peek API aggregates 24h/5d DONE & ABORTED ZIPs inline with zero extraction', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jobautom-archive-peek-'));
  const archiveDir = path.join(tmpDir, 'appliedData');
  const abortedDir = path.join(archiveDir, 'aborted');
  fs.mkdirSync(abortedDir, { recursive: true });

  const db = new DatabaseSync(':memory:');
  runMigrations(db);
  const repo = new QueueRepository(db);

  // 1. Recent DONE job (< 24h)
  const doneRecentUuid = '11111111-1111-4111-8111-111111111111';
  repo.enqueue({
    jobUuid: doneRecentUuid,
    telegramChatId: -1001,
    telegramMessageId: 21,
    telegramUserId: 777,
    dedupHash: 'peek-done-recent',
    companyName: 'Supabase',
    roleTitle: 'Software Engineer',
    channelType: 'URL_DIRECT',
    canonicalPayloadJson: '{}',
  });
  repo.dequeueNext('worker-test', 300);
  repo.transition(doneRecentUuid, CanonicalState.RUNNING, 'WORKER');
  repo.transition(doneRecentUuid, CanonicalState.PAUSED_WAITING_VERIFICATION, 'WORKER');
  repo.transition(doneRecentUuid, CanonicalState.SUBMITTING, 'ADMIN');
  repo.transition(doneRecentUuid, CanonicalState.COMPLETING, 'WORKER');

  const doneRecentZip = path.join(archiveDir, '2026-12-05_Supabase_Software_Engineer_11111111.zip');
  const pngHeader = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const pdfBytes = Buffer.from('%PDF-1.4\n%fake-pdf\n', 'utf8');
  fs.writeFileSync(
    doneRecentZip,
    buildZipBuffer(
      new Map<string, Buffer>([
        ['2026-12-05_Supabase_Software_Engineer_11111111/JD.md', Buffer.from('# Supabase SWE', 'utf8')],
        ['2026-12-05_Supabase_Software_Engineer_11111111/resume.pdf', pdfBytes],
        ['2026-12-05_Supabase_Software_Engineer_11111111/screenshots/02_post_submission_receipt.png', pngHeader],
        [
          '2026-12-05_Supabase_Software_Engineer_11111111/logs/session_output.log',
          Buffer.from('token=ghp_1234567890abcdefghij123456\nline ok\n', 'utf8'),
        ],
      ])
    )
  );
  repo.transition(doneRecentUuid, CanonicalState.DONE, 'WORKER', null, {
    archivePath: doneRecentZip,
    archiveSha256: 'sha256:test',
  });

  // 2. Older DONE job (3 days ago -> excluded from 24h, included in 5d)
  const done3dUuid = '22222222-2222-4222-8222-222222222222';
  repo.enqueue({
    jobUuid: done3dUuid,
    telegramChatId: -1001,
    telegramMessageId: 22,
    telegramUserId: 777,
    dedupHash: 'peek-done-3d',
    companyName: 'Optiver',
    roleTitle: 'Systems Engineer',
    channelType: 'URL_DIRECT',
    canonicalPayloadJson: '{}',
  });
  repo.dequeueNext('worker-test', 300);
  repo.transition(done3dUuid, CanonicalState.RUNNING, 'WORKER');
  repo.transition(done3dUuid, CanonicalState.PAUSED_WAITING_VERIFICATION, 'WORKER');
  repo.transition(done3dUuid, CanonicalState.SUBMITTING, 'ADMIN');
  repo.transition(done3dUuid, CanonicalState.COMPLETING, 'WORKER');
  const done3dZip = path.join(archiveDir, '2026-12-02_Optiver_Systems_Engineer_22222222.zip');
  fs.writeFileSync(
    done3dZip,
    buildZipBuffer(new Map([['2026-12-02_Optiver_Systems_Engineer_22222222/JD.md', Buffer.from('# Optiver', 'utf8')]]))
  );
  repo.transition(done3dUuid, CanonicalState.DONE, 'WORKER', null, {
    archivePath: done3dZip,
    archiveSha256: 'sha256:test2',
  });
  db.prepare("UPDATE queue_jobs SET updated_at = datetime('now', '-3 days'), status_updated_at = datetime('now', '-3 days') WHERE job_uuid = ?").run(done3dUuid);

  // 3. Recent ABORTED job (< 24h) with evidence zip
  const abortedUuid = '33333333-3333-4333-8333-333333333333';
  repo.enqueue({
    jobUuid: abortedUuid,
    telegramChatId: -1001,
    telegramMessageId: 23,
    telegramUserId: 777,
    dedupHash: 'peek-aborted-recent',
    companyName: 'Amazon',
    roleTitle: 'SDE',
    channelType: 'GOOGLE_FORM',
    canonicalPayloadJson: '{}',
  });
  repo.dequeueNext('worker-test', 300);
  repo.transition(abortedUuid, CanonicalState.RUNNING, 'WORKER');
  repo.transition(abortedUuid, CanonicalState.ABORTED, 'WORKER', null, { errorReason: 'timeout' });
  const abortedZip = path.join(abortedDir, '2026-12-05_Amazon_SDE_33333333_evidence.zip');
  fs.writeFileSync(
    abortedZip,
    buildZipBuffer(
      new Map([
        ['abort_reason.json', Buffer.from(JSON.stringify({ reason: 'timeout' }), 'utf8')],
        ['JD.md', Buffer.from('# Amazon SDE', 'utf8')],
      ])
    )
  );

  const cfg = loadConfig({
    paths: { jobautomRoot: tmpDir, archiveDir, workspaceRoot: tmpDir },
    statusUi: { enabled: true, port: 0, host: 'loopback' },
  });

  const handle = await startStatusServer(db, cfg, Date.now());
  t.after(async () => {
    await handle.stop();
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  const baseUrl = handle.urls[0];

  // Default: scope=done, window=24h -> only Supabase
  const defaultRes = await fetch(`${baseUrl}/api/archives`);
  assert.equal(defaultRes.status, 200);
  const defaultJson = (await defaultRes.json()) as any;
  assert.equal(defaultJson.window, '24h');
  assert.equal(defaultJson.scope, 'done');
  assert.equal(defaultJson.jobs.length, 1);
  assert.equal(defaultJson.jobs[0].companyName, 'Supabase');
  assert.equal(defaultJson.jobs[0].entries.length, 4);

  // window=5d & scope=done -> Supabase + Optiver
  const fiveDayRes = await fetch(`${baseUrl}/api/archives?window=5d&scope=done`);
  const fiveDayJson = (await fiveDayRes.json()) as any;
  assert.equal(fiveDayJson.jobs.length, 2);

  // scope=aborted -> Amazon only
  const abortedRes = await fetch(`${baseUrl}/api/archives?window=24h&scope=aborted`);
  const abortedJson = (await abortedRes.json()) as any;
  assert.equal(abortedJson.jobs.length, 1);
  assert.equal(abortedJson.jobs[0].companyName, 'Amazon');

  // scope=all & window=5d -> all 3
  const allRes = await fetch(`${baseUrl}/api/archives?window=5d&scope=all`);
  const allJson = (await allRes.json()) as any;
  assert.equal(allJson.jobs.length, 3);

  // Inline PDF peek -> Content-Disposition inline, SAMEORIGIN framing allowed for iframe
  const pdfRes = await fetch(`${baseUrl}/api/archives/${doneRecentUuid}/entry?path=resume.pdf`);
  assert.equal(pdfRes.status, 200);
  assert.equal(pdfRes.headers.get('content-type'), 'application/pdf');
  assert.equal(pdfRes.headers.get('content-disposition'), 'inline');
  assert.equal(pdfRes.headers.get('x-frame-options'), 'SAMEORIGIN');
  assert.equal(pdfRes.headers.get('content-security-policy'), "frame-ancestors 'self'");
  assert.equal(pdfRes.headers.get('cache-control'), 'no-store');
  const pdfOut = Buffer.from(await pdfRes.arrayBuffer());
  assert.equal(pdfOut.equals(pdfBytes), true);

  // Inline log peek -> scrubbed secrets
  const logRes = await fetch(`${baseUrl}/api/archives/${doneRecentUuid}/entry?path=logs/session_output.log`);
  assert.equal(logRes.status, 200);
  const logText = await logRes.text();
  assert.ok(!logText.includes('ghp_1234567890abcdefghij123456'));
  assert.ok(logText.includes('line ok'));

  // Path traversal blocked cleanly
  const badRes = await fetch(`${baseUrl}/api/archives/${doneRecentUuid}/entry?path=../etc/passwd`);
  assert.equal(badRes.status, 404);
});
