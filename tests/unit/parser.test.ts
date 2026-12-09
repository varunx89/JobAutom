import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {
  assembleCanonicalJobPosting,
  disambiguateJobPost,
  extractLinksWithContext,
  isApplyitCommand,
  parseApplyitCommand,
  parseSingleJobSection,
  rankApplicationUrls,
  resolveCanonicalUrl,
  segmentMultiJobMessage,
  validateExternalUrl,
} from '../../src/telegram/parser.ts';
import { computeDedupHash, normalizeCanonicalUrl } from '../../src/domain/payload.ts';

test('Parser: /applyit@BotName Command Grammar and Quote-Aware Flag Parsing (MF-A-07, MF-A-14)', () => {
  assert.equal(isApplyitCommand('/applyit'), true);
  assert.equal(isApplyitCommand('/applyit@JobAutomBot --force'), true);
  assert.equal(isApplyitCommand('/applyitX'), false);

  const cmd1 = parseApplyitCommand('/applyit');
  assert.equal(cmd1.subIndex, undefined);
  assert.equal(cmd1.force, false);
  assert.equal(cmd1.customNotes, undefined);
  assert.equal(cmd1.parseErrors.length, 0);

  // Regression: --role must NOT break subsequent flag parsing
  const cmd2 = parseApplyitCommand(
    '/applyit@MyBot --role "Data Analyst" --force --template backend --model flash --company "Acme Corp" --url "https://boards.greenhouse.io/acme/jobs/1" -- Emphasize SQL'
  );
  assert.equal(cmd2.botMention, 'MyBot');
  assert.equal(cmd2.roleFilter, 'Data Analyst');
  assert.equal(cmd2.force, true);
  assert.equal(cmd2.templateOverride, 'backend');
  assert.equal(cmd2.modelTier, 'flash');
  assert.equal(cmd2.companyOverride, 'Acme Corp');
  assert.equal(cmd2.urlOverride, 'https://boards.greenhouse.io/acme/jobs/1');
  assert.equal(cmd2.customNotes, 'Emphasize SQL');
  assert.equal(cmd2.parseErrors.length, 0);

  // Dangling flags must record parseErrors
  const cmdErr = parseApplyitCommand('/applyit --role --template');
  assert.ok(cmdErr.parseErrors.length >= 1);
});

test('Parser: Single Job, Text Links, URL Ranking & Channel Classification (MF-A-07, CONF-10)', () => {
  // Direct email with quoted subject
  const emailPost = `
🚨 Referral Alert 🚨
Company - Nilgiri Analytics
Role - Data Analyst
Location - Chennai
How to Apply: Send resume to careers@nilgirianalytics.example.invalid with subject "Data Analyst Application".
`;
  const parsedEmail = parseSingleJobSection(emailPost);
  assert.equal(parsedEmail.company, 'Nilgiri Analytics');
  assert.equal(parsedEmail.role, 'Data Analyst');
  assert.equal(parsedEmail.applyEmail, 'careers@nilgirianalytics.example.invalid');
  assert.equal(parsedEmail.emailSubject, 'Data Analyst Application');

  // Ranking: ATS link beats earlier company homepage
  const mixedPost = `
Company: Acme Systems (https://acme.example.invalid/)
Role: Backend Engineer
Apply here: https://boards.greenhouse.io/acmesystems/jobs/12345
`;
  const parsedMixed = parseSingleJobSection(mixedPost);
  assert.equal(parsedMixed.applyUrl, 'https://boards.greenhouse.io/acmesystems/jobs/12345');
  const assembledGh = assembleCanonicalJobPosting(parsedMixed, -1001, 10);
  assert.equal(assembledGh.channel_type, 'ATS_GREENHOUSE');

  // text_link entity extraction
  const textLinkPost = 'Company: Krishna Cloud\nRole: DevOps Engineer\nClick here to apply now';
  const offset = textLinkPost.indexOf('Click here');
  const links = rankApplicationUrls(
    extractLinksWithContext(textLinkPost, [
      {
        type: 'text_link',
        offset,
        length: 'Click here'.length,
        url: 'https://forms.cloud.microsoft/r/TestForm123',
      },
    ])
  );
  assert.equal(links[0]?.url, 'https://forms.cloud.microsoft/r/TestForm123');
  const secMs = parseSingleJobSection(textLinkPost, 1, [
    { type: 'text_link', offset, length: 'Click here'.length, url: 'https://forms.cloud.microsoft/r/TestForm123' },
  ]);
  assert.equal(assembleCanonicalJobPosting(secMs, -1001, 11).channel_type, 'MICROSOFT_FORM');

  // Query-string domain spoofing must NOT classify as GOOGLE_FORM
  const spoofSec = parseSingleJobSection(
    'Company: Spoof Corp\nRole: Analyst\nApply: https://evil.example.invalid/?next=docs.google.com/forms'
  );
  assert.equal(assembleCanonicalJobPosting(spoofSec, -1001, 12).channel_type, 'PORTAL_OTHER');
});

test('Parser: Multi-Job Segmentation (4/5/6, Bullets, Referral Headers) and Disambiguation Bounds (CONF-06)', () => {
  const multi456 = `
4) Company - Beroe
Role - Data Analytics Intern
Apply: hr@beroe.example.invalid

5) Company - AtmousMind Technologies
Role - AI Engineering Intern
Apply: hr@atmousmind.example.invalid

6) Company - Hanging Panda
Role - Python Developer Intern
Apply: hr@hangingpanda.example.invalid
`;

  const segs = segmentMultiJobMessage(multi456);
  assert.equal(segs.length, 3);
  assert.equal(segs[0].index, 4);
  assert.equal(segs[1].index, 5);
  assert.equal(segs[2].index, 6);

  // Label match (/applyit 5) and positional match (/applyit 2)
  assert.equal(disambiguateJobPost(multi456, parseApplyitCommand('/applyit 5')).selectedJob?.company, 'AtmousMind Technologies');
  assert.equal(disambiguateJobPost(multi456, parseApplyitCommand('/applyit 2')).selectedJob?.company, 'AtmousMind Technologies');

  // Out-of-range index returns invalidSelectionError (no fallback to item 1)
  const outOfRange = disambiguateJobPost(multi456, parseApplyitCommand('/applyit 99'));
  assert.ok(outOfRange.invalidSelectionError);
  assert.equal(outOfRange.selectedJob, undefined);

  // No index -> needsUserChoice
  const noIdx = disambiguateJobPost(multi456, parseApplyitCommand('/applyit'));
  assert.equal(noIdx.needsUserChoice, true);

  // Secondary bullet + pipe delimiter
  const bullets = `
🚨 Referral Alert 🚨
• Company: Godavari Tech | Role: Frontend Engineer | Apply: https://docs.google.com/forms/d/e/G1/viewform
🚨 Referral Alert 🚨
• Company: Tapi FinOps | Role: Data Engineer | Apply: https://jobs.ashbyhq.com/tapi/12345
`;
  const bulletSegs = segmentMultiJobMessage(bullets);
  assert.equal(bulletSegs.length, 2);
  assert.equal(bulletSegs[0].company, 'Godavari Tech');
  assert.equal(bulletSegs[0].role, 'Frontend Engineer');
  assert.equal(bulletSegs[1].company, 'Tapi FinOps');
  assert.equal(bulletSegs[1].applyUrl, 'https://jobs.ashbyhq.com/tapi/12345');
});

test('SSRF Guard, Redirect Expansion, URL Normalization & Candidate-Scoped Dedup Hash (TC-10, TC-18, CONF-07)', async (t) => {
  // 1. Default fail-closed SSRF checks (including IPv4-compatible, NAT64, 6to4, discard, Teredo IPv6 vectors)
  for (const dangerous of [
    'http://127.0.0.1:9222/json/new',
    'http://169.254.169.254/latest/meta-data/',
    'http://10.0.0.1/admin',
    'http://[::1]:8080/status',
    'http://[::ffff:127.0.0.1]/secret',
    'http://[::127.0.0.1]/',
    'http://[64:ff9b::127.0.0.1]/',
    'http://[64:ff9b::169.254.169.254]/',
    'http://[64:ff9b:1::127.0.0.1]/',
    'http://[2002:7f00:0001::]/',
    'http://[2002:a9fe:a9fe::]/',
    'http://[100::1]/',
    'http://[2001::1]/',
    'file:///etc/passwd',
    'http://localhost/admin',
  ]) {
    const res = await validateExternalUrl(dangerous);
    assert.equal(res.safe, false, `Expected SSRF rejection for ${dangerous}`);
  }

  // Even with allowedOrigins, metadata IPs (including embedded NAT64 / IPv4-compatible / 6to4 / ::ffff:) MUST NEVER be bypassed
  for (const metaUrl of [
    'http://169.254.169.254/latest/meta-data/',
    'http://[64:ff9b::169.254.169.254]/latest/meta-data/',
    'http://[::169.254.169.254]/latest/meta-data/',
    'http://[::ffff:169.254.169.254]/latest/meta-data/',
    'http://[2002:a9fe:a9fe::]/latest/meta-data/',
  ]) {
    const metaCheck = await validateExternalUrl(metaUrl, {
      allowedOrigins: [new URL(metaUrl).origin],
    });
    assert.equal(metaCheck.safe, false, `Expected metadata SSRF rejection even with allowedOrigins for ${metaUrl}`);
  }

  // 2. Local HTTP redirect mock (302 -> 301 -> 200) & SSRF redirect hop blocking
  let port = 0;
  const server = http.createServer((req, res) => {
    const u = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (u.pathname === '/short/job1') {
      res.writeHead(302, { Location: `http://127.0.0.1:${port}/track?utm_source=tg` });
      res.end();
      return;
    }
    if (u.pathname === '/track') {
      res.writeHead(301, { Location: `http://127.0.0.1:${port}/apply/CasePath?utm_medium=cpc&id=CaseSensitive` });
      res.end();
      return;
    }
    if (u.pathname === '/apply/CasePath') {
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.end('ok');
      return;
    }
    if (u.pathname === '/ssrf') {
      res.writeHead(302, { Location: 'http://169.254.169.254/latest/meta-data/' });
      res.end();
      return;
    }
    if (u.pathname === '/loop1') {
      res.writeHead(302, { Location: `http://127.0.0.1:${port}/loop2` });
      res.end();
      return;
    }
    if (u.pathname === '/loop2') {
      res.writeHead(302, { Location: `http://127.0.0.1:${port}/loop1` });
      res.end();
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address();
  assert.ok(addr && typeof addr !== 'string');
  port = addr.port;
  const origin = `http://127.0.0.1:${port}`;
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));

  // Without allowedOrigins, 127.0.0.1 mock URL rejects fail-closed
  await assert.rejects(() => resolveCanonicalUrl(`${origin}/short/job1`), /SSRF_BLOCKED/);

  // With explicit allowedOrigins for test mock, redirect chain resolves and preserves case-sensitive IDs
  const resolved = await resolveCanonicalUrl(`${origin}/short/job1`, { allowedOrigins: [origin] });
  assert.ok(resolved.includes('/apply/CasePath'));
  assert.ok(resolved.includes('id=CaseSensitive'));
  assert.equal(resolved.includes('utm_'), false);

  // Hop to 169.254.169.254 MUST reject even when origin is allowlisted
  await assert.rejects(
    () => resolveCanonicalUrl(`${origin}/ssrf`, { allowedOrigins: [origin] }),
    /SSRF_BLOCKED/
  );

  // Redirect loop MUST reject
  await assert.rejects(
    () => resolveCanonicalUrl(`${origin}/loop1`, { allowedOrigins: [origin], maxHops: 3 }),
    /loop|redirects/i
  );

  // 3. URL normalization & candidate-scoped dedup hash (ignores Telegram user_id)
  assert.equal(
    normalizeCanonicalUrl('HTTPS://Jobs.Example.COM/Role/AbC/?utm_source=tg&fbclid=1&id=XyZ#top'),
    'https://jobs.example.com/Role/AbC?id=XyZ'
  );
  const h1 = computeDedupHash(501, resolved, 'Acme', 'SWE');
  const h2 = computeDedupHash(502, resolved, 'Acme', 'SWE');
  assert.equal(h1, h2);
});

test('Parser: DIRECT_EMAIL extracts primary To, CC addresses, and unquoted Subject', () => {
  const msg = [
    'Company: Cervana AI',
    'Role: Founding Software Engineer',
    'Location: Bengaluru (Onsite)',
    'Send your resume to contact@cervanaai.com (CC: founder@cervanaai.com, talent@cervanaai.com)',
    'Subject: Application - Founding SWE',
  ].join('\n');

  const section = parseSingleJobSection(msg, 1);
  assert.equal(section.applyEmail, 'contact@cervanaai.com');
  assert.deepEqual(section.emailCc, ['founder@cervanaai.com', 'talent@cervanaai.com']);
  assert.equal(section.emailSubject, 'Application - Founding SWE');

  const posting = assembleCanonicalJobPosting(section, -1001, 777, false);
  assert.equal(posting.channel_type, 'DIRECT_EMAIL');
  assert.equal(posting.application_target.email_target?.to_address, 'contact@cervanaai.com');
  assert.deepEqual(posting.application_target.email_target?.cc_addresses, [
    'founder@cervanaai.com',
    'talent@cervanaai.com',
  ]);
  assert.equal(posting.application_target.email_target?.required_subject, 'Application - Founding SWE');
});
