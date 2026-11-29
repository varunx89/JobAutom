import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import type {
  AgySessionAdapter,
  AgySessionConfig,
  AgySessionInstance,
  SubmissionBoundaryMode,
} from './types.ts';

function makePngChunk(type: string, data: Buffer): Buffer {
  const typeBuf = Buffer.from(type, 'ascii');
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const crc = zlib.crc32(Buffer.concat([typeBuf, data])) >>> 0;
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc, 0);
  return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
}

function buildMinimalValidPng(): Buffer {
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(1, 0);
  ihdr.writeUInt32BE(1, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  const idat = zlib.deflateSync(Buffer.from([0x00, 0x22, 0x66, 0xcc, 0xff]));
  return Buffer.concat([
    signature,
    makePngChunk('IHDR', ihdr),
    makePngChunk('IDAT', idat),
    makePngChunk('IEND', Buffer.alloc(0)),
  ]);
}

function buildPreSubmissionSummaryFromWorkspace(workspaceDir: string): Record<string, unknown> {
  const profilePath = path.join(workspaceDir, 'input', 'candidate_profile.json');
  if (fs.existsSync(profilePath)) {
    try {
      const p = JSON.parse(fs.readFileSync(profilePath, 'utf8'));
      const summary: Record<string, unknown> = {
        full_legal_name: p?.factual_identity?.full_legal_name,
        email: p?.contact?.primary_email,
        phone_number: p?.contact?.phone_number,
        degree: p?.factual_education?.[0]?.degree,
        graduation_year: p?.factual_education?.[0]?.graduation_year,
        recent_company: p?.factual_experience?.[0]?.company,
        resume_uploaded: true,
      };
      return summary;
    } catch {
      // Fallback below
    }
  }
  return {
    'Full Name': '[candidate name from profile]',
    'Application URL': '[target URL from job posting]',
    'Resume Uploaded': true,
    'Fields Mapped': 5,
  };
}

/**
 * Deterministic test double adapter for antigravity-cli.
 * Emulates the agent execution stream, progress milestones, checkpoint pause,
 * and completion or error scenarios without requiring an external binary.
 *
 * IMPORTANT: Declared as 'unrestricted_agent' so strictSubmissionBoundary=true
 * fails closed unless explicitly disabled in test configurations.
 */
export class FakeAgyAdapter implements AgySessionAdapter {
  readonly submissionBoundaryMode: SubmissionBoundaryMode = 'unrestricted_agent';

  public scenario:
    | 'SUCCESS_WITH_CHECKPOINT'
    | 'FATAL_ERROR'
    | 'TIMEOUT_HANG'
    | 'IMMEDIATE_COMPLETE'
    | 'SUBMIT_CRASH' = 'SUCCESS_WITH_CHECKPOINT';

  public lastSpawnedInstance?: AgySessionInstance;
  public checkpointDelayMs: number = 50;

  async spawnSession(config: AgySessionConfig): Promise<AgySessionInstance> {
    const events = new EventEmitter();
    let alive = true;
    const sessionId = `fake-session-${Date.now()}`;

    let sessionNonce = config.environment?.['JOBAUTOM_SESSION_NONCE'] || 'TEST_NONCE';
    if (!config.environment?.['JOBAUTOM_SESSION_NONCE'] && config.promptFilePath) {
      try {
        const promptText = fs.readFileSync(config.promptFilePath, 'utf8');
        const m1 = promptText.match(/\[JOB_EVENT:([A-Za-z0-9_-]+)\]/);
        const m2 = promptText.match(/^Session Nonce:\s*([A-Za-z0-9_-]+)/m);
        if (m1) sessionNonce = m1[1];
        else if (m2) sessionNonce = m2[1];
      } catch {
        // Fallback to default nonce
      }
    }

    const formatLine = (marker: string) => `[JOB_EVENT:${sessionNonce}] ${marker}\n`;
    const scenario = this.scenario;

    const instance: AgySessionInstance = {
      sessionId,
      pid: undefined, // Never expose process.pid so process-tree kills never target the test runner
      submissionBoundaryMode: 'unrestricted_agent',
      get isAlive() {
        return alive;
      },
      events,
      async sendInput(input: string) {
        if (!alive) {
          throw new Error('FakeAgyAdapter: cannot send input, session is not alive');
        }
        if (input.startsWith('APPROVE_SUBMISSION:')) {
          if (scenario === 'SUBMIT_CRASH') {
            alive = false;
            events.emit('exit', 137, 'SIGKILL');
            return;
          }

          events.emit('stdout', Buffer.from('Executing authorized form submit click via CDP...\n'));
          events.emit('stdout', Buffer.from('Submission receipt confirmed on target page.\n'));

          const artifactsDir = path.join(config.workspaceDir, 'artifacts');
          if (!fs.existsSync(artifactsDir)) {
            fs.mkdirSync(artifactsDir, { recursive: true });
          }
          fs.writeFileSync(
            path.join(artifactsDir, 'submission_receipt.png'),
            buildMinimalValidPng()
          );

          events.emit('stdout', Buffer.from(formatLine('[[JOB_COMPLETED_SUCCESSFULLY]]')));
          alive = false;
          events.emit('exit', 0, null);
        } else if (input.startsWith('REJECT') || input.includes('/rejected')) {
          events.emit('stdout', Buffer.from('Session rejected by administrator.\n'));
          alive = false;
          events.emit('exit', 1, null);
        }
      },
      async terminate(_signal: string = 'SIGTERM') {
        if (!alive) return;
        alive = false;
        events.emit('exit', 130, null);
      },
    };

    this.lastSpawnedInstance = instance;

    setTimeout(() => {
      if (!alive) return;

      events.emit('stdout', Buffer.from('Initializing JobAutom Agent session...\n'));
      events.emit(
        'stdout',
        Buffer.from(formatLine('[[JOB_PROGRESS: Analyzing job description and company background]]'))
      );

      const artifactsDir = path.join(config.workspaceDir, 'artifacts');
      if (!fs.existsSync(artifactsDir)) {
        fs.mkdirSync(artifactsDir, { recursive: true });
      }

      fs.writeFileSync(
        path.join(artifactsDir, 'JD.md'),
        '# Normalized Job Description\n\nSee input/JD.md for original job posting.\n'
      );

      if (scenario === 'FATAL_ERROR') {
        events.emit('stderr', Buffer.from('Fatal: unretryable agent error\n'));
        events.emit('stdout', Buffer.from(formatLine('[[FATAL_ERROR: Unretryable parser crash]]')));
        alive = false;
        events.emit('exit', 1, null);
        return;
      }

      if (scenario === 'TIMEOUT_HANG') {
        return;
      }

      if (scenario === 'IMMEDIATE_COMPLETE') {
        events.emit('stdout', Buffer.from(formatLine('[[JOB_COMPLETED_SUCCESSFULLY]]')));
        alive = false;
        events.emit('exit', 0, null);
        return;
      }

      events.emit(
        'stdout',
        Buffer.from(formatLine('[[JOB_PROGRESS: Tailoring resume via agenticleaf]]'))
      );

      const workingDir = path.join(config.workspaceDir, 'working');
      if (!fs.existsSync(workingDir)) {
        fs.mkdirSync(workingDir, { recursive: true });
      }
      fs.writeFileSync(
        path.join(workingDir, 'resume.pdf'),
        Buffer.from('%PDF-1.4\n1 0 obj\n<< /Type /Catalog >>\nendobj\n%%EOF\n')
      );

      events.emit(
        'stdout',
        Buffer.from(formatLine('[[JOB_PROGRESS: Mapping form fields via browser-daemon]]'))
      );

      const summaryJson = buildPreSubmissionSummaryFromWorkspace(config.workspaceDir);
      fs.writeFileSync(
        path.join(artifactsDir, 'pre_submission_summary.json'),
        JSON.stringify(summaryJson, null, 2)
      );
      fs.writeFileSync(
        path.join(artifactsDir, 'verification_fullpage.png'),
        buildMinimalValidPng()
      );

      events.emit('stdout', Buffer.from('Form fields mapped successfully. Capturing fullpage screenshot.\n'));
      events.emit('stdout', Buffer.from(formatLine('[[JOB_CHECKPOINT_VERIFICATION_REQUIRED]]')));
    }, this.checkpointDelayMs);

    return instance;
  }

  async terminateSession(instance: AgySessionInstance, signal?: string): Promise<void> {
    await instance.terminate(signal);
  }
}
