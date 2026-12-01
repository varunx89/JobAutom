import test from 'node:test';
import assert from 'node:assert/strict';
import { scrubSecrets, buildCandidatePiiLiterals } from '../../src/archiver/scrubber.ts';

test('Scrubber: Redaction of Credentials and Tokens', () => {
  const sampleLog = `
2026-11-21 03:45:12 INFO Connecting to Telegram Bot API with token: 123456789:ABCdefGhIjkLmNoPqRsTuVwXyZ
2026-11-21 03:45:13 DEBUG Authorization: Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0
2026-11-21 03:45:14 DEBUG Set-Cookie: session_id=abc123secretcookievalue; Path=/
2026-11-21 03:45:15 DEBUG API_KEY="my_super_secret_api_key_123456"
-----BEGIN RSA PRIVATE KEY-----
MIIEowIBAAKCAQEA0Y1+
FAKE_PRIVATE_KEY_BYTES
-----END RSA PRIVATE KEY-----
All steps completed.
`;

  const scrubbed = scrubSecrets(sampleLog);

  assert.equal(scrubbed.includes('123456789:ABCdefGhIjkLmNoPqRsTuVwXyZ'), false, 'Bot token must be redacted');
  assert.equal(scrubbed.includes('eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9'), false, 'Bearer token must be redacted');
  assert.equal(scrubbed.includes('my_super_secret_api_key_123456'), false, 'API key must be redacted');
  assert.equal(scrubbed.includes('FAKE_PRIVATE_KEY_BYTES'), false, 'Private key content must be redacted');

  // At least one redaction marker present
  const hasRedaction = scrubbed.includes('[REDACTED_') ;
  assert.ok(hasRedaction, 'Expected at least one [REDACTED_...] marker');
  assert.ok(scrubbed.includes('All steps completed.'), 'Non-sensitive content must be preserved');
});

test('Scrubber: Telegram Bot Token Pattern (standalone)', () => {
  const text = 'token=987654321:XYZxyz_longTokenPart_abcDEFghiJKL';
  const scrubbed = scrubSecrets(text);
  assert.equal(scrubbed.includes('987654321:XYZxyz'), false, 'Bot token digit:alpha pattern must be scrubbed');
});

test('Scrubber: GitHub PAT Pattern', () => {
  const text = 'Using token ghp_abcdefghijklmnopqrstuvwxyz123456 for auth';
  const scrubbed = scrubSecrets(text);
  assert.equal(scrubbed.includes('ghp_abcdef'), false, 'GitHub PAT must be scrubbed');
  assert.ok(scrubbed.includes('[REDACTED_GITHUB_PAT]'), 'Should use REDACTED_GITHUB_PAT marker');
});

test('Scrubber: AWS Key ID Pattern', () => {
  const text = 'aws_access_key_id: AKIAIOSFODNN7EXAMPLE';
  const scrubbed = scrubSecrets(text);
  assert.equal(scrubbed.includes('AKIAIOSFODNN7EXAMPLE'), false, 'AWS key ID must be scrubbed');
  assert.ok(scrubbed.includes('[REDACTED_AWS_KEY_ID]'), 'Should use REDACTED_AWS_KEY_ID marker');
});

test('Scrubber: Candidate PII Literals', () => {
  const text = 'Session started for user John Doe (john.doe@example.com, +919876543210).';
  const scrubbed = scrubSecrets(text, {
    piiLiterals: ['John Doe', 'john.doe@example.com', '9876543210'],
  });
  assert.equal(scrubbed.includes('John Doe'), false, 'Full name must be redacted');
  assert.equal(scrubbed.includes('john.doe@example.com'), false, 'Email must be redacted');
  assert.equal(scrubbed.includes('9876543210'), false, 'Phone digits must be redacted');
  assert.ok(scrubbed.includes('[REDACTED_PII]'), 'Should use REDACTED_PII marker');
});

test('Scrubber: buildCandidatePiiLiterals helper', () => {
  const literals = buildCandidatePiiLiterals({
    full_name: 'Jane Smith',
    contact: { email: 'jane.smith@email.com', phone: '+91-9876-543210' },
  });
  assert.ok(literals.includes('Jane Smith'), 'Full name included');
  assert.ok(literals.includes('jane.smith@email.com'), 'Email included');
  // Phone digits (stripped of formatting)
  assert.ok(literals.some((l) => l.includes('9876543210')), 'Phone digits included');
});

test('Scrubber: Safe content is not mangled', () => {
  const text = 'Company: Acme Corp. Role: Software Engineer. Status: RUNNING. No secrets here.';
  const scrubbed = scrubSecrets(text);
  assert.equal(scrubbed, text, 'Clean text must pass through unchanged');
});
