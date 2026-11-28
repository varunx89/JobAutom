import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import type { AgySessionAdapter, AgySessionConfig, AgySessionInstance } from './types.ts';

/**
 * Deterministic test double adapter for antigravity-cli.
 * Emulates the agent execution stream, progress milestones, checkpoint pause,
 * and completion or error scenarios without requiring an external binary.
 */
export class FakeAgyAdapter implements AgySessionAdapter {
  public scenario: 'SUCCESS_WITH_CHECKPOINT' | 'FATAL_ERROR' | 'TIMEOUT_HANG' | 'SYNTAX_REPAIR_SUCCESS' = 'SUCCESS_WITH_CHECKPOINT';
  public lastSpawnedInstance?: AgySessionInstance;

  async spawnSession(config: AgySessionConfig): Promise<AgySessionInstance> {
    const events = new EventEmitter();
    let alive = true;
    const sessionId = `fake-session-${Date.now()}`;

    const instance: AgySessionInstance = {
      sessionId,
      pid: 12345,
      get isAlive() {
        return alive;
      },
      events,
      async sendInput(input: string) {
        if (!alive) return;
        if (input.includes('APPROVE_SUBMISSION') || input.includes('/done')) {
          // Simulate final submit step
          events.emit('stdout', 'Executing authorized form submit click via CDP...\n');
          events.emit('stdout', 'Submission receipt confirmed on target page.\n');

          // Write mock submission receipt screenshot
          const receiptPath = path.join(config.workspaceDir, 'artifacts', 'submission_receipt.png');
          fs.writeFileSync(receiptPath, Buffer.from('FAKE_PNG_RECEIPT'));

          events.emit('stdout', '[[JOB_COMPLETED_SUCCESSFULLY]]\n');
          alive = false;
          events.emit('exit', 0);
        } else if (input.includes('REJECT') || input.includes('/rejected')) {
          events.emit('stdout', 'Session rejected by administrator.\n');
          alive = false;
          events.emit('exit', 1);
        }
      },
      async terminate(signal: string = 'SIGTERM') {
        alive = false;
        events.emit('exit', 130);
      },
    };

    this.lastSpawnedInstance = instance;

    // Run simulated steps asynchronously
    setTimeout(async () => {
      if (!alive) return;

      events.emit('stdout', 'Initializing JobAutom Agent session...\n');
      events.emit('stdout', '[[JOB_PROGRESS: Analyzing job description and company background]]\n');

      // Create artifacts directory
      const artifactsDir = path.join(config.workspaceDir, 'artifacts');
      if (!fs.existsSync(artifactsDir)) {
        fs.mkdirSync(artifactsDir, { recursive: true });
      }

      // Write mock JD.md
      fs.writeFileSync(path.join(artifactsDir, 'JD.md'), '# Normalized Job Description\nRole: Data Analyst\n');

      if (this.scenario === 'FATAL_ERROR') {
        events.emit('stderr', 'Fatal: Host resource exhausted or unretryable error\n');
        events.emit('stdout', '[[FATAL_ERROR: Unretryable parser crash]]\n');
        alive = false;
        events.emit('exit', 1);
        return;
      }

      if (this.scenario === 'TIMEOUT_HANG') {
        // Intentionally hang without emitting checkpoint
        return;
      }

      events.emit('stdout', '[[JOB_PROGRESS: Tailoring LaTeX resume via agenticleaf]]\n');

      // Write mock working resume.pdf
      const workingDir = path.join(config.workspaceDir, 'working');
      if (!fs.existsSync(workingDir)) {
        fs.mkdirSync(workingDir, { recursive: true });
      }
      fs.writeFileSync(path.join(workingDir, 'resume.pdf'), Buffer.from('%PDF-1.4 Mock Tailored Resume'));

      events.emit('stdout', '[[JOB_PROGRESS: Mapping form fields via browser-daemon]]\n');

      // Write pre-submission artifacts
      const summaryJson = {
        'Full Name': 'Varun Sharma',
        Email: 'varun@example.com',
        'Graduation Batch': '2025',
        'Relevant Experience': '1.5 Years',
      };
      fs.writeFileSync(path.join(artifactsDir, 'pre_submission_summary.json'), JSON.stringify(summaryJson, null, 2));
      fs.writeFileSync(path.join(artifactsDir, 'verification_fullpage.png'), Buffer.from('FAKE_PNG_SCREENSHOT'));

      events.emit('stdout', 'Form fields mapped successfully. Capturing fullpage screenshot.\n');
      events.emit('stdout', '[[JOB_CHECKPOINT_VERIFICATION_REQUIRED]]\n');
    }, 50);

    return instance;
  }

  async terminateSession(instance: AgySessionInstance, signal?: string): Promise<void> {
    await instance.terminate(signal);
  }
}
