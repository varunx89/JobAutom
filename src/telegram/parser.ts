import crypto from 'node:crypto';
import dns from 'node:dns/promises';
import net from 'node:net';
import type { CanonicalJobPosting, JobChannelType } from '../config/schemas.ts';
import type { TelegramForwardOrigin, TelegramMessageEntity } from './types.ts';
import { normalizeCanonicalUrl } from '../domain/payload.ts';

export interface ApplyitCommand {
  rawCommand: string;
  command: string;
  botMention?: string;
  subIndex?: number;
  roleFilter?: string;
  templateOverride?: string;
  modelTier?: string;
  companyOverride?: string;
  urlOverride?: string;
  force: boolean;
  customNotes?: string;
  parseErrors: string[];
}

export interface ExtractedJobSection {
  index: number;
  company: string;
  role: string;
  batch?: string[];
  compensation?: string;
  location?: string;
  skills?: string[];
  rawText: string;
  applyUrl?: string;
  applyEmail?: string;
  emailCc?: string[];
  emailSubject?: string;
  confidence?: number;
  missingFields?: string[];
}

export interface DisambiguationResult {
  isMultiJob: boolean;
  totalJobsFound: number;
  selectedJob?: ExtractedJobSection;
  candidateJobs: ExtractedJobSection[];
  needsUserChoice: boolean;
  invalidSelectionError?: string;
}

export interface ExtractedLink {
  url: string;
  source: 'text_link' | 'text';
  lineContext: string;
}

export interface SsrfOptions {
  maxHops?: number;
  timeoutMs?: number;
  dnsTimeoutMs?: number;
  allowedOrigins?: string[];
  skipDnsLookupForAllowedOrigins?: boolean;
}

async function dnsLookupWithTimeout(
  hostname: string,
  timeoutMs: number
): Promise<Array<{ address: string; family: number }>> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      dns.lookup(hostname, { all: true }),
      new Promise<Array<{ address: string; family: number }>>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error('DNS lookup timeout')), timeoutMs);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export interface SsrfValidationResult {
  safe: boolean;
  reason?: string;
  normalizedUrl?: string;
}

const KNOWN_ATS_OR_FORM_HOSTS = [
  'docs.google.com',
  'forms.gle',
  'forms.office.com',
  'forms.cloud.microsoft',
  'greenhouse.io',
  'ashbyhq.com',
  'myworkdayjobs.com',
  'lever.co',
  'smartrecruiters.com',
  'workable.com',
  'icims.com',
  'turbohire.co',
  'internshala.com',
  'unstop.com',
];

const SHORTENER_HOSTS = new Set([
  'bit.ly',
  'tinyurl.com',
  't.co',
  'lnkd.in',
  'rb.gy',
  'cutt.ly',
  'ow.ly',
  'is.gd',
  'goo.gl',
  'shorturl.at',
]);

const SOCIAL_NON_APPLY_HOSTS = new Set([
  'instagram.com',
  'www.instagram.com',
  'facebook.com',
  'www.facebook.com',
  'twitter.com',
  'x.com',
  'youtube.com',
  'www.youtube.com',
]);

function buildPrivateBlockList(): net.BlockList {
  const bl = new net.BlockList();
  // IPv4 reserved / private / loopback / link-local / metadata ranges
  bl.addSubnet('0.0.0.0', 8, 'ipv4');
  bl.addSubnet('10.0.0.0', 8, 'ipv4');
  bl.addSubnet('100.64.0.0', 10, 'ipv4');
  bl.addSubnet('127.0.0.0', 8, 'ipv4');
  bl.addSubnet('169.254.0.0', 16, 'ipv4');
  bl.addSubnet('172.16.0.0', 12, 'ipv4');
  bl.addSubnet('192.0.0.0', 24, 'ipv4');
  bl.addSubnet('192.168.0.0', 16, 'ipv4');
  bl.addSubnet('198.18.0.0', 15, 'ipv4');
  bl.addSubnet('224.0.0.0', 4, 'ipv4');
  bl.addSubnet('240.0.0.0', 4, 'ipv4');
  // IPv6 reserved / loopback / unique-local / link-local / multicast / transition ranges
  bl.addSubnet('::', 96, 'ipv6'); // IPv4-compatible IPv6 (includes ::/128 and ::1/128)
  bl.addSubnet('::1', 128, 'ipv6');
  bl.addSubnet('64:ff9b::', 96, 'ipv6'); // NAT64 well-known prefix (RFC 6052)
  bl.addSubnet('64:ff9b:1::', 48, 'ipv6'); // NAT64 local-use prefix (RFC 8215)
  bl.addSubnet('100::', 64, 'ipv6'); // Discard-only prefix (RFC 6666)
  bl.addSubnet('2001::', 32, 'ipv6'); // Teredo (RFC 4380)
  bl.addSubnet('2002::', 16, 'ipv6'); // 6to4 (RFC 3056)
  bl.addSubnet('fc00::', 7, 'ipv6');
  bl.addSubnet('fe80::', 10, 'ipv6');
  bl.addSubnet('ff00::', 8, 'ipv6');
  return bl;
}

const PRIVATE_IP_BLOCKLIST = buildPrivateBlockList();

function stripIpv6Brackets(host: string): string {
  return host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host;
}

function parseIpv6Hextets(ip: string): number[] | null {
  const clean = stripIpv6Brackets(ip).toLowerCase();
  if (net.isIP(clean) !== 6) return null;

  let normalized = clean;
  const lastColon = normalized.lastIndexOf(':');
  if (lastColon !== -1 && normalized.slice(lastColon + 1).includes('.')) {
    const v4Part = normalized.slice(lastColon + 1);
    if (net.isIPv4(v4Part) === false) return null;
    const octets = v4Part.split('.').map((n) => Number.parseInt(n, 10));
    const hi = ((octets[0] << 8) | octets[1]).toString(16);
    const lo = ((octets[2] << 8) | octets[3]).toString(16);
    normalized = `${normalized.slice(0, lastColon)}:${hi}:${lo}`;
  }

  const dblIdx = normalized.indexOf('::');
  if (dblIdx !== -1) {
    if (normalized.indexOf('::', dblIdx + 2) !== -1) return null;
    const leftRaw = normalized.slice(0, dblIdx);
    const rightRaw = normalized.slice(dblIdx + 2);
    const left = leftRaw ? leftRaw.split(':') : [];
    const right = rightRaw ? rightRaw.split(':') : [];
    const missing = 8 - (left.length + right.length);
    if (missing < 1) return null;
    const parts = [...left, ...Array<string>(missing).fill('0'), ...right];
    const hextets = parts.map((p) => Number.parseInt(p, 16));
    return hextets.every((h) => Number.isInteger(h) && h >= 0 && h <= 0xffff) ? hextets : null;
  }

  const parts = normalized.split(':');
  if (parts.length !== 8) return null;
  const hextets = parts.map((p) => Number.parseInt(p, 16));
  return hextets.every((h) => Number.isInteger(h) && h >= 0 && h <= 0xffff) ? hextets : null;
}

function hextetsToIpv4(hi: number, lo: number): string {
  return `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
}

function extractEmbeddedIpv4s(ip: string): string[] {
  const h = parseIpv6Hextets(ip);
  if (!h) return [];

  const embedded: string[] = [];
  // ::/96 (IPv4-compatible IPv6, e.g. ::127.0.0.1 / ::169.254.169.254)
  if (h[0] === 0 && h[1] === 0 && h[2] === 0 && h[3] === 0 && h[4] === 0 && h[5] === 0) {
    embedded.push(hextetsToIpv4(h[6], h[7]));
  }
  // ::ffff:0:0/96 (IPv4-mapped IPv6)
  if (h[0] === 0 && h[1] === 0 && h[2] === 0 && h[3] === 0 && h[4] === 0 && h[5] === 0xffff) {
    embedded.push(hextetsToIpv4(h[6], h[7]));
  }
  // ::ffff:0:0:0/96 (IPv4-translated)
  if (h[0] === 0 && h[1] === 0 && h[2] === 0 && h[3] === 0 && h[4] === 0xffff && h[5] === 0) {
    embedded.push(hextetsToIpv4(h[6], h[7]));
  }
  // 64:ff9b::/96 (NAT64 well-known) and 64:ff9b:1::/48 (NAT64 local-use)
  if (h[0] === 0x0064 && h[1] === 0xff9b) {
    if (
      (h[2] === 0 && h[3] === 0 && h[4] === 0 && h[5] === 0) ||
      h[2] === 0x0001
    ) {
      embedded.push(hextetsToIpv4(h[6], h[7]));
    }
  }
  // 2002::/16 (6to4 embeds IPv4 in bits 16..47)
  if (h[0] === 0x2002) {
    embedded.push(hextetsToIpv4(h[1], h[2]));
  }
  // 2001::/32 (Teredo embeds server IPv4 in h2..h3 and inverted client IPv4 in h6..h7)
  if (h[0] === 0x2001 && h[1] === 0x0000) {
    embedded.push(hextetsToIpv4(h[2], h[3]));
    embedded.push(hextetsToIpv4(h[6] ^ 0xffff, h[7] ^ 0xffff));
  }

  return embedded;
}

function isMetadataIp(ip: string): boolean {
  const clean = stripIpv6Brackets(ip).toLowerCase();
  if (clean.startsWith('169.254.')) return true;

  const h = parseIpv6Hextets(clean);
  if (h) {
    // fd00:ec2::254 (AWS IPv6 metadata endpoint)
    if (
      h[0] === 0xfd00 &&
      h[1] === 0x0ec2 &&
      h[2] === 0 &&
      h[3] === 0 &&
      h[4] === 0 &&
      h[5] === 0 &&
      h[6] === 0 &&
      h[7] === 0x0254
    ) {
      return true;
    }
    for (const v4 of extractEmbeddedIpv4s(clean)) {
      if (v4.startsWith('169.254.')) {
        return true;
      }
    }
  }
  return false;
}

function isBlockedIpAddress(ip: string): boolean {
  const clean = stripIpv6Brackets(ip);
  const family = net.isIP(clean);
  if (family === 4) {
    return PRIVATE_IP_BLOCKLIST.check(clean, 'ipv4');
  }
  if (family === 6) {
    if (PRIVATE_IP_BLOCKLIST.check(clean, 'ipv6')) return true;
    for (const v4 of extractEmbeddedIpv4s(clean)) {
      if (PRIVATE_IP_BLOCKLIST.check(v4, 'ipv4')) return true;
    }
    return false;
  }
  return false;
}

function isMetadataHostname(hostname: string): boolean {
  const h = hostname.toLowerCase().replace(/\.$/, '');
  return h === 'metadata.google.internal' || h === 'metadata.goog' || h === 'instance-data';
}

function isInternalHostname(hostname: string): boolean {
  const h = hostname.toLowerCase().replace(/\.$/, '');
  return (
    h === 'localhost' ||
    h.endsWith('.localhost') ||
    h.endsWith('.local') ||
    h.endsWith('.internal') ||
    isMetadataHostname(h)
  );
}

/**
 * Checks whether a message begins with a slash command and extracts command/mention/args.
 */
export function parseSlashCommand(text: string): {
  command: string;
  botMention?: string;
  argsText: string;
} | null {
  const trimmed = text.trim();
  const match = trimmed.match(/^(\/[a-zA-Z0-9_]+)(?:@([a-zA-Z0-9_]+))?(?:\s+([\s\S]*))?$/);
  if (!match) return null;
  return {
    command: match[1].toLowerCase(),
    botMention: match[2] || undefined,
    argsText: (match[3] || '').trim(),
  };
}

export function isApplyitCommand(text: string): boolean {
  return /^\/applyit(?:@([a-zA-Z0-9_]+))?(?:\s|$)/i.test(text.trim());
}

export function isCancelCommand(text: string): boolean {
  return /^\/cancel(?:@([a-zA-Z0-9_]+))?(?:\s|$)/i.test(text.trim());
}

function tokenizeCommandArgs(input: string): { tokens: string[]; error?: string } {
  const tokens: string[] = [];
  let current = '';
  let inQuote: '"' | "'" | null = null;
  let tokenStarted = false;

  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    if (inQuote) {
      if (ch === '\\' && i + 1 < input.length && (input[i + 1] === inQuote || input[i + 1] === '\\')) {
        current += input[++i];
      } else if (ch === inQuote) {
        inQuote = null;
      } else {
        current += ch;
      }
      tokenStarted = true;
      continue;
    }

    if (ch === '"' || ch === "'") {
      inQuote = ch;
      tokenStarted = true;
      continue;
    }

    if (/\s/.test(ch)) {
      if (tokenStarted) {
        tokens.push(current);
        current = '';
        tokenStarted = false;
      }
      continue;
    }

    current += ch;
    tokenStarted = true;
  }

  if (inQuote) {
    return { tokens, error: `Unterminated quote (${inQuote}) in /applyit flags` };
  }
  if (tokenStarted) {
    tokens.push(current);
  }
  return { tokens };
}

/**
 * Parses the /applyit command string.
 * Grammar:
 *   /applyit[@BotName] [<index>] [--role "Role Name"] [--template <name>] [--model <tier>]
 *     [--company "Company"] [--url "https://..."] [--force] [-- <custom instructions>]
 */
export function parseApplyitCommand(text: string): ApplyitCommand {
  const trimmed = text.trim();
  const parsedSlash = parseSlashCommand(trimmed);

  const result: ApplyitCommand = {
    rawCommand: trimmed,
    command: parsedSlash?.command || '/applyit',
    botMention: parsedSlash?.botMention,
    force: false,
    parseErrors: [],
  };

  if (!isApplyitCommand(trimmed)) {
    result.parseErrors.push('Command does not start with /applyit');
    return result;
  }

  const argsRaw = parsedSlash?.argsText || '';
  if (!argsRaw) {
    return result;
  }

  let flagPart = argsRaw;
  const dashIdx = argsRaw.search(/(?:^|\s)--(?:\s+|$)/);
  if (dashIdx !== -1) {
    const markerMatch = argsRaw.slice(dashIdx).match(/^(?:\s*)--(?:\s+([\s\S]*))?$/);
    flagPart = argsRaw.slice(0, dashIdx).trim();
    const notes = markerMatch?.[1]?.trim();
    if (notes) {
      result.customNotes = notes;
    }
  }

  const { tokens, error } = tokenizeCommandArgs(flagPart);
  if (error) {
    result.parseErrors.push(error);
  }

  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];

    if (/^#?\d+$/.test(t)) {
      result.subIndex = Number.parseInt(t.replace('#', ''), 10);
      continue;
    }

    if (t === '--force') {
      result.force = true;
      continue;
    }

    if (t === '--role') {
      if (i + 1 < tokens.length && !tokens[i + 1].startsWith('--')) {
        result.roleFilter = tokens[++i];
      } else {
        result.parseErrors.push('--role requires a role name argument');
      }
      continue;
    }

    if (t === '--template') {
      if (i + 1 < tokens.length && !tokens[i + 1].startsWith('--')) {
        result.templateOverride = tokens[++i];
      } else {
        result.parseErrors.push('--template requires a template name argument');
      }
      continue;
    }

    if (t === '--model') {
      if (i + 1 < tokens.length && !tokens[i + 1].startsWith('--')) {
        result.modelTier = tokens[++i];
      } else {
        result.parseErrors.push('--model requires a model tier argument');
      }
      continue;
    }

    if (t === '--company') {
      if (i + 1 < tokens.length && !tokens[i + 1].startsWith('--')) {
        result.companyOverride = tokens[++i];
      } else {
        result.parseErrors.push('--company requires a company name argument');
      }
      continue;
    }

    if (t === '--url') {
      if (i + 1 < tokens.length && !tokens[i + 1].startsWith('--')) {
        result.urlOverride = tokens[++i];
      } else {
        result.parseErrors.push('--url requires a URL argument');
      }
      continue;
    }

    if (t.startsWith('--')) {
      result.parseErrors.push(`Unknown flag '${t}'`);
    }
  }

  return result;
}

function getLineContextAtOffset(text: string, offset: number): string {
  const safeOffset = Math.max(0, Math.min(offset, text.length));
  const lineStart = text.lastIndexOf('\n', safeOffset);
  const lineEnd = text.indexOf('\n', safeOffset);
  return text.slice(lineStart === -1 ? 0 : lineStart + 1, lineEnd === -1 ? text.length : lineEnd).trim();
}

function trimUrlTrailingPunctuation(raw: string): string {
  let u = raw.replace(/[.,;:!?'"\]]+$/, '');
  while (u.endsWith(')')) {
    const opens = (u.match(/\(/g) || []).length;
    const closes = (u.match(/\)/g) || []).length;
    if (closes > opens) {
      u = u.slice(0, -1);
    } else {
      break;
    }
  }
  return u;
}

/**
 * Extracts links from Telegram message entities (`text_link`, `url`) and raw text with line context.
 */
export function extractLinksWithContext(
  text: string,
  entities?: TelegramMessageEntity[]
): ExtractedLink[] {
  const seen = new Map<string, ExtractedLink>();

  const addLink = (rawUrl: string, source: 'text_link' | 'text', lineContext: string) => {
    const cleaned = trimUrlTrailingPunctuation(rawUrl.trim());
    if (!cleaned) return;
    try {
      const parsed = new URL(cleaned);
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        // Still keep non-http(s) if explicitly embedded so SSRF guard can inspect & reject it
        if (!seen.has(cleaned)) {
          seen.set(cleaned, { url: cleaned, source, lineContext });
        }
        return;
      }
    } catch {
      // ignore non-URL tokens
      if (!/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(cleaned)) return;
    }
    if (!seen.has(cleaned)) {
      seen.set(cleaned, { url: cleaned, source, lineContext });
    }
  };

  if (Array.isArray(entities)) {
    for (const ent of entities) {
      if (ent.type === 'text_link' && ent.url) {
        addLink(ent.url, 'text_link', getLineContextAtOffset(text, ent.offset));
      } else if (ent.type === 'url') {
        const slice = text.slice(ent.offset, ent.offset + ent.length);
        addLink(slice, 'text', getLineContextAtOffset(text, ent.offset));
      }
    }
  }

  const urlRegex = /\b(?:https?|file|ftp):\/\/[^\s<>'")\]]+/gi;
  for (const m of text.matchAll(urlRegex)) {
    const idx = m.index ?? 0;
    addLink(m[0], 'text', getLineContextAtOffset(text, idx));
  }

  return Array.from(seen.values());
}

function hostMatches(host: string, domain: string): boolean {
  const h = host.toLowerCase();
  const d = domain.toLowerCase();
  return h === d || h.endsWith(`.${d}`);
}

export function classifyUrlChannel(rawUrl?: string, hasEmail: boolean = false): JobChannelType {
  if (rawUrl) {
    try {
      const parsed = new URL(rawUrl);
      const host = parsed.hostname.toLowerCase();
      const pathname = parsed.pathname.toLowerCase();

      if (
        (host === 'docs.google.com' && pathname.startsWith('/forms')) ||
        host === 'forms.gle'
      ) {
        return 'GOOGLE_FORM';
      }
      if (
        host === 'forms.office.com' ||
        host === 'forms.cloud.microsoft' ||
        host.endsWith('.forms.office.com')
      ) {
        return 'MICROSOFT_FORM';
      }
      if (hostMatches(host, 'greenhouse.io')) {
        return 'ATS_GREENHOUSE';
      }
      if (hostMatches(host, 'ashbyhq.com')) {
        return 'ATS_ASHBY';
      }
      if (hostMatches(host, 'myworkdayjobs.com')) {
        return 'ATS_WORKDAY';
      }
      return 'PORTAL_OTHER';
    } catch {
      // fall through
    }
  }

  if (hasEmail) {
    return 'DIRECT_EMAIL';
  }
  return 'PORTAL_OTHER';
}

function scoreExtractedLink(link: ExtractedLink): number {
  try {
    const parsed = new URL(link.url);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return 90; // Ensure dangerous non-http URLs surface for SSRF rejection rather than being hidden
    }
    const host = parsed.hostname.toLowerCase();
    const pathname = parsed.pathname.toLowerCase();

    if (
      (host === 'docs.google.com' && pathname.startsWith('/forms')) ||
      host === 'forms.gle' ||
      host === 'forms.office.com' ||
      host === 'forms.cloud.microsoft' ||
      host.endsWith('.forms.office.com') ||
      KNOWN_ATS_OR_FORM_HOSTS.some((d) => d !== 'docs.google.com' && hostMatches(host, d))
    ) {
      return 100;
    }

    const applyLineMatch = /\b(apply|form|portal|link|register|submit|careers|jobs|challenge|click\s+here)\b/i.test(
      link.lineContext
    );

    if (SHORTENER_HOSTS.has(host)) {
      return applyLineMatch ? 75 : 65;
    }

    if (SOCIAL_NON_APPLY_HOSTS.has(host) || (hostMatches(host, 'linkedin.com') && pathname.startsWith('/company'))) {
      return 5;
    }

    if (link.source === 'text_link' && applyLineMatch) {
      return 70;
    }

    if (applyLineMatch) {
      return 60;
    }

    if (link.source === 'text_link') {
      return 40;
    }

    if (pathname === '/' || pathname === '') {
      return 10;
    }

    return 25;
  } catch {
    return 0;
  }
}

export function rankApplicationUrls(links: ExtractedLink[]): ExtractedLink[] {
  return [...links].sort((a, b) => scoreExtractedLink(b) - scoreExtractedLink(a));
}

/**
 * Strictly fail-closed SSRF URL validator:
 * - Allows only http: and https:
 * - Rejects embedded credentials
 * - Blocks loopback, private, link-local, multicast, and cloud metadata IPs/hostnames
 * - Supports explicit `options.allowedOrigins` for test mock servers, NEVER bypassing 169.254.169.254 / metadata IPs
 */
export async function validateExternalUrl(
  rawUrl: string,
  options: SsrfOptions = {}
): Promise<SsrfValidationResult> {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    return { safe: false, reason: 'SSRF_BLOCKED: Invalid URL syntax' };
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return {
      safe: false,
      reason: `SSRF_BLOCKED: Unsafe URL protocol '${parsed.protocol}' (only http/https permitted)`,
    };
  }

  if (parsed.username || parsed.password) {
    return { safe: false, reason: 'SSRF_BLOCKED: Embedded credentials in URL are not permitted' };
  }

  const host = stripIpv6Brackets(parsed.hostname.toLowerCase());
  if (!host) {
    return { safe: false, reason: 'SSRF_BLOCKED: Missing hostname' };
  }

  // Cloud metadata endpoints are ALWAYS blocked without exception
  if (isMetadataHostname(host) || (net.isIP(host) !== 0 && isMetadataIp(host))) {
    return { safe: false, reason: `SSRF_BLOCKED: Cloud metadata target '${host}' is forbidden` };
  }

  const allowedSet = new Set(
    (options.allowedOrigins ?? []).map((o) => {
      try {
        return new URL(o).origin;
      } catch {
        return o;
      }
    })
  );
  const isExplicitlyAllowedOrigin = allowedSet.has(parsed.origin);

  if (!isExplicitlyAllowedOrigin) {
    if (isInternalHostname(host)) {
      return { safe: false, reason: `SSRF_BLOCKED: Internal/local hostname '${host}' is forbidden` };
    }

    if (net.isIP(host) !== 0) {
      if (isBlockedIpAddress(host)) {
        return { safe: false, reason: `SSRF_BLOCKED: Private/loopback/reserved IP '${host}' is forbidden` };
      }
      return { safe: true, normalizedUrl: normalizeCanonicalUrl(parsed.toString()) };
    }

    const dnsTimeoutMs = options.dnsTimeoutMs ?? 350;
    try {
      const addresses = await dnsLookupWithTimeout(host, dnsTimeoutMs);
      for (const entry of addresses) {
        if (isMetadataIp(entry.address) || isBlockedIpAddress(entry.address)) {
          return {
            safe: false,
            reason: `SSRF_BLOCKED: Hostname '${host}' resolved to blocked IP '${entry.address}'`,
          };
        }
      }
    } catch {
      // Allow public-syntax hostnames when offline DNS is unavailable; live fetches will fail cleanly if unreachable.
    }
  } else if (options.skipDnsLookupForAllowedOrigins === false && net.isIP(host) === 0) {
    const addresses = await dnsLookupWithTimeout(host, options.dnsTimeoutMs ?? 350).catch(() => []);
    for (const entry of addresses) {
      if (isMetadataIp(entry.address)) {
        return { safe: false, reason: `SSRF_BLOCKED: Hostname resolved to metadata IP '${entry.address}'` };
      }
    }
  }

  return { safe: true, normalizedUrl: normalizeCanonicalUrl(parsed.toString()) };
}

export async function assertSafeExternalUrl(
  rawUrl: string,
  options: SsrfOptions = {}
): Promise<string> {
  const res = await validateExternalUrl(rawUrl, options);
  if (!res.safe) {
    throw new Error(res.reason || `SSRF_BLOCKED: Unsafe URL '${rawUrl}'`);
  }
  return res.normalizedUrl ?? normalizeCanonicalUrl(rawUrl);
}

/**
 * Resolves HTTP redirects up to `maxHops` while enforcing SSRF checks on every hop,
 * then returns the canonical normalized destination URL.
 */
export async function resolveCanonicalUrl(
  rawUrl: string,
  options: SsrfOptions = {}
): Promise<string> {
  const maxHops = options.maxHops ?? 5;
  const timeoutMs = options.timeoutMs ?? 5000;
  let currentUrl = rawUrl.trim();
  const visited = new Set<string>();

  for (let hop = 0; hop <= maxHops; hop++) {
    await assertSafeExternalUrl(currentUrl, options);
    if (visited.has(currentUrl)) {
      throw new Error(`SSRF_BLOCKED: Redirect loop detected at ${currentUrl}`);
    }
    visited.add(currentUrl);

    let res = await fetch(currentUrl, {
      method: 'HEAD',
      redirect: 'manual',
      signal: AbortSignal.timeout(timeoutMs),
    });

    if (res.status === 405 || res.status === 501) {
      await res.body?.cancel().catch(() => {});
      res = await fetch(currentUrl, {
        method: 'GET',
        redirect: 'manual',
        signal: AbortSignal.timeout(timeoutMs),
      });
    }

    const location = res.headers.get('location');
    await res.body?.cancel().catch(() => {});

    if (res.status >= 300 && res.status < 400 && location) {
      if (hop >= maxHops) {
        throw new Error(`Too many redirects (exceeded ${maxHops} hops)`);
      }
      currentUrl = new URL(location, currentUrl).toString();
      continue;
    }

    return normalizeCanonicalUrl(currentUrl);
  }

  throw new Error(`Too many redirects (exceeded ${maxHops} hops)`);
}

export const expandRedirectUrl = resolveCanonicalUrl;
export const normalizeAndExpandUrl = resolveCanonicalUrl;

/**
 * Extracts links, primary/CC emails, and requested email subject from text + Telegram entities.
 */
function extractDestination(
  text: string,
  entities?: TelegramMessageEntity[]
): { url?: string; email?: string; emailCc?: string[]; emailSubject?: string } {
  const links = rankApplicationUrls(extractLinksWithContext(text, entities));
  const emailRegex = /([a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,})/g;
  const emailMatches = [...text.matchAll(emailRegex)];

  let primaryEmail: string | undefined;
  const ccEmails: string[] = [];
  let inCcList = false;

  for (let i = 0; i < emailMatches.length; i++) {
    const match = emailMatches[i];
    const addr = match[1];
    const idx = match.index ?? 0;
    const prevSliceStart = i === 0 ? Math.max(0, idx - 60) : (emailMatches[i - 1].index ?? 0) + emailMatches[i - 1][0].length;
    const preceding = text.slice(prevSliceStart, idx);

    if (/\bcc\s*[:-]?/i.test(preceding)) {
      inCcList = true;
    } else if (/[,;&\s]+/.test(preceding) && !/[.\n!?]/.test(preceding) && inCcList) {
      inCcList = true;
    } else {
      inCcList = false;
    }

    if (inCcList) {
      if (addr.toLowerCase() !== primaryEmail?.toLowerCase() && !ccEmails.some((e) => e.toLowerCase() === addr.toLowerCase())) {
        ccEmails.push(addr);
      }
    } else if (!primaryEmail) {
      primaryEmail = addr;
    } else if (
      /\bcc\b/i.test(text.slice(Math.max(0, idx - 40), idx)) &&
      addr.toLowerCase() !== primaryEmail.toLowerCase() &&
      !ccEmails.some((e) => e.toLowerCase() === addr.toLowerCase())
    ) {
      ccEmails.push(addr);
    }
  }

  // Extract quoted subject first, then bounded unquoted "Subject: ..."
  const quotedSubjectMatch = text.match(
    /subject(?:\s+line)?\s*(?:[:-]|is|=)?\s*["“']([^"”'\n]{2,140})["”']/i
  );
  const unquotedSubjectMatch = !quotedSubjectMatch
    ? text.match(/\bsubject(?:\s+line)?\s*[:-]\s*([^\n\r|()]{2,120})/i)
    : null;
  let emailSubject: string | undefined;
  if (quotedSubjectMatch) {
    emailSubject = quotedSubjectMatch[1].trim();
  } else if (unquotedSubjectMatch) {
    emailSubject = unquotedSubjectMatch[1].trim().replace(/[.;]+$/, '').trim();
  }

  return {
    url: links.length > 0 ? links[0].url : undefined,
    email: primaryEmail,
    emailCc: ccEmails.length > 0 ? ccEmails : undefined,
    emailSubject: emailSubject || undefined,
  };
}

function cleanFieldValue(raw: string): string {
  return raw.split(/\s*\|\s*/)[0].trim();
}

/**
 * Parses a single text block into a structured job section.
 */
export function parseSingleJobSection(
  rawText: string,
  index: number = 1,
  entities?: TelegramMessageEntity[]
): ExtractedJobSection {
  const companyMatch = rawText.match(/(?:Company|Organization|Startup)\s*[:-]\s*([^\n\r]+)/i);
  const roleMatch = rawText.match(/(?:Role|Position|Job Title)\s*[:-]\s*([^\n\r]+)/i);
  const batchMatch = rawText.match(/(?:Batch|Graduation Year|Year of Passing|Eligibility)\s*[:-]\s*([^\n\r]+)/i);
  const salaryMatch = rawText.match(/(?:Stipend|Salary|Compensation|CTC)\s*[:-]\s*([^\n\r]+)/i);
  const locationMatch = rawText.match(/Location\s*[:-]\s*([^\n\r]+)/i);
  const skillsMatch = rawText.match(/(?:Skills|Tech Stack|Requirements)\s*[:-]\s*([^\n\r]+)/i);

  const dest = extractDestination(rawText, entities);

  let batch: string[] | undefined;
  if (batchMatch) {
    const years = batchMatch[1].match(/\b(202\d)\b/g);
    if (years) batch = [...new Set(years)];
  }

  let skills: string[] | undefined;
  if (skillsMatch) {
    const parsedSkills = cleanFieldValue(skillsMatch[1])
      .split(/[,/]/)
      .map((s) => s.trim())
      .filter(Boolean);
    if (parsedSkills.length > 0) skills = parsedSkills;
  }

  const company = companyMatch ? cleanFieldValue(companyMatch[1]) : '';
  const role = roleMatch ? cleanFieldValue(roleMatch[1]) : '';

  const missingFields: string[] = [];
  if (!company) missingFields.push('company_name');
  if (!role) missingFields.push('role_title');
  if (!dest.url && !dest.email) missingFields.push('application_target');

  let confidence = 0;
  if (company) confidence += 0.35;
  if (role) confidence += 0.35;
  if (dest.url || dest.email) confidence += 0.3;

  return {
    index,
    company,
    role,
    batch,
    compensation: salaryMatch ? cleanFieldValue(salaryMatch[1]) : undefined,
    location: locationMatch ? cleanFieldValue(locationMatch[1]) : undefined,
    skills,
    rawText: rawText.trim(),
    applyUrl: dest.url,
    applyEmail: dest.email,
    emailCc: dest.emailCc,
    emailSubject: dest.emailSubject,
    confidence: Math.round(confidence * 100) / 100,
    missingFields,
  };
}

function sliceEntitiesForRange(
  entities: TelegramMessageEntity[] | undefined,
  startIndex: number,
  endIndex: number
): TelegramMessageEntity[] | undefined {
  if (!entities || entities.length === 0) return undefined;
  const sliced: TelegramMessageEntity[] = [];
  for (const ent of entities) {
    if (ent.offset >= startIndex && ent.offset < endIndex) {
      sliced.push({
        ...ent,
        offset: ent.offset - startIndex,
      });
    }
  }
  return sliced.length > 0 ? sliced : undefined;
}

/**
 * Splits multi-job messages:
 * - Numbered headers: "4) Company - ..."
 * - Bullet or dot-numbered headers: "• Company: ... | Role: ... | Apply: ..." or "1. Company: ..."
 * - Multiple "🚨 Referral Alert 🚨" headers
 */
export function segmentMultiJobMessage(
  rawText: string,
  entities?: TelegramMessageEntity[]
): ExtractedJobSection[] {
  // 1. Primary numbered delimiter: "4) Company - ..."
  const numberedRegex = /(?:^|\n)\s*(\d+)\)\s*(?:Company|Organization|Startup)\s*[:-]\s*[^\n]+/gmi;
  const matches = [...rawText.matchAll(numberedRegex)];
  if (matches.length > 1) {
    const jobs: ExtractedJobSection[] = [];
    for (let i = 0; i < matches.length; i++) {
      const match = matches[i];
      const startIndex = match.index!;
      const endIndex = i + 1 < matches.length ? matches[i + 1].index! : rawText.length;
      const sliceText = rawText.slice(startIndex, endIndex);
      const jobNum = Number.parseInt(match[1], 10);
      jobs.push(
        parseSingleJobSection(sliceText, jobNum, sliceEntitiesForRange(entities, startIndex, endIndex))
      );
    }
    return jobs;
  }

  // 2. Secondary bullet / dot-numbered delimiter (06_DATA §4.1)
  const bulletRegex = /(?:^|\n)\s*(?:[•\-\*]|(\d+)\.)\s*(?:Company|Organization|Startup)\s*[:-]\s*[^\n]+/gmi;
  const bulletMatches = [...rawText.matchAll(bulletRegex)];
  if (bulletMatches.length > 1) {
    const jobs: ExtractedJobSection[] = [];
    for (let i = 0; i < bulletMatches.length; i++) {
      const match = bulletMatches[i];
      const startIndex = match.index!;
      const endIndex = i + 1 < bulletMatches.length ? bulletMatches[i + 1].index! : rawText.length;
      const sliceText = rawText.slice(startIndex, endIndex);
      const jobNum = match[1] ? Number.parseInt(match[1], 10) : i + 1;
      jobs.push(
        parseSingleJobSection(sliceText, jobNum, sliceEntitiesForRange(entities, startIndex, endIndex))
      );
    }
    return jobs;
  }

  // 3. Multiple "🚨 Referral Alert 🚨" sections
  const referralRegex = /🚨\s*Referral\s*Alert\s*🚨/gmi;
  const refMatches = [...rawText.matchAll(referralRegex)];
  if (refMatches.length > 1) {
    const jobs: ExtractedJobSection[] = [];
    for (let i = 0; i < refMatches.length; i++) {
      const startIndex = refMatches[i].index!;
      const endIndex = i + 1 < refMatches.length ? refMatches[i + 1].index! : rawText.length;
      const sliceText = rawText.slice(startIndex, endIndex);
      jobs.push(
        parseSingleJobSection(sliceText, i + 1, sliceEntitiesForRange(entities, startIndex, endIndex))
      );
    }
    return jobs;
  }

  // Single job post
  return [parseSingleJobSection(rawText, 1, entities)];
}

/**
 * Resolves job selection against user /applyit command.
 */
export function disambiguateJobPost(
  rawText: string,
  command: ApplyitCommand,
  entities?: TelegramMessageEntity[]
): DisambiguationResult {
  const sections = segmentMultiJobMessage(rawText, entities);

  if (sections.length <= 1) {
    return {
      isMultiJob: false,
      totalJobsFound: 1,
      selectedJob: sections[0],
      candidateJobs: sections,
      needsUserChoice: false,
    };
  }

  // Case A: User explicitly provided subIndex (/applyit 5 or positional /applyit 2)
  if (command.subIndex !== undefined) {
    const byLabel = sections.find((s) => s.index === command.subIndex);
    if (byLabel) {
      return {
        isMultiJob: true,
        totalJobsFound: sections.length,
        selectedJob: byLabel,
        candidateJobs: sections,
        needsUserChoice: false,
      };
    }

    if (command.subIndex >= 1 && command.subIndex <= sections.length) {
      return {
        isMultiJob: true,
        totalJobsFound: sections.length,
        selectedJob: sections[command.subIndex - 1],
        candidateJobs: sections,
        needsUserChoice: false,
      };
    }

    return {
      isMultiJob: true,
      totalJobsFound: sections.length,
      selectedJob: undefined,
      candidateJobs: sections,
      needsUserChoice: false,
      invalidSelectionError: `Invalid job index ${command.subIndex}: available positions are ${sections
        .map((s) => s.index)
        .join(', ')}`,
    };
  }

  // Case B: User specified role filter (/applyit --role "Data Analyst")
  if (command.roleFilter) {
    const filterLower = command.roleFilter.trim().toLowerCase();
    const exactMatch = sections.find((s) => s.role.toLowerCase() === filterLower);
    const subMatch = exactMatch || sections.find((s) => s.role.toLowerCase().includes(filterLower));
    if (subMatch) {
      return {
        isMultiJob: true,
        totalJobsFound: sections.length,
        selectedJob: subMatch,
        candidateJobs: sections,
        needsUserChoice: false,
      };
    }

    const filterTokens = filterLower.split(/\s+/).filter(Boolean);
    const tokenMatch = sections.find((s) => {
      const roleLower = s.role.toLowerCase();
      return filterTokens.length > 0 && filterTokens.every((t) => roleLower.includes(t));
    });
    if (tokenMatch) {
      return {
        isMultiJob: true,
        totalJobsFound: sections.length,
        selectedJob: tokenMatch,
        candidateJobs: sections,
        needsUserChoice: false,
      };
    }

    return {
      isMultiJob: true,
      totalJobsFound: sections.length,
      selectedJob: undefined,
      candidateJobs: sections,
      needsUserChoice: true,
    };
  }

  // Case C: Multi-job with no index -> Needs disambiguation (CONF-06 / TC-02)
  return {
    isMultiJob: true,
    totalJobsFound: sections.length,
    selectedJob: undefined,
    candidateJobs: sections,
    needsUserChoice: true,
  };
}

function formatForwardOrigin(origin?: TelegramForwardOrigin | null): string | undefined {
  if (!origin) return undefined;
  const chatTitle = origin.chat?.title || origin.sender_chat?.title;
  const chatUsername = origin.chat?.username || origin.sender_chat?.username;
  if (chatTitle && chatUsername) return `${origin.type}:${chatTitle} (@${chatUsername})`;
  if (chatTitle) return `${origin.type}:${chatTitle}`;
  if (origin.sender_user_name) return `${origin.type}:${origin.sender_user_name}`;
  if (origin.sender_user?.username) return `${origin.type}:@${origin.sender_user.username}`;
  return origin.type;
}

/**
 * Assembles a CanonicalJobPosting object from parsed section and provenance.
 */
export function assembleCanonicalJobPosting(
  section: ExtractedJobSection,
  chatId: number,
  messageId: number,
  isMultiPost: boolean = false,
  options?: {
    forwardOrigin?: TelegramForwardOrigin | null;
    postSource?: 'TELEGRAM_LIVE' | 'LOCAL_CACHE_FALLBACK';
  }
): CanonicalJobPosting {
  const jobUuid = crypto.randomUUID();
  const channelType = classifyUrlChannel(section.applyUrl, Boolean(section.applyEmail));

  return {
    job_uuid: jobUuid,
    company_name: section.company,
    role_title: section.role,
    channel_type: channelType,
    application_target: {
      web_url: section.applyUrl,
      email_target: section.applyEmail
        ? {
            to_address: section.applyEmail,
            ...(section.emailCc && section.emailCc.length > 0
              ? { cc_addresses: section.emailCc }
              : {}),
            required_subject: section.emailSubject,
          }
        : undefined,
    },
    batch_eligibility: section.batch,
    compensation: section.compensation
      ? {
          raw_text: section.compensation,
          frequency: /month|pm|\/mo/i.test(section.compensation)
            ? 'MONTHLY'
            : /year|annum|lpa|pa/i.test(section.compensation)
              ? 'ANNUAL'
              : 'UNKNOWN',
        }
      : undefined,
    location: section.location
      ? {
          city: section.location,
          workplace_type: /hybrid/i.test(section.location)
            ? 'HYBRID'
            : /remote/i.test(section.location)
              ? 'REMOTE'
              : 'ON_SITE',
        }
      : undefined,
    skills_required: section.skills,
    provenance: {
      telegram_chat_id: chatId,
      telegram_message_id: messageId,
      captured_at: new Date().toISOString(),
      is_multi_post: isMultiPost,
      post_sub_index: section.index,
      forward_origin: formatForwardOrigin(options?.forwardOrigin),
      post_source: options?.postSource ?? 'TELEGRAM_LIVE',
    },
  };
}
