/**
 * Secret and Sensitive Token Scrubber
 * Redacts auth headers, secret tokens, private keys, passwords, and
 * candidate PII before logging or archiving. Applied to all text/JSON
 * artifacts before they are written to the ZIP archive.
 *
 * Security note: patterns are conservative — they may leave some tokens
 * unredacted rather than corrupt legitimate log values. The outputScanner
 * in workerDaemon handles real-time exfiltration detection.
 */

export interface ScrubberOptions {
  /** Additional literal strings to scrub (e.g. candidate name, email). */
  piiLiterals?: string[];
}

/**
 * Scrubs secrets from a text string.
 */
export function scrubSecrets(text: string, options: ScrubberOptions = {}): string {
  let scrubbed = text;

  // ── 1. PEM private keys ──────────────────────────────────────────────────
  scrubbed = scrubbed.replace(
    /-----BEGIN\s+[A-Z\s]+PRIVATE\s+KEY-----[\s\S]*?-----END\s+[A-Z\s]+PRIVATE\s+KEY-----/gi,
    '[REDACTED_PRIVATE_KEY]'
  );

  // ── 2. Telegram Bot tokens (bare or in /bot<token>/ URLs) ───────────────
  scrubbed = scrubbed.replace(
    /\/bot\d{6,}:[A-Za-z0-9_-]{20,}/g,
    '/bot[REDACTED_BOT_TOKEN]'
  );
  scrubbed = scrubbed.replace(
    /\b\d{6,}:[A-Za-z0-9_-]{20,}\b/g,
    '[REDACTED_BOT_TOKEN]'
  );

  // ── 3. GitHub PATs (ghp_, gho_, ghs_, ghr_, github_pat_) ─────────────────
  scrubbed = scrubbed.replace(
    /\b(ghp_|gho_|ghs_|ghr_|github_pat_)[A-Za-z0-9_]{20,}\b/g,
    '[REDACTED_GITHUB_PAT]'
  );

  // ── 4. AWS Access Key IDs (20-char AKIA…) and Secret Access Keys ─────────
  scrubbed = scrubbed.replace(
    /\b(AKIA|ASIA|AROA|AIPA|ANPA|ANVA|AIDA)[A-Z0-9]{16}\b/g,
    '[REDACTED_AWS_KEY_ID]'
  );
  scrubbed = scrubbed.replace(
    /(?:aws_secret_access_key|aws_secret|secretaccesskey)\s*[=:]\s*["']?([A-Za-z0-9/+]{40})["']?/gi,
    (match, key) => match.replace(key, '[REDACTED_AWS_SECRET]')
  );

  // ── 5. Sensitive key-value pairs (including x-api-key, short tokens, password with spaces) ──
  scrubbed = scrubbed.replace(
    /(?:password|passwd)\s*[:=]\s*["']?([^\r\n"']{4,})["']?/gi,
    (match, p1) => {
      if (typeof p1 === 'string') {
        return match.replace(p1.trim(), '[REDACTED_SECRET]');
      }
      return match;
    }
  );
  scrubbed = scrubbed.replace(
    /(?:bot_token|botToken|token|secret|api_key|apiKey|x-api-key|api_secret|access_token|refresh_token|client_secret)\s*[:=]\s*["']?([A-Za-z0-9_\-:.]{6,})["']?/gi,
    (match, p1) => {
      if (typeof p1 === 'string') {
        return match.replace(p1, '[REDACTED_SECRET]');
      }
      return match;
    }
  );

  // ── 6. Bearer & Basic auth tokens in Authorization headers ───────────────
  scrubbed = scrubbed.replace(
    /((?:Bearer|Basic)\s+)([A-Za-z0-9_\-\.=+/]{6,})/gi,
    '$1[REDACTED_SECRET]'
  );

  // ── 7. HTTP cookie headers ────────────────────────────────────────────────
  scrubbed = scrubbed.replace(
    /(Set-Cookie:\s*)([^\r\n]+)/gi,
    '$1[REDACTED_COOKIE]'
  );
  scrubbed = scrubbed.replace(
    /(cookie:\s*)([^\r\n]+)/gi,
    '$1[REDACTED_COOKIE]'
  );

  // ── 8. Candidate PII literals (name, email, phone) ───────────────────────
  if (options.piiLiterals && options.piiLiterals.length > 0) {
    for (const literal of options.piiLiterals) {
      if (literal && literal.length >= 4) {
        // Escape regex special chars; replace case-insensitively
        const escaped = literal.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        scrubbed = scrubbed.replace(new RegExp(escaped, 'gi'), '[REDACTED_PII]');
      }
    }
  }

  return scrubbed;
}

/**
 * Builds a PII literal list from a candidate profile for use with scrubSecrets.
 */
export function buildCandidatePiiLiterals(profile: {
  full_name?: string;
  contact?: { email?: string; phone?: string };
}): string[] {
  const literals: string[] = [];
  if (profile.full_name) {
    literals.push(profile.full_name);
    // Also add first name alone if multi-word
    const parts = profile.full_name.trim().split(/\s+/);
    if (parts.length >= 2 && parts[0].length >= 4) {
      literals.push(parts[0]);
    }
  }
  if (profile.contact?.email) {
    literals.push(profile.contact.email);
  }
  if (profile.contact?.phone) {
    // Strip formatting from phone number for matching
    const rawPhone = profile.contact.phone.replace(/[\s\-().+]/g, '');
    if (rawPhone.length >= 7) {
      literals.push(rawPhone);
    }
  }
  return literals;
}
