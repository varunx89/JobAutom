import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildZipBuffer } from '../../src/archiver/zipPackager.ts';
import type { CanonicalJobPosting, CandidateMasterProfile } from '../../src/config/schemas.ts';
import { WorkspaceManager } from '../../src/worker/workspaceManager.ts';

function makeFixtureData(): { job: CanonicalJobPosting; profile: CandidateMasterProfile } {
  const job: CanonicalJobPosting = {
    job_uuid: 'ws-test-uuid-1234',
    company_name: 'Deccan Robotics',
    role_title: 'Backend Engineer',
    channel_type: 'GOOGLE_FORM',
    application_target: { web_url: 'https://docs.google.com/forms/d/e/test/viewform' },
    provenance: {
      telegram_chat_id: -1001,
      telegram_message_id: 50,
      captured_at: new Date().toISOString(),
      forward_origin: 'Channel: JobsIndia',
    },
  };
  const profile: CandidateMasterProfile = {
    factual_identity: {
      full_legal_name: 'Aarav Kulkarni',
      first_name: 'Aarav',
      last_name: 'Kulkarni',
      citizenship: 'Indian',
    },
    contact: {
      primary_email: 'aarav.test@example.invalid',
      phone_number: '+919000000001',
      current_city: 'Pune',
      country: 'India',
    },
    factual_education: [
      {
        institution: 'Pune Institute of Technology',
        degree: 'B.Tech',
        field_of_study: 'CS',
        graduation_year: 2025,
      },
    ],
    factual_experience: [],
    skills: { primary_technical: ['TypeScript', 'Node.js'] },
    default_resume: 'swe/baseline.pdf',
  };
  return { job, profile };
}

test('WorkspaceManager: Provisions .agy/, read-only input/ (0555/0444), writable artifacts/JD.md, LATEX_ZIP extraction, retry & cleanup', () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'jobautom-ws-test-'));
  try {
    const wsRoot = path.join(tmpRoot, 'workspaces');
    const resumesDir = path.join(tmpRoot, 'master_resumes');
    fs.mkdirSync(path.join(resumesDir, 'swe'), { recursive: true });
    fs.writeFileSync(path.join(resumesDir, 'swe', 'baseline.pdf'), '%PDF-1.4\n%%EOF\n');

    const zipPath = path.join(tmpRoot, 'resume_src.zip');
    const zipEntries = new Map<string, Buffer>();
    zipEntries.set('main.tex', Buffer.from('\\documentclass{article}\\begin{document}Test\\end{document}'));
    zipEntries.set('macros.sty', Buffer.from('% helper style'));
    fs.writeFileSync(zipPath, buildZipBuffer(zipEntries));

    const { job, profile } = makeFixtureData();
    const wm = new WorkspaceManager(wsRoot);

    const paths = wm.provisionWorkspace(
      job.job_uuid,
      job,
      'Original JD text here',
      profile,
      { job_uuid: job.job_uuid, custom_notes: 'Keep it concise' },
      zipPath,
      resumesDir
    );

    // Directory layout checks
    assert.ok(fs.existsSync(paths.agyDir));
    assert.ok(fs.existsSync(paths.inputJdPath));
    assert.ok(fs.existsSync(paths.itemContentPath));
    assert.ok(fs.existsSync(paths.remarksPath));
    assert.ok(fs.existsSync(paths.jobMetadataPath));
    assert.ok(fs.existsSync(paths.candidateProfilePath));
    assert.ok(fs.existsSync(path.join(paths.attachmentsDir, 'resume_src.zip')));

    // Extracted LaTeX ZIP inside working/
    assert.ok(fs.existsSync(path.join(paths.workingDir, 'main.tex')));
    assert.ok(fs.existsSync(path.join(paths.workingDir, 'macros.sty')));

    // Writable artifacts/JD.md path (not inside read-only input/)
    assert.equal(paths.jdMarkdownPath, path.join(paths.artifactsDir, 'JD.md'));
    fs.writeFileSync(paths.jdMarkdownPath, '# Normalized JD\n');
    assert.ok(fs.existsSync(paths.jdMarkdownPath));

    // Read-only permissions on input/ and files inside (when running as non-root)
    if (process.getuid && process.getuid() !== 0) {
      assert.equal(fs.statSync(paths.inputDir).mode & 0o777, 0o555);
      assert.equal(fs.statSync(paths.attachmentsDir).mode & 0o777, 0o555);
      assert.equal(fs.statSync(paths.inputJdPath).mode & 0o777, 0o444);
      assert.throws(() => fs.writeFileSync(path.join(paths.inputDir, 'hack.txt'), 'nope'), /EACCES|EPERM/);
    }

    // Retry re-provisioning MUST succeed without EACCES
    const pathsRetry = wm.provisionWorkspace(
      job.job_uuid,
      job,
      'Retried JD text',
      profile,
      { job_uuid: job.job_uuid, custom_notes: 'Attempt 2' },
      undefined,
      resumesDir
    );
    assert.equal(fs.readFileSync(pathsRetry.inputJdPath, 'utf8'), 'Retried JD text');
    // Baseline resume seeded into working/resume.pdf when no attachment staged on retry
    assert.ok(fs.existsSync(pathsRetry.resumePdfPath));

    // Cleanup removes locked input/ cleanly
    wm.cleanupWorkspace(job.job_uuid);
    assert.equal(fs.existsSync(paths.workspaceDir), false);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});
