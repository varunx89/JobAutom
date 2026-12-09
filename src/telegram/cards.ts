import type { InlineKeyboardMarkup } from './types.ts';
import type { ExtractedJobSection } from './parser.ts';

/**
 * Escapes HTML special characters for Telegram `parse_mode: 'HTML'`.
 */
export function escapeHtml(val: unknown): string {
  const str = val === undefined || val === null ? '' : String(val);
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/**
 * Scrubs secret tokens, credentials, and auth headers before displaying text in Telegram cards.
 */
export function scrubCardSecrets(input: string): string {
  let out = input;
  out = out.replace(
    /-----BEGIN\s+[A-Z0-9\s]+PRIVATE\s+KEY-----[\s\S]*?-----END\s+[A-Z0-9\s]+PRIVATE\s+KEY-----/gi,
    '[REDACTED_PRIVATE_KEY]'
  );
  out = out.replace(/\/bot[^/\s]+\//gi, '/bot[REDACTED]/');
  out = out.replace(/\b\d{6,}(?::|%3A)[A-Za-z0-9_-]{20,}\b/gi, '[REDACTED_SECRET]');
  out = out.replace(/\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/g, '[REDACTED_SECRET]');
  out = out.replace(/\bgithub_pat_[A-Za-z0-9_]{20,}\b/g, '[REDACTED_SECRET]');
  out = out.replace(/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, '[REDACTED_SECRET]');
  out = out.replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._+/=-]{8,}\b/gi, '$1 [REDACTED_SECRET]');
  out = out.replace(
    /\b(Set-Cookie|Cookie)\s*:\s*([^\r\n]+)/gi,
    '$1: [REDACTED_COOKIE]'
  );
  out = out.replace(
    /\b(bot_token|botToken|x-api-key|api_key|apiKey|password|passwd|secret|token|authorization)\s*[:=]\s*(?:"([^"\r\n]+)"|'([^'\r\n]+)'|([^\s\r\n,;]+(?:[ \t]+[^\s\r\n,;]+)*))/gi,
    (_m, keyName: string) => `${keyName}: [REDACTED_SECRET]`
  );
  return out;
}

/**
 * Masks sensitive PII fields (email, phone, secrets) for inspection and operator cards.
 */
export function maskPiiValue(key: string, val: unknown): string {
  const raw = scrubCardSecrets(val === undefined || val === null ? '' : String(val));
  const lowerKey = key.toLowerCase();

  if (/(password|secret|token|api_key|apikey|private_key|ssn|pan|aadhaar|passport)/i.test(lowerKey)) {
    return '[REDACTED]';
  }

  if (/(email|mail)/i.test(lowerKey) && raw.includes('@')) {
    const [local, domain] = raw.split('@');
    if (local && domain) {
      return `${local.slice(0, 1)}***@${domain}`;
    }
  }

  if (/(phone|mobile|whatsapp|tel)/i.test(lowerKey)) {
    const cleaned = raw.trim();
    if (cleaned.length > 6) {
      return `${cleaned.slice(0, 3)}******${cleaned.slice(-4)}`;
    }
    return '******';
  }

  return raw;
}

function truncateText(text: string, maxLen: number): string {
  if (text.length <= maxLen) return text;
  if (maxLen <= 1) return text.slice(0, maxLen);
  return `${text.slice(0, maxLen - 1)}…`;
}

function clampCallbackData(data: string): string {
  if (Buffer.byteLength(data, 'utf8') <= 64) return data;
  return Buffer.from(data, 'utf8').subarray(0, 64).toString('utf8');
}

export function formatTicketCard(
  jobUuid: string,
  company: string,
  role: string,
  channel: string,
  queuePosition: number,
  estimatedWaitMinutes: number = 8.5,
  shortCode?: string | null
): string {
  const shortUuid = escapeHtml(jobUuid.slice(0, 8));
  const codeBadge = shortCode ? `<b>#${escapeHtml(shortCode)}</b> ` : '';
  const cancelRef = shortCode ? escapeHtml(shortCode) : `#JOB-${shortUuid}`;
  const safeCompany = escapeHtml(scrubCardSecrets(company));
  const safeRole = escapeHtml(scrubCardSecrets(role));
  const safeChannel = escapeHtml(channel);
  return [
    `<b>🎫 APPLICATION ENQUEUED ${codeBadge}</b>`,
    `--------------------------------------------------`,
    `<b>ID:</b> ${shortCode ? `<code>#${escapeHtml(shortCode)}</code> (` : ''}<code>#JOB-${shortUuid}</code>${shortCode ? ')' : ''}`,
    `<b>Target:</b> ${safeCompany} — ${safeRole}`,
    `<b>Channel:</b> <code>${safeChannel}</code>`,
    ``,
    `<b>📊 Queue Status:</b>`,
    `• <b>Position in queue:</b> #${queuePosition}`,
    `• <b>Estimated wait:</b> ~${estimatedWaitMinutes} minutes`,
    ``,
    `💡 <i>Cancel anytime before start: <code>/cancel ${cancelRef}</code>.</i>`,
    `--------------------------------------------------`,
  ].join('\n');
}

export function formatProgressCard(
  jobUuid: string,
  company: string,
  role: string,
  stepNumber: number,
  totalSteps: number,
  currentStatus: string,
  progressPercent: number,
  shortCode?: string | null,
  options?: { channelType?: string }
): string {
  const shortUuid = escapeHtml(jobUuid.slice(0, 8));
  const clampedPercent = Math.max(0, Math.min(100, Math.round(progressPercent)));
  const filledBars = Math.floor(clampedPercent / 10);
  const emptyBars = 10 - filledBars;
  const bar = '■'.repeat(filledBars) + '□'.repeat(emptyBars);

  const safeCompany = escapeHtml(scrubCardSecrets(company));
  const safeRole = escapeHtml(scrubCardSecrets(role));
  const safeStatus = escapeHtml(scrubCardSecrets(currentStatus));
  const idLabel = shortCode ? `<code>#${escapeHtml(shortCode)}</code> (<code>#JOB-${shortUuid}</code>)` : `<code>#JOB-${shortUuid}</code>`;

  const isDirectEmail = options?.channelType === 'DIRECT_EMAIL';
  const step3Label = isDirectEmail
    ? 'Concise Email Draft Staged via gmail-apply'
    : 'Form / Email Targets Prepared (browser-daemon / gmail-apply)';

  return [
    `<b>⚙️ APPLICATION IN PROGRESS:</b> ${idLabel}`,
    `--------------------------------------------------`,
    `<b>Company:</b> ${safeCompany} | <b>Role:</b> ${safeRole}`,
    ``,
    `<b>Current Step:</b> [${stepNumber}/${totalSteps}] ${safeStatus}`,
    `<code>[${bar}] ${clampedPercent}%</code>`,
    ``,
    `• [${stepNumber > 1 ? '✓' : '▶'}] Job Description Analyzed & Normalized`,
    `• [${stepNumber > 2 ? '✓' : stepNumber === 2 ? '▶' : ' '}] LaTeX Resume Tailored via agenticleaf`,
    `• [${stepNumber > 3 ? '✓' : stepNumber === 3 ? '▶' : ' '}] ${step3Label}`,
    `• [${stepNumber > 4 ? '✓' : stepNumber === 4 ? '▶' : ' '}] Pre-Submission Checkpoint Verification`,
    `• [${stepNumber > 5 ? '✓' : stepNumber === 5 ? '▶' : ' '}] Final Submission & Archival`,
    ``,
    `<b>Status:</b> <i>${safeStatus}</i>`,
    `--------------------------------------------------`,
  ].join('\n');
}

export function formatAwaitingInputCard(
  jobUuid: string,
  company: string,
  role: string,
  question: string,
  shortCode?: string | null
): { text: string; keyboard: InlineKeyboardMarkup } {
  const shortUuid = jobUuid.slice(0, 8);
  const safeShort = escapeHtml(shortUuid);
  const safeCode = shortCode ? escapeHtml(shortCode) : '';
  const idBadge = safeCode ? `<code>#${safeCode}</code> (<code>#JOB-${safeShort}</code>)` : `<code>#JOB-${safeShort}</code>`;
  const quickRef = safeCode || `#JOB-${safeShort}`;

  const text = [
    `⏸️ <b>INPUT REQUIRED:</b> ${idBadge}`,
    `<b>Target:</b> ${escapeHtml(scrubCardSecrets(company))} — ${escapeHtml(scrubCardSecrets(role))}`,
    `<b>Question:</b> ${escapeHtml(truncateText(scrubCardSecrets(question), 600))}`,
    ``,
    `💡 <i><b>Reply directly to this message</b> with your answers (no command needed!), or send <code>/resolve ${quickRef} &lt;text&gt;</code>.</i>`,
  ].join('\n');

  const keyboard: InlineKeyboardMarkup = {
    inline_keyboard: [
      [
        {
          text: '⏭️ Skip Optional & Stage',
          callback_data: clampCallbackData(`skip_opt:${shortUuid}`),
        },
        {
          text: '✏️ Reply Guidance',
          callback_data: clampCallbackData(`resolve:${shortUuid}`),
        },
      ],
      [
        {
          text: '🔍 Inspect',
          callback_data: clampCallbackData(`inspect:${shortUuid}`),
        },
        {
          text: '❌ Reject / Abort',
          callback_data: clampCallbackData(`reject_wait:${shortUuid}`),
        },
      ],
    ],
  };

  return { text, keyboard };
}

export function formatSolverCard(
  jobUuid: string,
  company: string,
  role: string,
  channel: string,
  applyUrl: string | undefined,
  fieldSummary: Record<string, unknown>,
  checkpointId?: string,
  shortCode?: string | null
): { text: string; keyboard: InlineKeyboardMarkup } {
  const shortUuid = jobUuid.slice(0, 8);
  const safeShort = escapeHtml(shortUuid);
  const safeCode = shortCode ? escapeHtml(shortCode) : '';
  const idBadge = safeCode ? `<code>#${safeCode}</code> (<code>#JOB-${safeShort}</code>)` : `<code>#JOB-${safeShort}</code>`;
  const quickRef = safeCode || `#JOB-${safeShort}`;
  const rawScrubbedCompany = scrubCardSecrets(company);
  const rawScrubbedRole = scrubCardSecrets(role);
  const safeCompany = escapeHtml(truncateText(rawScrubbedCompany, 80));
  const safeRole = escapeHtml(truncateText(rawScrubbedRole, 80));
  const safeChannel = escapeHtml(truncateText(channel, 60));
  const safeUrl = applyUrl ? escapeHtml(truncateText(scrubCardSecrets(applyUrl), 180)) : '';

  const buildCardText = (maxFields: number, maxValLen: number): string => {
    const entries = Object.entries(fieldSummary || {});
    const shown = entries.slice(0, maxFields);
    const fieldsLines = shown.map(([k, v]) => {
      const safeKey = escapeHtml(truncateText(scrubCardSecrets(k), 40));
      const masked = maskPiiValue(k, v);
      const safeVal = escapeHtml(truncateText(masked, maxValLen));
      return `• <b>${safeKey}:</b> <code>${safeVal}</code>`;
    });
    if (entries.length > shown.length) {
      fieldsLines.push(`• <i>… (+${entries.length - shown.length} more fields)</i>`);
    }
    const fieldsBlock = fieldsLines.length > 0 ? fieldsLines.join('\n') : '• <i>No custom fields extracted</i>';

    return [
      `📸 <b>PRE-SUBMISSION VERIFICATION:</b> ${idBadge}`,
      `🏢 <b>Target:</b> ${safeCompany} — ${safeRole}`,
      safeUrl ? `🔗 <b>Link:</b> ${safeUrl}` : '',
      `📁 <b>Channel:</b> <code>${safeChannel}</code>`,
      checkpointId ? `🔐 <b>Checkpoint:</b> <code>${escapeHtml(checkpointId)}</code>` : '',
      ``,
      `📋 <b>AUDITED FORM VALUES:</b>`,
      fieldsBlock,
      ``,
      `⚠️ <b>IRREVERSIBLE ACTION:</b> Review screenshot carefully.`,
      `👉 <code>/done ${quickRef}</code> | <code>/rejected ${quickRef}</code> | <i>or reply with edits</i>`,
    ]
      .filter((line) => line !== undefined && line !== null)
      .filter((line, idx, arr) => !(line === '' && (idx === 0 || arr[idx - 1] === '')))
      .join('\n');
  };

  let text = buildCardText(8, 80);
  const budgets: Array<[number, number]> = [
    [6, 60],
    [5, 45],
    [4, 35],
    [3, 25],
    [2, 20],
    [0, 0],
  ];
  for (const [maxFields, maxValLen] of budgets) {
    if (text.length <= 1024) break;
    text = buildCardText(maxFields, maxValLen);
  }

  if (text.length > 1024) {
    // Minimal guaranteed <=1024 balanced HTML fallback (truncate raw strings BEFORE escapeHtml!)
    const fallbackCompany = escapeHtml(truncateText(rawScrubbedCompany, 40));
    const fallbackRole = escapeHtml(truncateText(rawScrubbedRole, 40));
    text = [
      `📸 <b>VERIFICATION:</b> <code>#JOB-${safeShort}</code>`,
      `🏢 ${fallbackCompany} — ${fallbackRole}`,
      `📁 <code>${safeChannel}</code>`,
      `👉 <code>/done #JOB-${safeShort}</code> | <code>/rejected #JOB-${safeShort}</code>`,
    ].join('\n');
    if (text.length > 1024) {
      const tighterCompany = escapeHtml(truncateText(rawScrubbedCompany, 20));
      const tighterRole = escapeHtml(truncateText(rawScrubbedRole, 20));
      text = [
        `📸 <b>VERIFICATION:</b> <code>#JOB-${safeShort}</code>`,
        `🏢 ${tighterCompany} — ${tighterRole}`,
        `📁 <code>${safeChannel}</code>`,
        `👉 <code>/done #JOB-${safeShort}</code> | <code>/rejected #JOB-${safeShort}</code>`,
      ].join('\n');
    }
  }

  const cpSuffix = checkpointId ? `:${checkpointId}` : '';
  const approveData = checkpointId ? `approve:${shortUuid}${cpSuffix}` : `done:${shortUuid}`;
  const rejectData = `reject:${shortUuid}${cpSuffix}`;
  const resolveData = `resolve:${shortUuid}${cpSuffix}`;

  for (const [label, cbData] of [
    ['approve', approveData],
    ['reject', rejectData],
    ['resolve', resolveData],
  ] as const) {
    const byteLen = Buffer.byteLength(cbData, 'utf8');
    if (byteLen > 64) {
      throw new Error(
        `Telegram callback_data '${label}' exceeds 64-byte limit (${byteLen} bytes) for checkpointId '${checkpointId}'`
      );
    }
  }

  const keyboard: InlineKeyboardMarkup = {
    inline_keyboard: [
      [
        {
          text: '✅ Authorize Submit (/done)',
          callback_data: approveData,
        },
        {
          text: '❌ Reject (/rejected)',
          callback_data: rejectData,
        },
      ],
      [
        {
          text: '✏️ Request Changes (/resolve)',
          callback_data: resolveData,
        },
        {
          text: '🔍 Inspect Debug',
          callback_data: clampCallbackData(`inspect:${shortUuid}`),
        },
      ],
    ],
  };

  return { text, keyboard };
}

export function formatCompletionCard(
  jobUuid: string,
  company: string,
  role: string,
  archiveFilename: string,
  archiveSha256: string,
  shortCode?: string | null
): string {
  const shortUuid = escapeHtml(jobUuid.slice(0, 8));
  const idLabel = shortCode ? `<code>#${escapeHtml(shortCode)}</code> (<code>#JOB-${shortUuid}</code>)` : `<code>#JOB-${shortUuid}</code>`;
  return [
    `🎉 <b>APPLICATION SUBMITTED SUCCESSFULLY!</b>`,
    `--------------------------------------------------`,
    `<b>Ticket ID:</b> ${idLabel}`,
    `<b>Company:</b> ${escapeHtml(scrubCardSecrets(company))} | <b>Role:</b> ${escapeHtml(scrubCardSecrets(role))}`,
    `<b>Submitted At:</b> ${escapeHtml(new Date().toISOString())}`,
    ``,
    `📁 <b>Archival Record:</b>`,
    `• <b>Archive Package:</b> <code>${escapeHtml(archiveFilename)}</code>`,
    `• <b>Verified Checksum:</b> <code>${escapeHtml(archiveSha256.slice(0, 16))}...</code>`,
    ``,
    `--------------------------------------------------`,
  ].join('\n');
}

export function formatDisambiguationCard(
  jobs: ExtractedJobSection[],
  sessionToken?: string
): { text: string; keyboard: InlineKeyboardMarkup } {
  const jobList = jobs
    .map(
      (j) =>
        `${j.index}) <b>${escapeHtml(scrubCardSecrets(j.company || 'Unknown'))}</b> — ${escapeHtml(scrubCardSecrets(j.role || 'Unknown'))}${j.location ? ` (${escapeHtml(scrubCardSecrets(j.location))})` : ''}`
    )
    .join('\n');

  const firstIndex = jobs[0]?.index ?? 1;
  const text = [
    `⚠️ <b>MULTIPLE JOBS DETECTED</b>`,
    `--------------------------------------------------`,
    `This post contains ${jobs.length} distinct hiring positions:`,
    ``,
    jobList,
    ``,
    `Please reply with <code>/applyit &lt;number&gt;</code> (e.g. <code>/applyit ${firstIndex}</code>) or click below (expires in 10 minutes):`,
    `--------------------------------------------------`,
  ].join('\n');

  const buttons = jobs.slice(0, 6).map((j) => {
    const labelCompany = truncateText(j.company || 'Job', 16);
    const labelRole = truncateText(j.role || '', 15);
    const cbData = sessionToken
      ? clampCallbackData(`select_job:${sessionToken}:${j.index}`)
      : clampCallbackData(`select_job:${j.index}`);
    return {
      text: `${j.index}. ${labelCompany} (${labelRole})`,
      callback_data: cbData,
    };
  });

  const keyboardRows: InlineKeyboardMarkup['inline_keyboard'] = [];
  for (let i = 0; i < buttons.length; i += 2) {
    keyboardRows.push(buttons.slice(i, i + 2));
  }

  return { text, keyboard: { inline_keyboard: keyboardRows } };
}

export function formatApplicantStatusCard(
  jobUuid: string,
  company: string,
  role: string,
  statusLabel: string,
  detailMessage?: string
): string {
  const shortUuid = escapeHtml(jobUuid.slice(0, 8));
  return [
    `📌 <b>APPLICATION STATUS:</b> <code>#JOB-${shortUuid}</code>`,
    `<b>Target:</b> ${escapeHtml(scrubCardSecrets(company))} — ${escapeHtml(scrubCardSecrets(role))}`,
    `<b>State:</b> <code>${escapeHtml(statusLabel)}</code>`,
    detailMessage ? `<i>${escapeHtml(scrubCardSecrets(detailMessage))}</i>` : '',
  ]
    .filter(Boolean)
    .join('\n');
}

export function formatUncertainSubmissionCard(
  jobUuid: string,
  company: string,
  role: string,
  reason: string
): { text: string; keyboard: InlineKeyboardMarkup } {
  const shortUuid = jobUuid.slice(0, 8);
  const safeShort = escapeHtml(shortUuid);
  const text = [
    `🚨 <b>SUBMISSION OUTCOME UNCERTAIN:</b> <code>#JOB-${safeShort}</code>`,
    `<b>Target:</b> ${escapeHtml(scrubCardSecrets(company))} — ${escapeHtml(scrubCardSecrets(role))}`,
    `<b>Reason:</b> ${escapeHtml(truncateText(scrubCardSecrets(reason), 240))}`,
    ``,
    `⚠️ The queue is paused until an administrator verifies on the portal whether the submission went through:`,
    `• <code>/confirm_submitted #JOB-${safeShort}</code> — External application WAS submitted`,
    `• <code>/confirm_not_submitted #JOB-${safeShort}</code> — Not submitted; re-queue to resolve &amp; retry (use <code>--abort</code> to abort)`,
    `• <code>/resolve #JOB-${safeShort} &lt;instructions&gt;</code> — Provide fix/OTP guidance and retry immediately`,
  ].join('\n');

  const keyboard: InlineKeyboardMarkup = {
    inline_keyboard: [
      [
        {
          text: '✅ Confirm Submitted',
          callback_data: clampCallbackData(`confirm_submitted:${shortUuid}`),
        },
        {
          text: '🔄 Not Submitted (Retry)',
          callback_data: clampCallbackData(`confirm_not_submitted:${shortUuid}`),
        },
      ],
    ],
  };

  return { text, keyboard };
}

export function formatHumanWaitReminderCard(
  jobUuid: string,
  company: string,
  role: string,
  tier: '2h' | '6h' | '12h' | '24h',
  status: string
): string {
  const shortUuid = escapeHtml(jobUuid.slice(0, 8));
  const heading =
    tier === '24h'
      ? `⏰ <b>24H TIMEOUT — JOB AUTO-ABORTED:</b>`
      : `⏳ <b>HUMAN APPROVAL REMINDER (${tier.toUpperCase()}):</b>`;
  const actionLine =
    tier === '24h'
      ? `No administrator response within 24 hours. Job transitioned to <code>ABORTED</code> with diagnostic evidence archived.`
      : `Job remains paused in <code>${escapeHtml(status)}</code> awaiting administrator action (<code>/done #JOB-${shortUuid}</code>, <code>/resolve</code>, or <code>/rejected</code>).`;

  return [
    `${heading} <code>#JOB-${shortUuid}</code>`,
    `<b>Target:</b> ${escapeHtml(scrubCardSecrets(company))} — ${escapeHtml(scrubCardSecrets(role))}`,
    actionLine,
  ].join('\n');
}

export function formatArchiveRetryAlertCard(
  jobUuid: string,
  company: string,
  role: string,
  errorReason: string
): { text: string; keyboard: InlineKeyboardMarkup } {
  const shortUuid = jobUuid.slice(0, 8);
  const safeShort = escapeHtml(shortUuid);
  const text = [
    `💾 <b>ARCHIVE STORAGE FAILURE:</b> <code>#JOB-${safeShort}</code>`,
    `<b>Target:</b> ${escapeHtml(scrubCardSecrets(company))} — ${escapeHtml(scrubCardSecrets(role))}`,
    `<b>Error:</b> <code>${escapeHtml(truncateText(scrubCardSecrets(errorReason), 200))}</code>`,
    ``,
    `Workspace preserved. Free disk space and run <code>/retry_archive #JOB-${safeShort}</code>.`,
  ].join('\n');

  const keyboard: InlineKeyboardMarkup = {
    inline_keyboard: [
      [
        {
          text: '🔄 Retry Archive (/retry_archive)',
          callback_data: clampCallbackData(`retry_archive:${shortUuid}`),
        },
      ],
    ],
  };

  return { text, keyboard };
}
