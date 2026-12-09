import fs from 'node:fs';
import path from 'node:path';
import type { CanonicalJobPosting, CandidateMasterProfile } from '../../config/schemas.ts';
import type {
  EmailApplicationDraft,
  EmailDraftValidationResult,
  GmailApplyAdapter,
} from './types.ts';

const EMAIL_ADDRESS_REGEX = /^[a-zA-Z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}$/;

const FORBIDDEN_ATTACHMENT_SEGMENTS = new Set([
  '.ssh',
  '.gnupg',
  '.aws',
  '.kube',
  '.config',
  '.gemini',
  '.git',
  '.env',
  'id_rsa',
  'id_ed25519',
  'credentials',
  'plugin-secrets',
]);

const ALLOWED_ATTACHMENT_EXTS = new Set(['.pdf', '.doc', '.docx', '.txt']);
const MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024;
const RECOMMENDED_MAX_BODY_WORDS = 240;

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function sanitizeEmailHeaderValue(raw: string): string {
  return String(raw ?? '')
    .replace(/[\r\n\0\x00-\x1f\x7f]+/g, ' ')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

export function validateEmailAttachmentPath(
  filePath: string,
  workspaceDir?: string
): { valid: boolean; resolvedPath?: string; error?: string } {
  if (!filePath || !filePath.trim()) {
    return { valid: false, error: 'Attachment path is empty' };
  }

  let realPath: string;
  try {
    realPath = fs.realpathSync(path.resolve(filePath));
  } catch {
    return { valid: false, error: `Attachment file does not exist: ${filePath}` };
  }

  let stat: fs.Stats;
  try {
    stat = fs.statSync(realPath);
  } catch {
    return { valid: false, error: `Cannot stat attachment file: ${realPath}` };
  }
  if (!stat.isFile()) {
    return { valid: false, error: `Attachment must be a regular file: ${realPath}` };
  }
  if (stat.size === 0) {
    return { valid: false, error: `Attachment file is 0 bytes: ${realPath}` };
  }
  if (stat.size > MAX_ATTACHMENT_BYTES) {
    return {
      valid: false,
      error: `Attachment exceeds 10 MB limit (${(stat.size / (1024 * 1024)).toFixed(2)} MB)`,
    };
  }

  const segments = new Set(realPath.split(path.sep));
  for (const forbidden of FORBIDDEN_ATTACHMENT_SEGMENTS) {
    if (segments.has(forbidden)) {
      return { valid: false, error: `Blocked sensitive path segment '${forbidden}' in ${realPath}` };
    }
  }

  const baseLower = path.basename(realPath).toLowerCase();
  if (
    baseLower.startsWith('.env') ||
    baseLower.includes('secret') ||
    baseLower.includes('token') ||
    baseLower.includes('credential') ||
    baseLower.includes('private_key')
  ) {
    return { valid: false, error: `Blocked sensitive filename: ${baseLower}` };
  }

  const ext = path.extname(baseLower);
  if (!ALLOWED_ATTACHMENT_EXTS.has(ext)) {
    return { valid: false, error: `Unsupported attachment extension '${ext}'` };
  }

  if (workspaceDir) {
    let realWs: string;
    try {
      realWs = fs.realpathSync(path.resolve(workspaceDir));
    } catch {
      realWs = path.resolve(workspaceDir);
    }
    if (realPath !== realWs && !realPath.startsWith(realWs + path.sep)) {
      return {
        valid: false,
        error: `Attachment path ${realPath} escapes workspace root ${realWs}`,
      };
    }
  }

  return { valid: true, resolvedPath: realPath };
}

export function composeConciseApplicationSubject(posting: CanonicalJobPosting, profile: CandidateMasterProfile): string {
  const reqSubj = posting.application_target.email_target?.required_subject?.trim();
  if (reqSubj) {
    return sanitizeEmailHeaderValue(reqSubj);
  }
  const role = sanitizeEmailHeaderValue(posting.role_title || 'Software Engineer');
  const name = sanitizeEmailHeaderValue(profile.factual_identity.full_legal_name);
  return `${role} Application — ${name}`;
}

export function buildConciseEmailGuidelinesSummary(
  posting: CanonicalJobPosting,
  profile: CandidateMasterProfile
): string {
  const toAddr = posting.application_target.email_target?.to_address ?? 'specified in JD';
  const ccAddrs = posting.application_target.email_target?.cc_addresses ?? [];
  const subj = composeConciseApplicationSubject(posting, profile);
  return [
    `To: ${toAddr}`,
    ...(ccAddrs.length > 0 ? [`CC: ${ccAddrs.join(', ')}`] : []),
    `Subject: ${subj}`,
    `Candidate: ${profile.factual_identity.full_legal_name} <${profile.contact.primary_email}>`,
    `Style: Concise, direct 3-paragraph pitch (<=180 words), strictly factual, resume.pdf attached.`,
  ].join(' | ');
}

export function validateEmailDraftPayload(
  draft: EmailApplicationDraft,
  workspaceDir?: string
): EmailDraftValidationResult {
  const errors: string[] = [];
  const warnings: string[] = [];

  if (/[\r\n\0]/.test(draft.to ?? '')) {
    errors.push('Header injection characters (CR/LF/NUL) detected in To field');
  }
  const toAddresses = String(draft.to ?? '')
    .split(',')
    .map((s) => sanitizeEmailHeaderValue(s))
    .filter(Boolean);

  if (toAddresses.length === 0) {
    errors.push('At least one To email address is required');
  } else {
    for (const addr of toAddresses) {
      if (!EMAIL_ADDRESS_REGEX.test(addr)) {
        errors.push(`Invalid To email address: '${addr}'`);
      }
    }
  }

  const normalizedCc: string[] = [];
  for (const rawCc of draft.cc ?? []) {
    if (/[\r\n\0]/.test(rawCc)) {
      errors.push('Header injection characters (CR/LF/NUL) detected in CC field');
      continue;
    }
    for (const addr of rawCc.split(',').map((s) => sanitizeEmailHeaderValue(s)).filter(Boolean)) {
      if (!EMAIL_ADDRESS_REGEX.test(addr)) {
        errors.push(`Invalid CC email address: '${addr}'`);
      } else if (!normalizedCc.includes(addr)) {
        normalizedCc.push(addr);
      }
    }
  }

  if (/[\r\n\0]/.test(draft.subject ?? '')) {
    errors.push('Header injection characters (CR/LF/NUL) detected in Subject');
  }
  const normalizedSubject = sanitizeEmailHeaderValue(draft.subject ?? '');
  if (!normalizedSubject) {
    errors.push('Email subject must be non-empty');
  } else if (normalizedSubject.length > 160) {
    warnings.push(`Subject line is lengthy (${normalizedSubject.length} chars); keep under 100 chars if possible`);
  }

  const body = String(draft.bodyMarkdown ?? '').trim();
  const words = body ? body.split(/\s+/).filter(Boolean) : [];
  if (!body || words.length < 15) {
    errors.push('Email body is too short or empty (minimum ~15 words for a credible application email)');
  }
  if (words.length > RECOMMENDED_MAX_BODY_WORDS) {
    warnings.push(
      `Email body has ${words.length} words; tighten to <=${RECOMMENDED_MAX_BODY_WORDS} words for concise recruiter readability`
    );
  }
  if (/\[(?:Company|Role|Your Name|Insert|TODO|TBD)\]/i.test(body) || /<YOUR_|PLACEHOLDER/i.test(body)) {
    errors.push('Unreplaced template placeholder detected in email body');
  }

  for (const attPath of draft.attachmentPaths ?? []) {
    const check = validateEmailAttachmentPath(attPath, workspaceDir);
    if (!check.valid) {
      errors.push(check.error || `Invalid attachment: ${attPath}`);
    }
  }

  return {
    valid: errors.length === 0,
    errors,
    warnings,
    wordCount: words.length,
    normalizedTo: toAddresses.join(', '),
    normalizedCc,
    normalizedSubject,
  };
}

function markdownToSimpleHtml(md: string): string {
  const paragraphs = md
    .trim()
    .split(/\n{2,}/)
    .map((block) => {
      const escaped = escapeHtml(block.trim())
        .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
        .replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, '<a href="$2">$1</a>')
        .replace(/\n/g, '<br>');
      return `<p>${escaped}</p>`;
    });
  return paragraphs.join('\n');
}

export class ConcreteGmailApplyAdapter implements GmailApplyAdapter {
  private readonly enabled: boolean;
  private readonly accountEmail?: string;

  constructor(options: { enabled?: boolean; accountEmail?: string } = {}) {
    this.enabled = options.enabled === true;
    this.accountEmail = options.accountEmail?.trim() || undefined;
  }

  isConfigured(): boolean {
    return this.enabled;
  }

  getConfiguredAccount(): string | undefined {
    return this.accountEmail;
  }

  validateDraft(draft: EmailApplicationDraft, workspaceDir?: string): EmailDraftValidationResult {
    return validateEmailDraftPayload(draft, workspaceDir);
  }

  renderPreviewHtml(
    draft: EmailApplicationDraft & { draftId?: string; senderEmail?: string }
  ): string {
    const sender = escapeHtml(draft.senderEmail || draft.from || this.accountEmail || 'Authenticated Gmail Account');
    const to = escapeHtml(sanitizeEmailHeaderValue(draft.to));
    const cc = (draft.cc ?? []).map((c) => sanitizeEmailHeaderValue(c)).filter(Boolean);
    const subj = escapeHtml(sanitizeEmailHeaderValue(draft.subject));
    const attachments = (draft.attachmentPaths ?? []).map((p) => escapeHtml(path.basename(p)));
    const bodyHtml = markdownToSimpleHtml(draft.bodyMarkdown);

    return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <title>Email Pre-Submission Verification</title>
  <style>
    body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; background: #0f172a; color: #0f172a; margin: 0; padding: 28px; }
    .card { max-width: 780px; margin: 0 auto; background: #ffffff; border-radius: 12px; box-shadow: 0 10px 30px rgba(0,0,0,0.35); overflow: hidden; }
    .banner { background: #1e293b; color: #f8fafc; padding: 16px 24px; display: flex; justify-content: space-between; align-items: center; }
    .badge { background: #f59e0b; color: #111827; font-weight: 700; font-size: 12px; padding: 4px 10px; border-radius: 999px; }
    .meta { padding: 18px 24px; background: #f8fafc; border-bottom: 1px solid #e2e8f0; font-size: 14px; line-height: 1.65; }
    .meta-row { display: flex; gap: 10px; margin-bottom: 4px; }
    .meta-label { width: 92px; color: #64748b; font-weight: 600; flex-shrink: 0; }
    .body { padding: 24px; font-size: 15px; line-height: 1.6; color: #1e293b; }
    .body p { margin: 0 0 14px 0; }
    .footer { padding: 14px 24px; background: #f1f5f9; border-top: 1px solid #e2e8f0; font-size: 13px; color: #475569; }
    .pill { display: inline-block; background: #e0f2fe; color: #0369a1; border-radius: 6px; padding: 3px 9px; font-weight: 600; margin-right: 6px; }
  </style>
</head>
<body>
  <div class="card">
    <div class="banner">
      <div><strong>Gmail Application Draft Preview</strong>${draft.companyName ? ` — ${escapeHtml(draft.companyName)}` : ''}</div>
      <span class="badge">AWAITING /done APPROVAL</span>
    </div>
    <div class="meta">
      <div class="meta-row"><span class="meta-label">From:</span><span>${sender}</span></div>
      <div class="meta-row"><span class="meta-label">To:</span><span><strong>${to}</strong></span></div>
      ${cc.length > 0 ? `<div class="meta-row"><span class="meta-label">CC:</span><span>${escapeHtml(cc.join(', '))}</span></div>` : ''}
      <div class="meta-row"><span class="meta-label">Subject:</span><span><strong>${subj}</strong></span></div>
      ${draft.draftId ? `<div class="meta-row"><span class="meta-label">Draft ID:</span><span><code>${escapeHtml(draft.draftId)}</code></span></div>` : ''}
    </div>
    <div class="body">${bodyHtml}</div>
    <div class="footer">
      <strong>Attachments:</strong>
      ${attachments.length > 0 ? attachments.map((a) => `<span class="pill">📎 ${a}</span>`).join('') : '<span>None</span>'}
    </div>
  </div>
</body>
</html>`;
  }

  renderReceiptHtml(
    receipt: EmailApplicationDraft & {
      draftId?: string;
      messageId?: string;
      threadId?: string;
      sentAtIso: string;
      senderEmail?: string;
    }
  ): string {
    const sender = escapeHtml(receipt.senderEmail || receipt.from || this.accountEmail || 'Authenticated Gmail Account');
    const to = escapeHtml(sanitizeEmailHeaderValue(receipt.to));
    const cc = (receipt.cc ?? []).map((c) => sanitizeEmailHeaderValue(c)).filter(Boolean);
    const subj = escapeHtml(sanitizeEmailHeaderValue(receipt.subject));
    const attachments = (receipt.attachmentPaths ?? []).map((p) => escapeHtml(path.basename(p)));

    return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <title>Gmail Sent Confirmation Receipt</title>
  <style>
    body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; background: #064e3b; color: #0f172a; margin: 0; padding: 28px; }
    .card { max-width: 780px; margin: 0 auto; background: #ffffff; border-radius: 12px; box-shadow: 0 10px 30px rgba(0,0,0,0.35); overflow: hidden; }
    .banner { background: #065f46; color: #ecfdf5; padding: 16px 24px; display: flex; justify-content: space-between; align-items: center; }
    .badge { background: #34d399; color: #064e3b; font-weight: 700; font-size: 12px; padding: 4px 10px; border-radius: 999px; }
    .meta { padding: 18px 24px; background: #f8fafc; border-bottom: 1px solid #e2e8f0; font-size: 14px; line-height: 1.65; }
    .meta-row { display: flex; gap: 10px; margin-bottom: 4px; }
    .meta-label { width: 110px; color: #64748b; font-weight: 600; flex-shrink: 0; }
    .body { padding: 22px 24px; font-size: 15px; line-height: 1.6; color: #1e293b; }
  </style>
</head>
<body>
  <div class="card">
    <div class="banner">
      <div><strong>Gmail Application Dispatched</strong>${receipt.companyName ? ` — ${escapeHtml(receipt.companyName)}` : ''}</div>
      <span class="badge">SENT VIA GMAIL</span>
    </div>
    <div class="meta">
      <div class="meta-row"><span class="meta-label">From:</span><span>${sender}</span></div>
      <div class="meta-row"><span class="meta-label">To:</span><span>${to}</span></div>
      ${cc.length > 0 ? `<div class="meta-row"><span class="meta-label">CC:</span><span>${escapeHtml(cc.join(', '))}</span></div>` : ''}
      <div class="meta-row"><span class="meta-label">Subject:</span><span>${subj}</span></div>
      <div class="meta-row"><span class="meta-label">Sent At:</span><span>${escapeHtml(receipt.sentAtIso)}</span></div>
      ${receipt.messageId ? `<div class="meta-row"><span class="meta-label">Message ID:</span><span><code>${escapeHtml(receipt.messageId)}</code></span></div>` : ''}
      ${receipt.threadId ? `<div class="meta-row"><span class="meta-label">Thread ID:</span><span><code>${escapeHtml(receipt.threadId)}</code></span></div>` : ''}
      ${attachments.length > 0 ? `<div class="meta-row"><span class="meta-label">Attachments:</span><span>${attachments.join(', ')}</span></div>` : ''}
    </div>
    <div class="body">${markdownToSimpleHtml(receipt.bodyMarkdown)}</div>
  </div>
</body>
</html>`;
  }
}
