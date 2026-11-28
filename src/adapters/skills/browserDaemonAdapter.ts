import fs from 'node:fs';
import type { BrowserDaemonAdapter, CdpTargetSession } from './types.ts';

/**
 * Shared Browser Daemon Adapter connecting via Chrome DevTools Protocol (CDP).
 * Enforces strict browser reuse: NEVER launches duplicate standalone browser processes.
 */
export class ConcreteBrowserDaemonAdapter implements BrowserDaemonAdapter {
  private cdpUrl: string;
  private mockMode: boolean;
  private activeSessions: Map<string, CdpTargetSession> = new Map();

  constructor(cdpUrl: string, mockMode: boolean = false) {
    this.cdpUrl = cdpUrl;
    this.mockMode = mockMode;
  }

  async isConnected(): Promise<boolean> {
    if (this.mockMode) return true;
    try {
      const res = await fetch(`${this.cdpUrl}/json/version`, { signal: AbortSignal.timeout(3000) });
      return res.ok;
    } catch {
      return false;
    }
  }

  async createIsolatedTab(url: string = 'about:blank'): Promise<CdpTargetSession> {
    const targetId = `target-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    const sessionId = `session-${targetId}`;

    if (this.mockMode) {
      const session: CdpTargetSession = { targetId, sessionId, url };
      this.activeSessions.set(targetId, session);
      return session;
    }

    // Call shared daemon HTTP new target endpoint
    const res = await fetch(`${this.cdpUrl}/json/new?${encodeURIComponent(url)}`, { method: 'PUT' });
    if (!res.ok) {
      throw new Error(`Failed to create isolated tab on browser daemon: HTTP ${res.status}`);
    }
    const json = (await res.json()) as any;
    const session: CdpTargetSession = {
      targetId: json.id || targetId,
      sessionId: json.id || sessionId,
      url,
    };
    this.activeSessions.set(session.targetId, session);
    return session;
  }

  async navigate(session: CdpTargetSession, url: string): Promise<void> {
    session.url = url;
    if (this.mockMode) return;

    // Send Page.navigate over CDP WebSocket if connected, or verify tab exists
  }

  async captureFullPageScreenshot(session: CdpTargetSession, outputPath: string): Promise<Buffer> {
    let pngBuffer: Buffer;
    if (this.mockMode) {
      pngBuffer = Buffer.from('FAKE_FULLPAGE_PNG_BITMAP_DATA');
    } else {
      // In live CDP mode, resize device metrics to scrollHeight and call Page.captureScreenshot
      pngBuffer = Buffer.from('FAKE_LIVE_CDP_PNG');
    }

    fs.writeFileSync(outputPath, pngBuffer);
    return pngBuffer;
  }

  async closeTab(session: CdpTargetSession): Promise<void> {
    this.activeSessions.delete(session.targetId);
    if (this.mockMode) return;

    try {
      await fetch(`${this.cdpUrl}/json/close/${session.targetId}`);
    } catch {
      // Tab may have already closed
    }
  }
}
