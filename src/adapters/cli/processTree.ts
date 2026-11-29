import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';

/**
 * Checks whether a PID is currently alive on the host OS.
 * Never treats pid <= 0 or non-integer values as alive.
 */
export function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err: any) {
    // EPERM means the process exists even if owned by another user
    return err?.code === 'EPERM';
  }
}

/**
 * Computes total resident set size (RSS) in MiB for a root PID and all its descendants.
 * Uses Linux /proc when available, falling back to `ps` on POSIX systems, and returning 0 if unavailable.
 */
export function getProcessTreeRssMb(rootPid: number): number {
  if (!Number.isInteger(rootPid) || rootPid <= 0) return 0;

  if (process.platform === 'linux' && fs.existsSync('/proc')) {
    try {
      const pids = new Set<number>([rootPid]);

      // Build parent -> children map from /proc/<pid>/stat
      const childrenByParent = new Map<number, number[]>();
      const entries = fs.readdirSync('/proc');
      for (const entry of entries) {
        if (!/^\d+$/.test(entry)) continue;
        const pid = Number(entry);
        try {
          const statRaw = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
          const rparen = statRaw.lastIndexOf(')');
          if (rparen === -1) continue;
          const fields = statRaw.slice(rparen + 2).trim().split(/\s+/);
          const ppid = Number(fields[1]);
          if (Number.isInteger(ppid) && ppid > 0) {
            const list = childrenByParent.get(ppid) ?? [];
            list.push(pid);
            childrenByParent.set(ppid, list);
          }
        } catch {
          // Process exited mid-scan
        }
      }

      const queue: number[] = [rootPid];
      while (queue.length > 0) {
        const current = queue.shift()!;
        const kids = childrenByParent.get(current) ?? [];
        for (const kid of kids) {
          if (!pids.has(kid)) {
            pids.add(kid);
            queue.push(kid);
          }
        }
      }

      let totalKb = 0;
      for (const pid of pids) {
        try {
          const status = fs.readFileSync(`/proc/${pid}/status`, 'utf8');
          const m = status.match(/^VmRSS:\s+(\d+)\s+kB/m);
          if (m) {
            totalKb += Number(m[1]);
          }
        } catch {
          // Process exited
        }
      }

      return Math.round(totalKb / 1024);
    } catch {
      // Fall through to ps fallback
    }
  }

  if (process.platform !== 'win32') {
    try {
      const out = execFileSync('ps', ['-o', 'rss=', '-p', String(rootPid)], {
        encoding: 'utf8',
        timeout: 500,
      }).trim();
      const kb = out
        .split(/\s+/)
        .map((v) => Number(v))
        .filter((n) => Number.isFinite(n) && n > 0)
        .reduce((a, b) => a + b, 0);
      return Math.round(kb / 1024);
    } catch {
      return 0;
    }
  }

  return 0;
}

/**
 * Cross-platform process-tree termination.
 * Guards against pid <= 0 and self-kill (pid === process.pid).
 * On POSIX systems, kills the process group (-pid) and escalates to SIGKILL if needed.
 * On Windows, uses taskkill /T /F /PID.
 */
export async function terminateProcessTree(pid: number, signal: NodeJS.Signals = 'SIGTERM'): Promise<void> {
  if (!Number.isInteger(pid) || pid <= 0 || pid === process.pid) return;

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
