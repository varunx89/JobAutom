import http from 'node:http';

export type TelemetryServerMode = 'OK' | 'HTTP_500' | 'MALFORMED_JSON';

export interface TelemetryPayload {
  temperature: number;
  cpu_load: number;
  free_ram_mb: number;
  [key: string]: unknown;
}

export interface MockRedirectAndTelemetryServerOptions {
  initialTelemetryMode?: TelemetryServerMode;
  initialTelemetryPayload?: Partial<TelemetryPayload>;
  finalRedirectTargetHost?: string;
}

export interface MockRedirectAndTelemetryServer {
  port: number;
  baseUrl: string;
  shortJobUrl: string;
  ssrfHopUrl: string;
  telemetryStatusUrl: string;
  callLog: Array<{ method: string; path: string; status: number; timestamp: string }>;
  setTelemetryMode(mode: TelemetryServerMode): void;
  setTelemetryPayload(payload: Partial<TelemetryPayload>): void;
  close(): Promise<void>;
}

export async function startMockRedirectAndTelemetryServer(
  options: MockRedirectAndTelemetryServerOptions = {}
): Promise<MockRedirectAndTelemetryServer> {
  let telemetryMode: TelemetryServerMode = options.initialTelemetryMode ?? 'OK';
  let telemetryPayload: TelemetryPayload = {
    temperature: 42,
    cpu_load: 0.35,
    free_ram_mb: 2048,
    ...options.initialTelemetryPayload,
  };
  const callLog: Array<{ method: string; path: string; status: number; timestamp: string }> = [];
  let port = 0;

  const server = http.createServer((req, res) => {
    const rawUrl = req.url ?? '/';
    const parsed = new URL(rawUrl, 'http://127.0.0.1');
    const pathname = parsed.pathname;
    const method = req.method ?? 'GET';

    if (pathname === '/short/job1') {
      const nextLocation = `http://127.0.0.1:${port}/track?utm_source=x`;
      callLog.push({ method, path: rawUrl, status: 302, timestamp: new Date().toISOString() });
      res.writeHead(302, { Location: nextLocation });
      res.end();
      return;
    }

    if (pathname === '/track') {
      const targetPrefix = options.finalRedirectTargetHost ?? `http://127.0.0.1:${port}`;
      const nextLocation = `${targetPrefix}/apply/123?utm_medium=y&id=CaseSensitive`;
      callLog.push({ method, path: rawUrl, status: 301, timestamp: new Date().toISOString() });
      res.writeHead(301, { Location: nextLocation });
      res.end();
      return;
    }

    if (pathname === '/apply/123') {
      const body = JSON.stringify({ ok: true, id: parsed.searchParams.get('id'), canonical: true });
      callLog.push({ method, path: rawUrl, status: 200, timestamp: new Date().toISOString() });
      res.writeHead(200, {
        'Content-Type': 'application/json',
        'Content-Length': String(Buffer.byteLength(body)),
      });
      res.end(body);
      return;
    }

    if (pathname === '/ssrf-redirect') {
      callLog.push({ method, path: rawUrl, status: 302, timestamp: new Date().toISOString() });
      res.writeHead(302, { Location: 'http://169.254.169.254/latest/meta-data/' });
      res.end();
      return;
    }

    if (pathname === '/api/status') {
      if (telemetryMode === 'HTTP_500') {
        callLog.push({ method, path: rawUrl, status: 500, timestamp: new Date().toISOString() });
        const body = JSON.stringify({ error: 'Telemetry daemon error' });
        res.writeHead(500, { 'Content-Type': 'application/json', 'Content-Length': String(Buffer.byteLength(body)) });
        res.end(body);
        return;
      }

      if (telemetryMode === 'MALFORMED_JSON') {
        callLog.push({ method, path: rawUrl, status: 200, timestamp: new Date().toISOString() });
        const broken = '{"temperature": 42, "cpu_load": ';
        res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': String(Buffer.byteLength(broken)) });
        res.end(broken);
        return;
      }

      const body = JSON.stringify(telemetryPayload);
      callLog.push({ method, path: rawUrl, status: 200, timestamp: new Date().toISOString() });
      res.writeHead(200, {
        'Content-Type': 'application/json',
        'Content-Length': String(Buffer.byteLength(body)),
      });
      res.end(body);
      return;
    }

    callLog.push({ method, path: rawUrl, status: 404, timestamp: new Date().toISOString() });
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Not found' }));
  });

  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve());
  });

  const addr = server.address();
  if (!addr || typeof addr === 'string') {
    throw new Error('Failed to bind mock redirect and telemetry server');
  }
  port = addr.port;

  return {
    port,
    baseUrl: `http://127.0.0.1:${port}`,
    shortJobUrl: `http://127.0.0.1:${port}/short/job1`,
    ssrfHopUrl: `http://127.0.0.1:${port}/ssrf-redirect`,
    telemetryStatusUrl: `http://127.0.0.1:${port}/api/status`,
    callLog,
    setTelemetryMode(mode) {
      telemetryMode = mode;
    },
    setTelemetryPayload(payload) {
      telemetryPayload = { ...telemetryPayload, ...payload };
    },
    async close() {
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
