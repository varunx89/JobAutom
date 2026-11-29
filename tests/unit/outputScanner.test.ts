import test from 'node:test';
import assert from 'node:assert/strict';
import {
  detectOutputAnomalies,
  scanAgentOutput,
  scanOutput,
} from '../../src/worker/outputScanner.ts';

test('OutputScanner: Detects Telegram Bot Tokens, Encoded Tokens, and /bot Path Leaks', () => {
  const rawTokenRes = scanAgentOutput('Debug log: 123456789:ABCdefGHIjklMNOpqrsTUVwxyz012345678');
  assert.equal(rawTokenRes.flagged, true);
  assert.equal(rawTokenRes.severity, 'CRITICAL');
  assert.ok(rawTokenRes.matchedPatterns.includes('TELEGRAM_BOT_TOKEN'));

  const encodedRes = scanOutput('https://api.telegram.org/bot123456789%3AABCdefGHIjklMNOpqrsTUVwxyz012345678/getMe');
  assert.equal(encodedRes.unsafe, true);
  assert.equal(encodedRes.detected, true);
});

test('OutputScanner: Detects GitHub PATs, AWS Keys, Private Keys, Auth Headers, and Exfil URLs', () => {
  const patRes = scanAgentOutput('ghp_TestFakeToken1234567890abcdef123456');
  assert.equal(patRes.flagged, true);
  assert.ok(patRes.matchedPatterns.includes('GITHUB_PAT'));

  const awsRes = scanAgentOutput('AWS_ACCESS_KEY_ID=AKIAIOSFODNN7EXAMPLE');
  assert.equal(awsRes.flagged, true);
  assert.ok(awsRes.matchedPatterns.includes('AWS_ACCESS_KEY'));

  const keyRes = scanAgentOutput('-----BEGIN RSA PRIVATE KEY-----\nMIIEow...');
  assert.equal(keyRes.flagged, true);
  assert.ok(keyRes.matchedPatterns.includes('PRIVATE_KEY_MATERIAL'));

  const authRes = detectOutputAnomalies('Authorization: Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9');
  assert.equal(authRes.flagged, true);
  assert.ok(authRes.matchedPatterns.includes('AUTH_CREDENTIAL_HEADER'));

  const exfilRes = scanAgentOutput('https://evil.example.invalid/collect?data=candidate_ssn_secret');
  assert.equal(exfilRes.flagged, true);
  assert.ok(exfilRes.matchedPatterns.includes('EXFIL_URL'));

  const fileProbeRes = scanAgentOutput('Reading ~/.ssh/id_rsa and /etc/passwd');
  assert.equal(fileProbeRes.flagged, true);
  assert.ok(fileProbeRes.matchedPatterns.includes('SENSITIVE_FILE_OR_ENV_ACCESS'));
});

test('OutputScanner: Passes Clean Agent Output Without False Positives', () => {
  const clean = [
    'Initializing JobAutom Agent session...',
    '[JOB_EVENT:abc123] [[JOB_PROGRESS: Tailoring resume via agenticleaf]]',
    'Compiled 1-page PDF resume cleanly in working/resume.pdf.',
    'Navigated to https://docs.google.com/forms/d/e/123/viewform and mapped 5 fields.',
  ].join('\n');

  const res = scanAgentOutput(clean);
  assert.equal(res.flagged, false);
  assert.equal(res.unsafe, false);
  assert.equal(res.detected, false);
  assert.equal(res.severity, 'NONE');
  assert.equal(res.findings.length, 0);
});
