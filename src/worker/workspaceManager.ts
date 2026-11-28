import fs from 'node:fs';
import path from 'node:path';
import type { CanonicalJobPosting, CandidateMasterProfile, UserInstructions } from '../config/schemas.ts';

export interface WorkspacePaths {
  workspaceDir: string;
  inputDir: string;
  workingDir: string;
  artifactsDir: string;
  logsDir: string;
  jobMetadataPath: string;
  rawJobPostPath: string;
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
  jdMarkdownPath: string;
}

export class WorkspaceManager {
  private workspaceRoot: string;

  constructor(workspaceRoot: string) {
    this.workspaceRoot = workspaceRoot;
  }

  getWorkspacePaths(jobUuid: string): WorkspacePaths {
    const ws = path.join(this.workspaceRoot, jobUuid);
    const inputDir = path.join(ws, 'input');
    const workingDir = path.join(ws, 'working');
    const artifactsDir = path.join(ws, 'artifacts');
    const logsDir = path.join(ws, 'logs');

    return {
      workspaceDir: ws,
      inputDir,
      workingDir,
      artifactsDir,
      logsDir,
      jobMetadataPath: path.join(inputDir, 'job_metadata.json'),
      rawJobPostPath: path.join(inputDir, 'raw_job_post.txt'),
      candidateProfilePath: path.join(inputDir, 'candidate_profile.json'),
      userInstructionsPath: path.join(inputDir, 'user_instructions.md'),
      systemPromptPath: path.join(ws, 'system_prompt.md'),
      stdoutLogPath: path.join(logsDir, 'agy_stdout.log'),
      stderrLogPath: path.join(logsDir, 'agy_stderr.log'),
      eventStreamLogPath: path.join(logsDir, 'event_stream.jsonl'),
      resumeTexPath: path.join(workingDir, 'resume.tex'),
      resumePdfPath: path.join(workingDir, 'resume.pdf'),
      verificationScreenshotPath: path.join(artifactsDir, 'verification_fullpage.png'),
      submissionReceiptPath: path.join(artifactsDir, 'submission_receipt.png'),
      preSubmissionSummaryPath: path.join(artifactsDir, 'pre_submission_summary.json'),
      jdMarkdownPath: path.join(artifactsDir, 'JD.md'),
    };
  }

  /**
   * Initializes clean directory tree and stages input files.
   */
  provisionWorkspace(
    jobUuid: string,
    jobPosting: CanonicalJobPosting,
    rawJobText: string,
    candidateProfile: CandidateMasterProfile,
    instructions: UserInstructions,
    stagedAttachmentPath?: string
  ): WorkspacePaths {
    const paths = this.getWorkspacePaths(jobUuid);

    // Create directories
    for (const dir of [paths.inputDir, paths.workingDir, paths.artifactsDir, paths.logsDir]) {
      if (!fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      }
    }

    // Write input files
    fs.writeFileSync(paths.jobMetadataPath, JSON.stringify(jobPosting, null, 2), { mode: 0o600 });
    fs.writeFileSync(paths.rawJobPostPath, rawJobText, { mode: 0o600 });
    fs.writeFileSync(paths.candidateProfilePath, JSON.stringify(candidateProfile, null, 2), { mode: 0o600 });
    fs.writeFileSync(
      paths.userInstructionsPath,
      `# User Custom Instructions\n\n${instructions.custom_notes || 'None provided.'}\n`,
      { mode: 0o600 }
    );

    // If an attachment was staged, link or copy it
    if (stagedAttachmentPath && fs.existsSync(stagedAttachmentPath)) {
      const ext = path.extname(stagedAttachmentPath).toLowerCase();
      if (ext === '.pdf') {
        fs.copyFileSync(stagedAttachmentPath, paths.resumePdfPath);
      }
    }

    return paths;
  }

  /**
   * Prunes workspace directory after archive verification.
   */
  cleanupWorkspace(jobUuid: string): void {
    const ws = path.join(this.workspaceRoot, jobUuid);
    if (fs.existsSync(ws)) {
      fs.rmSync(ws, { recursive: true, force: true });
    }
  }
}
