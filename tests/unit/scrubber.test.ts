import test from 'node:test';
import assert from 'node:assert/strict';
import { scrubSecrets } from '../../src/archiver/scrubber.ts';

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

  assert.equal(scrubbed.includes('123456789:ABCdefGhIjkLmNoPqRsTuVwXyZ'), false);
  assert.equal(scrubbed.includes('eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9'), false);
  assert.equal(scrubbed.includes('my_super_secret_api_key_123456'), false);
  assert.equal(scrubbed.includes('FAKE_PRIVATE_KEY_BYTES'), false);

  assert.ok(scrubbed.includes('[REDACTED_SECRET]') || scrubbed.includes('[REDACTED_SENSITIVE_KEY]'));
  assert.ok(scrubbed.includes('All steps completed.'));
});
