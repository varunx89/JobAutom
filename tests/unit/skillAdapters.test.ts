import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { ConcreteAgenticLeafAdapter } from '../../src/adapters/skills/agenticleafAdapter.ts';
import { ConcreteBrowserDaemonAdapter } from '../../src/adapters/skills/browserDaemonAdapter.ts';
import { ConcreteGoogleFormsAdapter } from '../../src/adapters/skills/googleFormsAdapter.ts';
import { routeApplicationChannel } from '../../src/adapters/skills/channelRouter.ts';
import type { CanonicalJobPosting } from '../../src/config/schemas.ts';

test('Skills: AgenticLeaf LaTeX Tailoring and PDF Validation', async () => {
  const tmpDir = path.join(os.tmpdir(), `jobautom-leaf-test-${Date.now()}`);
  fs.mkdirSync(tmpDir, { recursive: true });

  const texFile = path.join(tmpDir, 'resume.tex');
  fs.writeFileSync(texFile, '\\documentclass{article}\n\\begin{document}Original Resume\\end{document}');

  const adapter = new ConcreteAgenticLeafAdapter('http://127.0.0.1:3013', true);

  // Tailor
  const tailored = await adapter.tailorResume(texFile, 'Job requires Python and SQL', {});
  assert.ok(tailored.diff);
  assert.ok(tailored.patchedTex.includes('Tailored for JD'));

  // Compile
  const compiled = await adapter.compileProject(texFile);
  assert.equal(compiled.success, true);
  assert.ok(compiled.outputPdfPath);
  assert.ok(fs.existsSync(compiled.outputPdfPath!));

  // Validate PDF
  const validation = await adapter.validatePdf(compiled.outputPdfPath!, 1);
  assert.equal(validation.valid, true);
  assert.equal(validation.pageCount, 1);

  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('Skills: BrowserDaemon Tab Isolation and Screenshot', async () => {
  const tmpDir = path.join(os.tmpdir(), `jobautom-browser-test-${Date.now()}`);
  fs.mkdirSync(tmpDir, { recursive: true });

  const adapter = new ConcreteBrowserDaemonAdapter('http://127.0.0.1:9222', true);
  assert.equal(await adapter.isConnected(), true);

  // Create isolated target tab
  const session = await adapter.createIsolatedTab('https://docs.google.com/forms/d/e/123/viewform');
  assert.ok(session.targetId);
  assert.ok(session.sessionId);

  // Capture fullpage screenshot
  const screenshotPath = path.join(tmpDir, 'verification_fullpage.png');
  const buffer = await adapter.captureFullPageScreenshot(session, screenshotPath);
  assert.ok(buffer.length > 0);
  assert.ok(fs.existsSync(screenshotPath));

  // Close tab cleanly
  await adapter.closeTab(session);

  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('Skills: GoogleForms Field Mapping and Approval Token Barrier', async () => {
  const formsAdapter = new ConcreteGoogleFormsAdapter(true);
  const mockSession = { targetId: 'tab-1', sessionId: 'sess-1', url: 'https://docs.google.com/forms' };

  // Inspect schema
  const inspection = await formsAdapter.inspectForm(mockSession);
  assert.equal(inspection.isClosed, false);
  assert.equal(inspection.hasCaptcha, false);
  assert.equal(inspection.fields.length, 5);

  // Map and fill fields
  const fillResult = await formsAdapter.fillForm(mockSession, {
    'entry.101': 'Varun Sharma',
    'entry.102': 'varun@example.com',
    'entry.103': '+919876543210',
    'entry.104': '2025',
  });
  assert.equal(fillResult.filledCount, 4);

  // CRITICAL SECURITY INVARIANT: Submitting without approved token MUST fail!
  await assert.rejects(
    async () => formsAdapter.submitForm(mockSession, 'UNAUTHORIZED_TOKEN'),
    /SECURITY VIOLATION: Cannot execute final form submission without a verified Solver approval token/
  );

  // Submitting with valid token succeeds
  const submitResult = await formsAdapter.submitForm(mockSession, 'SOLVER_APPROVED_TOKEN_123');
  assert.equal(submitResult.confirmed, true);
  assert.ok(submitResult.receiptText);
});

test('Skills: Channel Router Capability Gates', () => {
  const gformsJob: CanonicalJobPosting = {
    job_uuid: 'uuid-1',
    company_name: 'Blinkit',
    role_title: 'Analyst',
    channel_type: 'GOOGLE_FORM',
    application_target: { web_url: 'https://docs.google.com/forms/d/e/123/viewform' },
    provenance: { telegram_chat_id: 1, telegram_message_id: 1, captured_at: '' },
  };
  const decision1 = routeApplicationChannel(gformsJob);
  assert.equal(decision1.route, 'GOOGLE_FORMS');
  assert.equal(decision1.canAutomate, true);
  assert.equal(decision1.requiresManualReview, false);

  const emailJob: CanonicalJobPosting = {
    job_uuid: 'uuid-2',
    company_name: 'Staqu',
    role_title: 'HR Intern',
    channel_type: 'DIRECT_EMAIL',
    application_target: { email_target: { to_address: 'hr@staqu.com' } },
    provenance: { telegram_chat_id: 1, telegram_message_id: 2, captured_at: '' },
  };
  const decision2 = routeApplicationChannel(emailJob);
  assert.equal(decision2.route, 'DIRECT_EMAIL');
  assert.equal(decision2.canAutomate, true);

  const codingChallengeJob: CanonicalJobPosting = {
    job_uuid: 'uuid-3',
    company_name: 'HackerEarth Challenge',
    role_title: 'Software Intern',
    channel_type: 'PORTAL_OTHER',
    application_target: { web_url: 'https://hackerearth.com/challenges/contest/123' },
    provenance: { telegram_chat_id: 1, telegram_message_id: 3, captured_at: '' },
  };
  const decision3 = routeApplicationChannel(codingChallengeJob);
  assert.equal(decision3.route, 'MANUAL_REVIEW');
  assert.equal(decision3.canAutomate, false);
  assert.equal(decision3.requiresManualReview, true);
  assert.ok(decision3.reason.includes('manual operator completion'));
});
