import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { ResourceTelemetryProvider } from '../adapters/telemetry/resourceTelemetry.ts';
import type { AppConfig } from '../config/types.ts';
import { getAuditEventsForJob } from '../db/auditRepo.ts';
import { QueueRepository, type QueueJobRecord } from '../db/queueRepo.ts';
import { loadCandidateProfile } from '../domain/candidate.ts';
import { loadLearnedAnswers } from '../domain/learnedAnswers.ts';
import { maskPiiValue, scrubCardSecrets } from '../telegram/cards.ts';
import {
  listRecentArchivedJobs,
  parseArchiveScope,
  parseArchiveWindow,
  peekJobArchiveEntry,
} from './archivePeek.ts';
import { renderStatusDashboardHtml } from './statusHtml.ts';

function buildAllowedNetworkBlockList(): net.BlockList {
  const bl = new net.BlockList();
  // Loopback
  bl.addSubnet('127.0.0.0', 8, 'ipv4');
  bl.addSubnet('::1', 128, 'ipv6');
  // Tailscale CGNAT
  bl.addSubnet('100.64.0.0', 10, 'ipv4');
  // Private LAN (RFC1918 / RFC4193 / Link-local)
  bl.addSubnet('10.0.0.0', 8, 'ipv4');
  bl.addSubnet('172.16.0.0', 12, 'ipv4');
  bl.addSubnet('192.168.0.0', 16, 'ipv4');
  bl.addSubnet('fc00::', 7, 'ipv6');
  bl.addSubnet('fe80::', 10, 'ipv6');
  return bl;
}

const ALLOWED_LOCAL_OR_TAILSCALE_BLOCKLIST = buildAllowedNetworkBlockList();

/**
 * Normalizes IPv4-mapped IPv6 addresses (`::ffff:100.122.203.1` -> `100.122.203.1`)
 * and verifies that the remote client is on loopback, Tailscale CGNAT, or private LAN.
 */
export function isAllowedLocalOrTailscaleIp(remoteAddress: string | undefined): boolean {
  if (!remoteAddress || typeof remoteAddress !== 'string') return false;
  let ip = remoteAddress.trim();
  if (ip.startsWith('::ffff:')) {
    ip = ip.slice('::ffff:'.length);
  }
  const zoneIdx = ip.indexOf('%');
  if (zoneIdx !== -1) {
    ip = ip.slice(0, zoneIdx);
  }
  const version = net.isIP(ip);
  if (version === 4) {
    return ALLOWED_LOCAL_OR_TAILSCALE_BLOCKLIST.check(ip, 'ipv4');
  }
  if (version === 6) {
    return ALLOWED_LOCAL_OR_TAILSCALE_BLOCKLIST.check(ip, 'ipv6');
  }
  return false;
}

const TAILSCALE_CGNAT_BLOCKLIST = (() => {
  const bl = new net.BlockList();
  bl.addSubnet('100.64.0.0', 10, 'ipv4');
  return bl;
})();

/**
 * Resolves safe local / Tailscale bind hosts. Never returns `0.0.0.0` or `::`.
 */
export function resolveStatusBindHosts(
  hostSetting: string = 'local_and_tailscale',
  interfaces: NodeJS.Dict<os.NetworkInterfaceInfo[]> = os.networkInterfaces()
): string[] {
  const setting = (hostSetting || 'local_and_tailscale').trim();
  const hosts = new Set<string>();

  if (setting === 'loopback' || setting === '127.0.0.1' || setting === 'localhost') {
    return ['127.0.0.1'];
  }

  if (setting === 'local_and_tailscale') {
    hosts.add('127.0.0.1');
    for (const [ifaceName, addrs] of Object.entries(interfaces)) {
      if (!addrs) continue;
      for (const addr of addrs) {
        if (addr.family !== 'IPv4' || addr.internal) continue;
        const isTailscaleIface = /tailscale|^ts\d*$/i.test(ifaceName);
        const isTailscaleIp = TAILSCALE_CGNAT_BLOCKLIST.check(addr.address, 'ipv4');
        if (isTailscaleIface || isTailscaleIp) {
          hosts.add(addr.address);
        }
      }
    }
    return Array.from(hosts);
  }

  // Comma-separated explicit hosts (ignoring wildcard 0.0.0.0 / :: for safety)
  for (const raw of setting.split(',')) {
    const candidate = raw.trim();
    if (!candidate || candidate === '0.0.0.0' || candidate === '::' || candidate === '*') continue;
    if (candidate === 'localhost') {
      hosts.add('127.0.0.1');
    } else if (isAllowedLocalOrTailscaleIp(candidate)) {
      hosts.add(candidate);
    }
  }

  if (hosts.size === 0) {
    hosts.add('127.0.0.1');
  }
  return Array.from(hosts);
}

function sanitizeJobRecord(job: QueueJobRecord, extra?: { priorResolveNotes?: string[] }) {
  return {
    jobUuid: job.job_uuid,
    shortUuid: job.job_uuid.slice(0, 8),
    shortCode: job.short_code,
    companyName: scrubCardSecrets(job.company_name),
    roleTitle: scrubCardSecrets(job.role_title),
    channelType: job.channel_type,
    status: job.status,
    retryCount: job.retry_count,
    maxRetries: job.max_retries,
    leasedByWorker: job.leased_by_worker,
    leaseExpiresAt: job.lease_expires_at,
    heartbeatAt: job.heartbeat_at,
    checkpointId: job.checkpoint_id,
    archiveFilename: job.archive_path ? path.basename(job.archive_path) : null,
    applicationUrl: job.application_url ? scrubCardSecrets(job.application_url) : null,
    statusNote: job.resolution_notes ? scrubCardSecrets(job.resolution_notes) : null,
    lastError: job.error_reason ? maskPiiValue('error', job.error_reason) : null,
    createdAt: job.created_at,
    updatedAt: job.updated_at,
    statusUpdatedAt: job.status_updated_at,
    ...(extra?.priorResolveNotes ? { priorResolveNotes: extra.priorResolveNotes.map(scrubCardSecrets) } : {}),
  };
}

function summarizeAuditEventData(rawJson: string | null): string {
  if (!rawJson) return '';
  try {
    const parsed = JSON.parse(rawJson) as Record<string, unknown>;
    const pieces: string[] = [];
    if (typeof parsed.command === 'string' && parsed.command) {
      pieces.push(parsed.command);
    }
    const detail = parsed.reason ?? parsed.notes ?? parsed.errorReason;
    if (typeof detail === 'string' && detail.trim()) {
      pieces.push(scrubCardSecrets(detail.trim()));
    } else if (typeof parsed.checkpointId === 'string' && parsed.checkpointId) {
      pieces.push(`checkpoint ${parsed.checkpointId}`);
    }
    return pieces.join(' — ');
  } catch {
    return '';
  }
}

export async function buildStatusSnapshot(
  db: DatabaseSync,
  config: AppConfig,
  startedAtMs: number
): Promise<Record<string, unknown>> {
  const repo = new QueueRepository(db);
  const telemetry = await new ResourceTelemetryProvider(
    config.telemetry,
    config.paths.workspaceRoot
  ).getMetrics();

  const isPaused = repo.isQueuePaused();
  const activeJobRaw = repo.getActiveJob();
  const recentJobsRaw = repo.listJobs(50, 0);

  const countRows = db
    .prepare('SELECT status, COUNT(*) as cnt FROM queue_jobs GROUP BY status')
    .all() as Array<{ status: string; cnt: number }>;
  const byStatus: Record<string, number> = {};
  let total = 0;
  for (const r of countRows) {
    const c = Number(r.cnt);
    byStatus[r.status] = c;
    total += c;
  }

  let candidate: { loaded: boolean; fullName?: string; maskedEmail?: string } = { loaded: false };
  try {
    const profile = loadCandidateProfile(config.paths.configDir);
    candidate = {
      loaded: true,
      fullName: scrubCardSecrets(profile.factual_identity.full_legal_name),
      maskedEmail: maskPiiValue('email', profile.contact.primary_email),
    };
  } catch {
    candidate = { loaded: false };
  }

  const learnedAnswers = loadLearnedAnswers(config.paths.configDir).map((entry) => ({
    note: scrubCardSecrets(entry.note),
    company: entry.company ? scrubCardSecrets(entry.company) : undefined,
    addedAt: entry.added_at,
  }));

  const activeJob = activeJobRaw
    ? sanitizeJobRecord(activeJobRaw, {
        priorResolveNotes: repo.getResolveGuidanceHistory(activeJobRaw.job_uuid),
      })
    : null;

  return {
    serverTime: new Date().toISOString(),
    engine: {
      status: isPaused ? 'PAUSED' : 'ACTIVE',
      queueLocked: Boolean(activeJobRaw),
      concurrency: 1,
      workerInstanceId: config.queue.workerInstanceId,
      host: os.hostname(),
      model: config.agy.defaultModel,
      adapter: config.agy.launchAdapter,
      uptimeSec: Math.max(0, Math.round((Date.now() - startedAtMs) / 1000)),
      startedAt: new Date(startedAtMs).toISOString(),
    },
    telemetry: {
      ...telemetry,
      maxWorkerRssMb: config.telemetry.maxWorkerRssMb,
      rssWatchdogGraceSec: config.telemetry.rssWatchdogGraceSec ?? 10,
      minFreeRamMb: config.telemetry.minFreeRamMb,
    },
    candidate,
    counts: {
      total,
      queued: byStatus.QUEUED ?? 0,
      active: (byStatus.PREPARING ?? 0) + (byStatus.RUNNING ?? 0) + (byStatus.SUBMITTING ?? 0) + (byStatus.COMPLETING ?? 0),
      awaitingInput: byStatus.AWAITING_INPUT ?? 0,
      awaitingVerification: byStatus.PAUSED_WAITING_VERIFICATION ?? 0,
      uncertain: byStatus.SUBMISSION_UNCERTAIN ?? 0,
      done: byStatus.DONE ?? 0,
      aborted: byStatus.ABORTED ?? 0,
      rejected: byStatus.REJECTED ?? 0,
    },
    activeJob,
    jobs: recentJobsRaw.map((j) => sanitizeJobRecord(j)),
    learnedAnswers,
  };
}

export interface StatusHttpServerHandle {
  urls: string[];
  stop(): Promise<void>;
}

function sendJson(res: ServerResponse, statusCode: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
  });
  res.end(payload);
}

/**
 * Starts the embedded read-only Status UI HTTP server inside the JobAutom process,
 * bound strictly to loopback / Tailscale interfaces and enforcing local-only source IPs.
 */
export async function startStatusServer(
  db: DatabaseSync,
  config: AppConfig,
  startedAtMs: number = Date.now()
): Promise<StatusHttpServerHandle> {
  const html = renderStatusDashboardHtml();
  const repo = new QueueRepository(db);

  const handleRequest = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    if (!isAllowedLocalOrTailscaleIp(req.socket.remoteAddress)) {
      sendJson(res, 403, { error: 'Forbidden: local or Tailscale network access only' });
      return;
    }

    if (req.method !== 'GET' && req.method !== 'HEAD') {
      sendJson(res, 405, { error: 'Method Not Allowed (read-only status server)' });
      return;
    }

    const reqUrl = new URL(req.url || '/', 'http://127.0.0.1');
    const pathname = reqUrl.pathname;

    if (pathname === '/' || pathname === '/index.html') {
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
        'X-Frame-Options': 'DENY',
        'Content-Security-Policy':
          "default-src 'self'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src 'self' data:; frame-src 'self'; object-src 'self'; base-uri 'none'; frame-ancestors 'none'",
      });
      res.end(req.method === 'HEAD' ? undefined : html);
      return;
    }

    if (pathname === '/api/status' || pathname === '/healthz') {
      const snapshot = await buildStatusSnapshot(db, config, startedAtMs);
      sendJson(res, 200, snapshot);
      return;
    }

    if (pathname.startsWith('/api/jobs/')) {
      const id = decodeURIComponent(pathname.slice('/api/jobs/'.length)).trim();
      if (!id) {
        sendJson(res, 400, { error: 'Missing job ID' });
        return;
      }
      let job: QueueJobRecord | null = null;
      try {
        job = repo.getByShortUuid(id);
      } catch (err: any) {
        sendJson(res, 409, { error: err?.message ?? 'Ambiguous job ID' });
        return;
      }
      if (!job) {
        sendJson(res, 404, { error: 'Job not found' });
        return;
      }
      const events = getAuditEventsForJob(db, job.job_uuid).map((ev) => ({
        eventId: ev.event_id,
        fromState: ev.from_state,
        toState: ev.to_state,
        triggeredBy: ev.triggered_by,
        occurredAt: ev.occurred_at,
        summary: summarizeAuditEventData(ev.event_data_json),
      }));
      sendJson(res, 200, {
        job: sanitizeJobRecord(job),
        priorResolveGuidance: repo.getResolveGuidanceHistory(job.job_uuid).map(scrubCardSecrets),
        events,
      });
      return;
    }

    if (pathname === '/api/archives') {
      const windowParam = parseArchiveWindow(reqUrl.searchParams.get('window'));
      const scopeParam = parseArchiveScope(reqUrl.searchParams.get('scope'));
      const archiveListing = await listRecentArchivedJobs(db, config.paths.archiveDir, {
        window: windowParam,
        scope: scopeParam,
      });
      sendJson(res, 200, archiveListing);
      return;
    }

    if (pathname.startsWith('/api/archives/') && pathname.endsWith('/entry')) {
      const middle = pathname.slice('/api/archives/'.length, pathname.length - '/entry'.length);
      const jobId = decodeURIComponent(middle).trim();
      const entryPath = reqUrl.searchParams.get('path')?.trim() || '';
      if (!jobId || !entryPath) {
        sendJson(res, 400, { error: 'Missing job ID or archive entry path' });
        return;
      }

      const peekRes = await peekJobArchiveEntry(db, config.paths.archiveDir, jobId, entryPath);
      if (peekRes.status !== 200) {
        sendJson(res, peekRes.status, { error: peekRes.error });
        return;
      }

      res.writeHead(200, {
        'Content-Type': peekRes.payload.mimeType,
        'Content-Length': String(peekRes.payload.body.length),
        'Content-Disposition': 'inline',
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
        'X-Frame-Options': 'SAMEORIGIN',
        'Content-Security-Policy': "frame-ancestors 'self'",
        'X-Archive-Entry-Truncated': peekRes.payload.truncated ? '1' : '0',
        'X-Archive-Entry-Size': String(peekRes.payload.uncompressedSize),
      });
      res.end(req.method === 'HEAD' ? undefined : peekRes.payload.body);
      return;
    }

    sendJson(res, 404, { error: 'Not Found' });
  };

  const bindHosts = resolveStatusBindHosts(config.statusUi.host);
  const port = config.statusUi.port;
  const servers: http.Server[] = [];
  const urls: string[] = [];

  for (const host of bindHosts) {
    const srv = http.createServer((req, res) => {
      handleRequest(req, res).catch((err) => {
        console.error('[status-ui] Request handler error:', err);
        if (!res.headersSent) {
          sendJson(res, 500, { error: 'Internal Server Error' });
        } else {
          res.end();
        }
      });
    });

    await new Promise<void>((resolve, reject) => {
      const onError = (err: Error) => {
        srv.removeListener('listening', onListening);
        reject(err);
      };
      const onListening = () => {
        srv.removeListener('error', onError);
        const addr = srv.address();
        const boundPort = addr && typeof addr === 'object' ? addr.port : port;
        urls.push(`http://${host.includes(':') ? `[${host}]` : host}:${boundPort}`);
        servers.push(srv);
        resolve();
      };
      srv.once('error', onError);
      srv.once('listening', onListening);
      srv.listen(port, host);
    }).catch((err) => {
      // If a secondary Tailscale interface wasn't ready yet, warn without failing loopback or daemon boot
      console.warn(`[status-ui] Failed to bind ${host}:${port} (${err?.message ?? err})`);
      try {
        srv.close();
      } catch {
        // ignore
      }
    });
  }

  return {
    urls,
    async stop() {
      await Promise.all(
        servers.map(
          (srv) =>
            new Promise<void>((resolve) => {
              srv.close(() => resolve());
            })
        )
      );
    },
  };
}
