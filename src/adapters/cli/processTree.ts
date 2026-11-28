import { spawn } from 'node:child_process';

/**
 * Cross-platform process-tree termination.
 * On POSIX systems, kills the process group (-pid).
 * On Windows, uses taskkill /T /F /PID.
 */
export async function terminateProcessTree(pid: number, signal: NodeJS.Signals = 'SIGTERM'): Promise<void> {
  if (!pid) return;

  if (process.platform === 'win32') {
    return new Promise<void>((resolve) => {
      const child = spawn('taskkill', ['/T', '/F', '/PID', String(pid)], { stdio: 'ignore' });
      child.on('close', () => resolve());
      child.on('error', () => resolve());
    });
  }

  // POSIX: kill process group if possible, else direct pid
  try {
    process.kill(-pid, signal);
  } catch {
    try {
      process.kill(pid, signal);
    } catch {
      // Process may already be dead
    }
  }

  // Allow short grace period then SIGKILL if still active
  if (signal !== 'SIGKILL') {
    await new Promise((r) => setTimeout(r, 200));
    try {
      process.kill(-pid, 'SIGKILL');
    } catch {
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
        // Dead
      }
    }
  }
}
