import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import type { CanonicalJobPosting, CandidateMasterProfile, UserInstructions } from '../config/schemas.ts';
import { resolveRoleOverride } from '../domain/candidate.ts';
import { inspectZipBuffer } from '../telegram/attachmentVault.ts';

export interface WorkspacePaths {
  workspaceDir: string;
  agyDir: string;
  inputDir: string;
  workingDir: string;
  artifactsDir: string;
  logsDir: string;
  jobMetadataPath: string;
  rawJobPostPath: string;
  inputJdPath: string;
  itemContentPath: string;
  candidateProfilePath: string;
  userInstructionsPath: string;
  systemPromptPath: string;
  stdoutLogPath: string;
  stderrLogPath: string;
  eventStreamLogPath: string;
  resumeTexPath: string;
  resumePdfPath: string;
  verificationScreenshotPath: string;
  submissionReceiptPath: string;
  preSubmissionSummaryPath: string;
  emailDraftPath: string;
  emailBodyPath: string;
  emailSentReceiptPath: string;
  jdMarkdownPath: string;
  remarksPath: string;
  attachmentsDir: string;
}

const EXTRACTABLE_LATEX_EXTENSIONS = new Set([
  '.tex',
  '.cls',
  '.sty',
  '.bib',
  '.bst',
  '.cfg',
  '.def',
  '.txt',
  '.md',
  '.png',
  '.jpg',
  '.jpeg',
  '.pdf',
]);

function unlockTreeForWrite(dirPath: string): void {
  if (!fs.existsSync(dirPath)) return;
  try {
    fs.chmodSync(dirPath, 0o700);
  } catch {
    // ignore
  }
  for (const entry of fs.readdirSync(dirPath, { withFileTypes: true })) {
    const full = path.join(dirPath, entry.name);
    try {
      if (entry.isDirectory()) {
        unlockTreeForWrite(full);
      } else {
        fs.chmodSync(full, 0o600);
      }
    } catch {
      // best-effort
    }
  }
}

function findEocdOffset(buf: Buffer): number {
  const minOffset = Math.max(0, buf.length - 65557);
  for (let i = buf.length - 22; i >= minOffset; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      const commentLen = buf.readUInt16LE(i + 20);
      if (i + 22 + commentLen === buf.length) return i;
    }
  }
  return -1;
}

/**
 * Safely extracts validated ZIP entries into `destDir` using Central Directory offsets,
 * rejecting any path traversal, symlink, or unexpected extension.
 */
function safeExtractZipToDir(zipBuf: Buffer, destDir: string): string[] {
  const inspection = inspectZipBuffer(zipBuf);
  if (!inspection.safe) {
    throw new Error(`Unsafe LaTeX ZIP attachment rejected: ${inspection.errors.join('; ')}`);
  }

  const eocdOffset = findEocdOffset(zipBuf);
  if (eocdOffset === -1) {
    throw new Error('Unsafe LaTeX ZIP attachment rejected: missing EOCD');
  }

  const totalEntries = zipBuf.readUInt16LE(eocdOffset + 10);
  const cdSize = zipBuf.readUInt32LE(eocdOffset + 12);
  const cdOffset = zipBuf.readUInt32LE(eocdOffset + 16);
  const resolvedRoot = path.resolve(destDir);
  const extractedFiles: string[] = [];

  let cdPos = cdOffset;
  for (let idx = 0; idx < totalEntries; idx++) {
    if (cdPos + 46 > cdOffset + cdSize || zipBuf.readUInt32LE(cdPos) !== 0x02014b50) {
      throw new Error('Corrupt ZIP Central Directory header during extraction');
    }

    const method = zipBuf.readUInt16LE(cdPos + 10);
    const cdCompSize = zipBuf.readUInt32LE(cdPos + 20);
    const nameLen = zipBuf.readUInt16LE(cdPos + 28);
    const extraLen = zipBuf.readUInt16LE(cdPos + 30);
    const commentLen = zipBuf.readUInt16LE(cdPos + 32);
    const localOffset = zipBuf.readUInt32LE(cdPos + 42);

    const fileName = zipBuf.subarray(cdPos + 46, cdPos + 46 + nameLen).toString('utf8');
    cdPos += 46 + nameLen + extraLen + commentLen;

    if (fileName.endsWith('/')) continue;

    const ext = path.extname(fileName).toLowerCase();
    if (ext && !EXTRACTABLE_LATEX_EXTENSIONS.has(ext)) {
      continue;
    }

    const targetPath = path.resolve(resolvedRoot, fileName);
    if (!targetPath.startsWith(resolvedRoot + path.sep)) {
      throw new Error(`Path traversal detected during ZIP extraction: ${fileName}`);
    }

    const localNameLen = zipBuf.readUInt16LE(localOffset + 26);
    const localExtraLen = zipBuf.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + localNameLen + localExtraLen;
    const compressedSlice = zipBuf.subarray(dataStart, dataStart + cdCompSize);

    const content =
      method === 0
        ? Buffer.from(compressedSlice)
        : zlib.inflateRawSync(compressedSlice);

    fs.mkdirSync(path.dirname(targetPath), { recursive: true, mode: 0o700 });
    fs.writeFileSync(targetPath, content, { mode: 0o600 });
    extractedFiles.push(targetPath);
  }

  return extractedFiles;
}

export class WorkspaceManager {
  private workspaceRoot: string;

  constructor(workspaceRoot: string) {
    this.workspaceRoot = workspaceRoot;
  }

  getWorkspacePaths(jobUuid: string): WorkspacePaths {
    const ws = path.join(this.workspaceRoot, jobUuid);
    const agyDir = path.join(ws, '.agy');
    const inputDir = path.join(ws, 'input');
    const workingDir = path.join(ws, 'working');
    const artifactsDir = path.join(ws, 'artifacts');
    const logsDir = path.join(ws, 'logs');

    return {
      workspaceDir: ws,
      agyDir,
      inputDir,
      workingDir,
      artifactsDir,
      logsDir,
      jobMetadataPath: path.join(inputDir, 'job_metadata.json'),
      rawJobPostPath: path.join(inputDir, 'JD.md'),
      inputJdPath: path.join(inputDir, 'JD.md'),
      itemContentPath: path.join(inputDir, 'Item_content.md'),
      candidateProfilePath: path.join(inputDir, 'candidate_profile.json'),
      userInstructionsPath: path.join(inputDir, 'Remarks.md'),
      systemPromptPath: path.join(ws, 'system_prompt.md'),
      stdoutLogPath: path.join(logsDir, 'agy_stdout.log'),
      stderrLogPath: path.join(logsDir, 'agy_stderr.log'),
      eventStreamLogPath: path.join(logsDir, 'event_trace.jsonl'),
      resumeTexPath: path.join(workingDir, 'resume.tex'),
      resumePdfPath: path.join(workingDir, 'resume.pdf'),
      verificationScreenshotPath: path.join(artifactsDir, 'verification_fullpage.png'),
      submissionReceiptPath: path.join(artifactsDir, 'submission_receipt.png'),
      preSubmissionSummaryPath: path.join(artifactsDir, 'pre_submission_summary.json'),
      emailDraftPath: path.join(artifactsDir, 'email_draft.json'),
      emailBodyPath: path.join(artifactsDir, 'email_body.md'),
      emailSentReceiptPath: path.join(artifactsDir, 'email_sent_receipt.json'),
      // Writable normalized JD output resides in artifacts/JD.md (input/JD.md is read-only)
      jdMarkdownPath: path.join(artifactsDir, 'JD.md'),
      remarksPath: path.join(inputDir, 'Remarks.md'),
      attachmentsDir: path.join(inputDir, 'attachments'),
    };
  }

  /**
   * Initializes directory tree and stages read-only input files + writable working/artifacts/logs/.
   * Unlocks any prior read-only `input/` tree before re-provisioning on job retries.
   * Locks `input/` and `input/attachments/` to 0555 and contained files to 0444.
   */
  provisionWorkspace(
    jobUuid: string,
    jobPosting: CanonicalJobPosting,
    rawJobText: string,
    candidateProfile: CandidateMasterProfile,
    instructions: UserInstructions,
    stagedAttachmentPath?: string,
    resumesDir?: string
  ): WorkspacePaths {
    const paths = this.getWorkspacePaths(jobUuid);

    // Ensure retry re-provisioning never hits EACCES on previously locked input/
    if (fs.existsSync(paths.workspaceDir)) {
      try {
        fs.chmodSync(paths.workspaceDir, 0o700);
      } catch {
        // ignore
      }
      unlockTreeForWrite(paths.inputDir);
    }

    for (const dir of [paths.agyDir, paths.workingDir, paths.artifactsDir, paths.logsDir]) {
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    }

    fs.mkdirSync(paths.inputDir, { recursive: true, mode: 0o700 });
    fs.mkdirSync(paths.attachmentsDir, { recursive: true, mode: 0o700 });

    fs.writeFileSync(paths.jobMetadataPath, JSON.stringify(jobPosting, null, 2), { mode: 0o600 });
    fs.writeFileSync(paths.inputJdPath, rawJobText, { mode: 0o600 });
    fs.writeFileSync(paths.candidateProfilePath, JSON.stringify(candidateProfile, null, 2), { mode: 0o600 });

    const roleOverride = resolveRoleOverride(candidateProfile, jobPosting.role_title);
    const itemContentLines = [
      `# Item Content`,
      ``,
      `- **Job UUID:** ${jobPosting.job_uuid}`,
      `- **Company:** ${jobPosting.company_name}`,
      `- **Role:** ${jobPosting.role_title}`,
      `- **Channel Type:** ${jobPosting.channel_type}`,
      `- **Application Web URL:** ${jobPosting.application_target.web_url ?? 'N/A'}`,
      `- **Application Email:** ${jobPosting.application_target.email_target?.to_address ?? 'N/A'}`,
      `- **Application Email CC:** ${(jobPosting.application_target.email_target?.cc_addresses ?? []).join(', ') || 'N/A'}`,
      `- **Required Email Subject:** ${jobPosting.application_target.email_target?.required_subject ?? 'N/A'}`,
      `- **Location:** ${jobPosting.location?.city ?? 'N/A'} (${jobPosting.location?.workplace_type ?? 'UNKNOWN'})`,
      `- **Compensation:** ${jobPosting.compensation?.raw_text ?? 'N/A'}`,
      `- **Skills Required:** ${(jobPosting.skills_required ?? []).join(', ') || 'N/A'}`,
      `- **Forward Origin:** ${jobPosting.provenance?.forward_origin ?? 'Direct / Non-forwarded'}`,
      `- **Source Chat/Message:** ${jobPosting.provenance?.telegram_chat_id}:${jobPosting.provenance?.telegram_message_id}`,
      ``,
      `## Candidate Summary`,
      `- **Legal Name:** ${candidateProfile.factual_identity.full_legal_name}`,
      `- **Primary Email:** ${candidateProfile.contact.primary_email}`,
      `- **Phone:** ${candidateProfile.contact.phone_number}`,
      `- **Matched Role Override:** ${roleOverride ? JSON.stringify(roleOverride) : 'None'}`,
    ];
    fs.writeFileSync(paths.itemContentPath, itemContentLines.join('\n') + '\n', { mode: 0o600 });

    const remarksLines = [
      `# Remarks & Custom Instructions`,
      ``,
      `## Custom Notes`,
      instructions.custom_notes ? instructions.custom_notes : 'None provided.',
      ``,
      `## Directives & Overrides`,
      `- **Template Override:** ${instructions.template_override ?? roleOverride?.preferred_template ?? 'Default'}`,
      `- **Model Tier:** ${instructions.model_tier ?? 'inherit'}`,
      `- **Forward Origin:** ${jobPosting.provenance?.forward_origin ?? 'None'}`,
      `- **Batch Eligibility:** ${(jobPosting.batch_eligibility ?? []).join(', ') || 'Unspecified'}`,
      ``,
      `## Eligibility Note Policy`,
      `Never alter factual identity, education, or experience in candidate_profile.json. Document any gaps in artifacts/Remarks.md.`,
    ];
    fs.writeFileSync(paths.remarksPath, remarksLines.join('\n') + '\n', { mode: 0o600 });

    let stagedResumeIntoWorking = false;

    if (stagedAttachmentPath && fs.existsSync(stagedAttachmentPath)) {
      const ext = path.extname(stagedAttachmentPath).toLowerCase();
      const basename = path.basename(stagedAttachmentPath);
      const attachDest = path.join(paths.attachmentsDir, basename);
      fs.copyFileSync(stagedAttachmentPath, attachDest);
      fs.chmodSync(attachDest, 0o444);

      if (ext === '.pdf') {
        fs.copyFileSync(stagedAttachmentPath, paths.resumePdfPath);
        stagedResumeIntoWorking = true;
      } else if (ext === '.zip') {
        const zipBuf = fs.readFileSync(stagedAttachmentPath);
        const extracted = safeExtractZipToDir(zipBuf, paths.workingDir);
        if (extracted.length > 0) {
          stagedResumeIntoWorking = true;
        }
      }
    }

    // Seed baseline resume from resumesDir if no attachment was staged
    if (!stagedResumeIntoWorking && resumesDir) {
      const preferredRel = roleOverride?.default_resume ?? candidateProfile.default_resume;
      if (preferredRel && typeof preferredRel === 'string') {
        const resolvedBaseDir = path.resolve(resumesDir);
        const candidateResumePath = path.resolve(resolvedBaseDir, preferredRel);
        if (
          candidateResumePath.startsWith(resolvedBaseDir + path.sep) &&
          fs.existsSync(candidateResumePath) &&
          fs.statSync(candidateResumePath).isFile()
        ) {
          const ext = path.extname(candidateResumePath).toLowerCase();
          if (ext === '.pdf') {
            fs.copyFileSync(candidateResumePath, paths.resumePdfPath);
          } else if (ext === '.tex') {
            fs.copyFileSync(candidateResumePath, paths.resumeTexPath);
          } else if (ext === '.zip') {
            safeExtractZipToDir(fs.readFileSync(candidateResumePath), paths.workingDir);
          }
        }
      }
    }

    // Lock input/ files (0444) and directories (0555) read-only
    for (const entry of fs.readdirSync(paths.inputDir, { withFileTypes: true })) {
      if (entry.isFile()) {
        fs.chmodSync(path.join(paths.inputDir, entry.name), 0o444);
      }
    }
    for (const entry of fs.readdirSync(paths.attachmentsDir, { withFileTypes: true })) {
      if (entry.isFile()) {
        fs.chmodSync(path.join(paths.attachmentsDir, entry.name), 0o444);
      }
    }
    fs.chmodSync(paths.attachmentsDir, 0o555);
    fs.chmodSync(paths.inputDir, 0o555);

    return paths;
  }

  /**
   * Prunes workspace directory after verified archival or aborted evidence packaging.
   * Restores write permissions recursively first so locked input/ removes cleanly.
   */
  cleanupWorkspace(jobUuid: string): void {
    const ws = path.join(this.workspaceRoot, jobUuid);
    if (fs.existsSync(ws)) {
      unlockTreeForWrite(ws);
      fs.rmSync(ws, { recursive: true, force: true });
    }
  }
}
