/**
 * Secret and Sensitive Token Scrubber
 * Redacts auth headers, secret tokens, private keys, and passwords before logging or archiving.
 */

const SECRET_PATTERNS = [
  /-----BEGIN\s+[A-Z\s]+PRIVATE\s+KEY-----[\s\S]*?-----END\s+[A-Z\s]+PRIVATE\s+KEY-----/gi,
  /(?:bot_token|botToken|token|secret|password|api_key|apiKey)\s*[:=]\s*["']?([a-zA-Z0-9_\-:.]{15,})["']?/gi,
  /(?:Bearer\s+)([a-zA-Z0-9_\-\.]{20,})/gi,
  /(?:cookie:\s*)([^\r\n]+)/gi,
  /(?:Set-Cookie:\s*)([^\r\n]+)/gi,
];

export function scrubSecrets(text: string): string {
  let scrubbed = text;

  // 1. Private keys
  scrubbed = scrubbed.replace(
    /-----BEGIN\s+[A-Z\s]+PRIVATE\s+KEY-----[\s\S]*?-----END\s+[A-Z\s]+PRIVATE\s+KEY-----/gi,
    '[REDACTED_PRIVATE_KEY]'
  );

  // 2. Sensitive key-value pairs
  scrubbed = scrubbed.replace(
    /(?:bot_token|botToken|token|secret|password|api_key|apiKey)\s*[:=]\s*["']?([a-zA-Z0-9_\-:.]{15,})["']?/gi,
    (match, p1) => {
      if (typeof p1 === 'string') {
        return match.replace(p1, '[REDACTED_SECRET]');
      }
      return match;
    }
  );

  // 3. Bearer tokens
  scrubbed = scrubbed.replace(
    /(Bearer\s+)([a-zA-Z0-9_\-\.]{20,})/gi,
    '$1[REDACTED_SECRET]'
  );

  // 4. Cookies
  scrubbed = scrubbed.replace(
    /(Set-Cookie:\s*)([^\r\n]+)/gi,
    '$1[REDACTED_COOKIE]'
  );
  scrubbed = scrubbed.replace(
    /(cookie:\s*)([^\r\n]+)/gi,
    '$1[REDACTED_COOKIE]'
  );

  return scrubbed;
}
