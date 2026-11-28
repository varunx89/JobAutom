import type { InlineKeyboardMarkup } from './types.ts';
import type { ExtractedJobSection } from './parser.ts';

export function formatTicketCard(
  jobUuid: string,
  company: string,
  role: string,
  channel: string,
  queuePosition: number,
  estimatedWaitMinutes: number = 10
): string {
  const shortUuid = jobUuid.slice(0, 8);
  return [
    `<b>🎫 APPLICATION ENQUEUED</b>`,
    `--------------------------------------------------`,
    `<b>Ticket ID:</b> <code>#JOB-${shortUuid}</code>`,
    `<b>Target:</b> ${company} — ${role}`,
    `<b>Channel:</b> <code>${channel}</code>`,
    ``,
    `<b>📊 Queue Status:</b>`,
    `• <b>Position in queue:</b> #${queuePosition}`,
    `• <b>Estimated wait:</b> ~${estimatedWaitMinutes} minutes`,
    ``,
    `💡 <i>Tip: You can cancel anytime before execution starts by replying <code>/cancel #JOB-${shortUuid}</code>.</i>`,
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
  progressPercent: number
): string {
  const shortUuid = jobUuid.slice(0, 8);
  const filledBars = Math.floor(progressPercent / 10);
  const emptyBars = 10 - filledBars;
  const bar = '■'.repeat(filledBars) + '□'.repeat(emptyBars);

  return [
    `<b>⚙️ APPLICATION IN PROGRESS:</b> <code>#JOB-${shortUuid}</code>`,
    `--------------------------------------------------`,
    `<b>Company:</b> ${company} | <b>Role:</b> ${role}`,
    ``,
    `<b>Current Step:</b> [${stepNumber}/${totalSteps}] ${currentStatus}`,
    `<code>[${bar}] ${progressPercent}%</code>`,
    ``,
    `• [${stepNumber > 1 ? '✓' : '▶'}] Job Description Analyzed & Normalized`,
    `• [${stepNumber > 2 ? '✓' : stepNumber === 2 ? '▶' : ' '}] LaTeX Resume Tailored via agenticleaf`,
    `• [${stepNumber > 3 ? '✓' : stepNumber === 3 ? '▶' : ' '}] Form Fields Mapped via browser-daemon`,
    `• [${stepNumber > 4 ? '✓' : stepNumber === 4 ? '▶' : ' '}] Pre-Submission Checkpoint Verification`,
    `• [${stepNumber > 5 ? '✓' : stepNumber === 5 ? '▶' : ' '}] Final Submission & Archival`,
    ``,
    `<b>Status:</b> <i>${currentStatus}</i>`,
    `--------------------------------------------------`,
  ].join('\n');
}

export function formatSolverCard(
  jobUuid: string,
  company: string,
  role: string,
  channel: string,
  applyUrl: string | undefined,
  fieldSummary: Record<string, unknown>
): { text: string; keyboard: InlineKeyboardMarkup } {
  const shortUuid = jobUuid.slice(0, 8);
  const fieldsFormatted = Object.entries(fieldSummary)
    .map(([k, v]) => `• <b>${k}:</b> <code>${String(v)}</code>`)
    .join('\n');

  const text = [
    `================================================`,
    `📸 <b>PRE-SUBMISSION VERIFICATION:</b> <code>#JOB-${shortUuid}</code>`,
    `================================================`,
    `🏢 <b>Target:</b> ${company} — ${role}`,
    applyUrl ? `🔗 <b>Link:</b> ${applyUrl}` : '',
    `📁 <b>Channel:</b> <code>${channel}</code>`,
    ``,
    `📋 <b>AUDITED FORM VALUES:</b>`,
    fieldsFormatted || '• <i>No custom fields extracted</i>',
    ``,
    `⚠️ <b>IRREVERSIBLE ACTION CONFIRMATION:</b>`,
    `Review the attached full-page screenshot carefully.`,
    `Reply to this message with:`,
    `  👉 <code>/done #JOB-${shortUuid}</code> - To grant permission to submit`,
    `  👉 <code>/rejected #JOB-${shortUuid} [reason]</code> - To abort and discard`,
    `  👉 <code>/resolve #JOB-${shortUuid} [instructions]</code> - To modify fields`,
    `================================================`,
  ].filter(Boolean).join('\n');

  const keyboard: InlineKeyboardMarkup = {
    inline_keyboard: [
      [
        { text: '✅ Authorize Submit (/done)', callback_data: `done:${shortUuid}` },
        { text: '❌ Reject (/rejected)', callback_data: `reject:${shortUuid}` },
      ],
      [
        { text: '✏️ Request Changes (/resolve)', callback_data: `resolve:${shortUuid}` },
        { text: '🔍 Inspect Debug', callback_data: `inspect:${shortUuid}` },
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
  archiveSha256: string
): string {
  const shortUuid = jobUuid.slice(0, 8);
  return [
    `🎉 <b>APPLICATION SUBMITTED SUCCESSFULLY!</b>`,
    `--------------------------------------------------`,
    `<b>Ticket ID:</b> <code>#JOB-${shortUuid}</code>`,
    `<b>Company:</b> ${company} | <b>Role:</b> ${role}`,
    `<b>Submitted At:</b> ${new Date().toISOString()}`,
    ``,
    `📁 <b>Archival Record:</b>`,
    `• <b>Archive Package:</b> <code>${archiveFilename}</code>`,
    `• <b>Verified Checksum:</b> <code>${archiveSha256.slice(0, 16)}...</code>`,
    ``,
    `--------------------------------------------------`,
  ].join('\n');
}

export function formatDisambiguationCard(
  jobs: ExtractedJobSection[]
): { text: string; keyboard: InlineKeyboardMarkup } {
  const jobList = jobs
    .map((j) => `${j.index}) <b>${j.company}</b> — ${j.role}${j.location ? ` (${j.location})` : ''}`)
    .join('\n');

  const text = [
    `⚠️ <b>MULTIPLE JOBS DETECTED</b>`,
    `--------------------------------------------------`,
    `This post contains ${jobs.length} distinct hiring positions:`,
    ``,
    jobList,
    ``,
    `Please reply with <code>/applyit &lt;number&gt;</code> (e.g. <code>/applyit ${jobs[0].index}</code>) or click below:`,
    `--------------------------------------------------`,
  ].join('\n');

  const buttons = jobs.slice(0, 6).map((j) => ({
    text: `${j.index}. ${j.company} (${j.role.slice(0, 15)})`,
    callback_data: `select_job:${j.index}`,
  }));

  // Chunk buttons into rows of 2
  const keyboardRows: InlineKeyboardMarkup['inline_keyboard'] = [];
  for (let i = 0; i < buttons.length; i += 2) {
    keyboardRows.push(buttons.slice(i, i + 2));
  }

  return { text, keyboard: { inline_keyboard: keyboardRows } };
}
