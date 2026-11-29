import fs from 'node:fs';
import zlib from 'node:zlib';
import type { BrowserDaemonAdapter, CdpTargetSession } from './types.ts';

function isPngValid(buf: Buffer): boolean {
  return (
    buf.length >= 8 &&
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47 &&
    buf[4] === 0x0d &&
    buf[5] === 0x0a &&
    buf[6] === 0x1a &&
    buf[7] === 0x0a
  );
}

function buildMockOnlyValidPng(): Buffer {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(1, 0);
  ihdr.writeUInt32BE(1, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  const makeChunk = (t: string, d: Buffer) => {
    const tb = Buffer.from(t, 'ascii');
    const lb = Buffer.alloc(4);
    lb.writeUInt32BE(d.length, 0);
    const crc = zlib.crc32(Buffer.concat([tb, d])) >>> 0;
    const cb = Buffer.alloc(4);
    cb.writeUInt32BE(crc, 0);
    return Buffer.concat([lb, tb, d, cb]);
  };
  const idat = zlib.deflateSync(Buffer.from([0x00, 0x11, 0x22, 0x33, 0xff]));
  return Buffer.concat([sig, makeChunk('IHDR', ihdr), makeChunk('IDAT', idat), makeChunk('IEND', Buffer.alloc(0))]);
}

interface PendingCdpCall {
  resolve: (value: any) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
}

/**
 * Thin Chrome DevTools Protocol (CDP) integration boundary.
 * Connects ONLY to an explicitly configured external headless browser daemon
 * via `/json/version` + WebSocket (`globalThis.WebSocket`).
 * NEVER launches standalone Chromium/Chrome processes and NEVER synthesizes
 * fake PNGs in live mode.
 */
export class ConcreteBrowserDaemonAdapter implements BrowserDaemonAdapter {
  private readonly cdpUrl: string;
  private readonly mockMode: boolean;
  private activeSessions: Map<string, CdpTargetSession> = new Map();

  private ws: WebSocket | null = null;
  private wsConnectPromise: Promise<WebSocket> | null = null;
  private nextCmdId: number = 1;
  private pendingCalls: Map<number, PendingCdpCall> = new Map();
  private lastResponsesBySession: Map<string, Array<{ url: string; status: number }>> = new Map();

  constructor(cdpUrl: string, mockMode: boolean = false) {
    this.cdpUrl = (cdpUrl || '').replace(/\/+$/, '');
    this.mockMode = mockMode;
  }

  private assertConfigured(): void {
    if (!this.cdpUrl) {
      throw new Error(
        'Browser CDP endpoint not configured. Set skills.browserCdpEndpoint in jobautom.config.json.'
      );
    }
  }

  async isConnected(): Promise<boolean> {
    if (this.mockMode) return true;
    if (!this.cdpUrl) return false;
    try {
      const res = await fetch(`${this.cdpUrl}/json/version`, { signal: AbortSignal.timeout(3000) });
      return res.ok;
    } catch {
      return false;
    }
  }

  private async ensureWsConnected(): Promise<WebSocket> {
    this.assertConfigured();
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      return this.ws;
    }
    if (this.wsConnectPromise) {
      return this.wsConnectPromise;
    }

    this.wsConnectPromise = (async () => {
      const verRes = await fetch(`${this.cdpUrl}/json/version`, {
        signal: AbortSignal.timeout(3000),
      });
      if (!verRes.ok) {
        throw new Error(`CDP /json/version returned HTTP ${verRes.status}`);
      }
      const verJson = (await verRes.json()) as { webSocketDebuggerUrl?: string };
      const wsUrl = verJson.webSocketDebuggerUrl;
      if (!wsUrl) {
        throw new Error('CDP /json/version missing webSocketDebuggerUrl');
      }

      const socket = new WebSocket(wsUrl);
      await new Promise<void>((resolve, reject) => {
        const timeout = setTimeout(() => {
          reject(new Error('CDP WebSocket connection timeout'));
        }, 5000);

        socket.addEventListener('open', () => {
          clearTimeout(timeout);
          resolve();
        }, { once: true });

        socket.addEventListener('error', () => {
          clearTimeout(timeout);
          reject(new Error('CDP WebSocket connection error'));
        }, { once: true });
      });

      socket.addEventListener('message', (event: MessageEvent) => {
        const raw = typeof event.data === 'string' ? event.data : String(event.data);
        let msg: any;
        try {
          msg = JSON.parse(raw);
        } catch {
          return;
        }

        if (typeof msg.id === 'number') {
          const pending = this.pendingCalls.get(msg.id);
          if (pending) {
            clearTimeout(pending.timer);
            this.pendingCalls.delete(msg.id);
            if (msg.error) {
              const codeStr = msg.error.code !== undefined ? ` (${msg.error.code})` : '';
              pending.reject(
                new Error(`CDP error${codeStr}: ${msg.error.message ?? JSON.stringify(msg.error)}`)
              );
            } else {
              pending.resolve(msg.result ?? {});
            }
          }
          return;
        }

        if (msg.method === 'Network.responseReceived' && msg.sessionId && msg.params?.response) {
          const list = this.lastResponsesBySession.get(msg.sessionId) ?? [];
          list.push({
            url: String(msg.params.response.url ?? ''),
            status: Number(msg.params.response.status ?? 0),
          });
          this.lastResponsesBySession.set(msg.sessionId, list);
        }
      });

      const handleDisconnect = (reason: string) => {
        if (this.ws === socket) {
          this.ws = null;
        }
        for (const [id, pending] of this.pendingCalls.entries()) {
          clearTimeout(pending.timer);
          this.pendingCalls.delete(id);
          pending.reject(new Error(`CDP WebSocket disconnected: ${reason}`));
        }
      };

      socket.addEventListener('close', () => handleDisconnect('closed'));
      socket.addEventListener('error', () => handleDisconnect('socket error'));

      this.ws = socket;
      return socket;
    })();

    try {
      return await this.wsConnectPromise;
    } finally {
      this.wsConnectPromise = null;
    }
  }

  private async sendCdpRaw(
    method: string,
    params: Record<string, unknown> = {},
    sessionId?: string,
    timeoutMs: number = 10_000
  ): Promise<any> {
    const socket = await this.ensureWsConnected();
    const id = this.nextCmdId++;

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingCalls.delete(id);
        reject(new Error(`CDP command timeout (${method})`));
      }, timeoutMs);

      this.pendingCalls.set(id, { resolve, reject, timer });
      const payload: Record<string, unknown> = { id, method, params };
      if (sessionId) payload.sessionId = sessionId;

      try {
        socket.send(JSON.stringify(payload));
      } catch (err: any) {
        clearTimeout(timer);
        this.pendingCalls.delete(id);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  private async sendCdpWithReconnect(
    method: string,
    params: Record<string, unknown> = {},
    sessionId?: string,
    maxReconnectAttempts: number = 3
  ): Promise<any> {
    let attempt = 0;
    while (true) {
      try {
        return await this.sendCdpRaw(method, params, sessionId);
      } catch (err: any) {
        const msg = String(err?.message ?? err);
        const isTransportDrop =
          /disconnected|closed|socket|WebSocket|ECONNRESET/i.test(msg) &&
          !/CDP error/i.test(msg);
        if (!isTransportDrop || attempt >= maxReconnectAttempts) {
          throw err;
        }
        attempt++;
        await new Promise((r) => setTimeout(r, 25 * Math.pow(2, attempt - 1)));
      }
    }
  }

  async createIsolatedTab(url: string = 'about:blank'): Promise<CdpTargetSession> {
    if (this.mockMode) {
      const targetId = `target-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
      const session: CdpTargetSession = {
        targetId,
        sessionId: `session-${targetId}`,
        url,
        browserContextId: `ctx-${targetId}`,
      };
      this.activeSessions.set(targetId, session);
      return session;
    }

    this.assertConfigured();

    let attempt = 0;
    while (true) {
      try {
        const ctxRes = await this.sendCdpRaw('Target.createBrowserContext', {});
        const browserContextId = String(ctxRes.browserContextId);

        const targetRes = await this.sendCdpRaw('Target.createTarget', {
          url: url || 'about:blank',
          browserContextId,
        });
        const targetId = String(targetRes.targetId);

        const attachRes = await this.sendCdpRaw('Target.attachToTarget', {
          targetId,
          flatten: true,
        });
        const sessionId = String(attachRes.sessionId);

        await this.sendCdpRaw('Page.enable', {}, sessionId);
        await this.sendCdpRaw('DOM.enable', {}, sessionId);
        await this.sendCdpRaw('Network.enable', {}, sessionId);
        await this.sendCdpRaw('Runtime.enable', {}, sessionId);

        const session: CdpTargetSession = {
          targetId,
          sessionId,
          url: url || 'about:blank',
          browserContextId,
        };
        this.activeSessions.set(targetId, session);
        return session;
      } catch (err: any) {
        const msg = String(err?.message ?? err);
        const isTransportDrop = /disconnected|closed|socket|WebSocket|ECONNRESET/i.test(msg);
        if (!isTransportDrop || attempt >= 3) {
          throw err;
        }
        attempt++;
        await new Promise((r) => setTimeout(r, 25 * Math.pow(2, attempt - 1)));
      }
    }
  }

  async navigate(session: CdpTargetSession, url: string): Promise<void> {
    if (this.mockMode) {
      session.url = url;
      return;
    }

    this.lastResponsesBySession.set(session.sessionId, []);
    await this.sendCdpWithReconnect('Page.navigate', { url }, session.sessionId);

    const responses = this.lastResponsesBySession.get(session.sessionId) ?? [];
    const redirectedLogin = responses.find(
      (r) =>
        r.url.includes('accounts.google.com/ServiceLogin') ||
        (r.status >= 300 && r.status < 400 && r.url.includes('accounts.google.com'))
    );
    if (redirectedLogin) {
      session.url = redirectedLogin.url;
      throw new Error(
        `GDRIVE_LOGIN_WALL: Navigation redirected to ${redirectedLogin.url} (TELEGRAM_TEXT_ONLY fallback required)`
      );
    }

    session.url = url;
  }

  async captureFullPageScreenshot(session: CdpTargetSession, outputPath: string): Promise<Buffer> {
    if (this.mockMode) {
      const buf = buildMockOnlyValidPng();
      fs.writeFileSync(outputPath, buf);
      return buf;
    }

    await this.sendCdpWithReconnect(
      'Emulation.setDeviceMetricsOverride',
      { width: 1280, height: 1800, deviceScaleFactor: 1, mobile: false },
      session.sessionId
    );
    const res = await this.sendCdpWithReconnect(
      'Page.captureScreenshot',
      { format: 'png', captureBeyondViewport: true },
      session.sessionId
    );

    if (!res || typeof res.data !== 'string') {
      throw new Error('CDP Page.captureScreenshot returned missing image data');
    }

    const pngBuffer = Buffer.from(res.data, 'base64');
    if (!isPngValid(pngBuffer)) {
      throw new Error('CDP Page.captureScreenshot returned invalid PNG bytes');
    }

    fs.writeFileSync(outputPath, pngBuffer);
    return pngBuffer;
  }

  async evaluate<T = unknown>(session: CdpTargetSession, expression: string): Promise<T> {
    if (this.mockMode) {
      return {} as T;
    }
    // Non-idempotent expressions (e.g. submit clicks) must NEVER be silently retried on WS drop
    const isSubmitExpr = /submit|M2NYOe|M2UYVd|formResponse/i.test(expression);
    const res = isSubmitExpr
      ? await this.sendCdpRaw('Runtime.evaluate', { expression, returnByValue: true }, session.sessionId)
      : await this.sendCdpWithReconnect(
          'Runtime.evaluate',
          { expression, returnByValue: true },
          session.sessionId
        );
    return res?.result?.value as T;
  }

  async setFileInputFiles(
    session: CdpTargetSession,
    files: string[],
    nodeId: number = 1
  ): Promise<void> {
    if (this.mockMode) {
      return;
    }
    await this.sendCdpRaw('DOM.setFileInputFiles', { files, nodeId }, session.sessionId);
  }

  async closeTab(session: CdpTargetSession): Promise<void> {
    this.activeSessions.delete(session.targetId);
    this.lastResponsesBySession.delete(session.sessionId);
    if (this.mockMode) return;

    try {
      await this.sendCdpRaw('Target.closeTarget', { targetId: session.targetId });
    } catch {
      // Tab may already be closed
    }
  }

  async disposeContext(browserContextId: string): Promise<void> {
    if (this.mockMode || !browserContextId) return;
    try {
      await this.sendCdpRaw('Target.disposeBrowserContext', { browserContextId });
    } catch {
      // Context may already be disposed
    }
  }

  disconnect(): void {
    if (this.ws) {
      try {
        this.ws.close();
      } catch {
        // ignore
      }
      this.ws = null;
    }
  }
}
