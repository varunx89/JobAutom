import http from 'node:http';
import net from 'node:net';
import fs from 'node:fs';
import path from 'node:path';
import { compressedStreamPdf, validPdf } from './attachmentGenerator.ts';

export type AgenticLeafMode =
  | 'HEALTHY'
  | 'COMPILE_ERROR_REPAIRABLE_1'
  | 'COMPILE_ERROR_REPAIRABLE_2'
  | 'COMPILE_ERROR_UNRECOVERABLE'
  | 'OVERFLOW_2_PAGES'
  | 'COMPRESSED_PDF_STREAM'
  | 'TIMEOUT'
  | 'MALFORMED_SCHEMA';

export interface AgenticLeafCallRecord {
  transport: 'mcp' | 'rest';
  operation: string;
  params: Record<string, unknown>;
  mode: AgenticLeafMode;
  timestamp: string;
}

export interface MockAgenticLeafServerOptions {
  initialMode?: AgenticLeafMode;
  timeoutDelayMs?: number;
}

export interface MockAgenticLeafServer {
  port: number;
  baseUrl: string;
  mcpUrl: string;
  callLog: AgenticLeafCallRecord[];
  setMode(mode: AgenticLeafMode): void;
  getMode(): AgenticLeafMode;
  resetCounters(): void;
  close(): Promise<void>;
}

/**
 * Reserves an ephemeral port and immediately closes it so tests can deterministically
 * exercise ECONNREFUSED (`UNREACHABLE`) without probing or touching production ports.
 */
export async function unresponsivePort(): Promise<number> {
  const srv = net.createServer();
  await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', () => resolve()));
  const addr = srv.address();
  const port = addr && typeof addr !== 'string' ? addr.port : 0;
  await new Promise<void>((resolve) => srv.close(() => resolve()));
  return port;
}

function readJsonBody(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      if (chunks.length === 0) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>);
      } catch (err) {
        reject(err);
      }
    });
    req.on('error', reject);
  });
}

function sendJson(res: http.ServerResponse, status: number, payload: unknown): void {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json',
    'Content-Length': String(Buffer.byteLength(body)),
  });
  res.end(body);
}

export async function startMockAgenticLeafServer(
  options: MockAgenticLeafServerOptions = {}
): Promise<MockAgenticLeafServer> {
  let mode: AgenticLeafMode = options.initialMode ?? 'HEALTHY';
  const timeoutDelayMs = options.timeoutDelayMs ?? 5000;
  const callLog: AgenticLeafCallRecord[] = [];
  const virtualFiles = new Map<string, Buffer | string>();
  const cwdResolved = path.resolve(process.cwd());
  let compileAttemptCount = 0;
  let patchCount = 0;

  function isSafeDiskTarget(targetPath: string): boolean {
    if (!path.isAbsolute(targetPath)) return false;
    const dir = path.resolve(path.dirname(targetPath));
    if (dir === cwdResolved) return false;
    return fs.existsSync(dir);
  }

  function resolvePdfForMode(): { pdf: Buffer; pageCount: number } {
    if (mode === 'OVERFLOW_2_PAGES') {
      return { pdf: validPdf(2, 'Aarav Kulkarni Overflow 2 Page Resume'), pageCount: 2 };
    }
    if (mode === 'COMPRESSED_PDF_STREAM') {
      return { pdf: compressedStreamPdf(2, 'Aarav Kulkarni Compressed Stream 2 Page Resume'), pageCount: 2 };
    }
    return { pdf: validPdf(1, 'Aarav Kulkarni Tailored 1 Page Resume'), pageCount: 1 };
  }

  function evaluateCompileOutcome(params: Record<string, unknown>): Record<string, unknown> {
    compileAttemptCount += 1;
    const requiredRepairs =
      mode === 'COMPILE_ERROR_REPAIRABLE_1'
        ? 1
        : mode === 'COMPILE_ERROR_REPAIRABLE_2'
          ? 2
          : mode === 'COMPILE_ERROR_UNRECOVERABLE'
            ? Number.POSITIVE_INFINITY
            : 0;

    const shouldFail =
      mode === 'COMPILE_ERROR_UNRECOVERABLE' ||
      (requiredRepairs > 0 && patchCount < requiredRepairs);

    if (shouldFail) {
      return {
        success: false,
        pageCount: 0,
        errors: [
          '! Undefined control sequence.',
          'l.42 \\invalidMacro{Aarav Kulkarni}',
          'Emergency stop.',
        ],
        diagnostics: [
          {
            severity: 'error',
            line: 42,
            file: typeof params.entryFile === 'string' ? params.entryFile : 'main.tex',
            message: 'Undefined control sequence: \\invalidMacro',
          },
        ],
      };
    }

    const { pdf, pageCount } = resolvePdfForMode();
    let outputPdfPath: string | undefined;
    const entryFile = typeof params.entryFile === 'string' ? params.entryFile : undefined;
    if (entryFile) {
      if (isSafeDiskTarget(entryFile)) {
        outputPdfPath = path.join(path.dirname(entryFile), 'resume.pdf');
        fs.writeFileSync(outputPdfPath, pdf);
      } else {
        const normalizedDir = path.posix.dirname(entryFile.replace(/\\/g, '/'));
        const virtualKey = normalizedDir === '.' ? 'resume.pdf' : path.posix.join(normalizedDir, 'resume.pdf');
        virtualFiles.set(virtualKey, pdf);
      }
    }

    return {
      success: true,
      pageCount,
      outputPdfPath: outputPdfPath ?? 'resume.pdf',
      pdfBase64: pdf.toString('base64'),
      errors: [],
    };
  }

  function handleOperation(
    operation: string,
    params: Record<string, unknown>,
    transport: 'mcp' | 'rest'
  ): { status: number; data: unknown; rawText?: string } {
    callLog.push({
      transport,
      operation,
      params,
      mode,
      timestamp: new Date().toISOString(),
    });

    if (mode === 'MALFORMED_SCHEMA') {
      return {
        status: 200,
        data: null,
        rawText: '{"unexpected_schema": true, "broken_field": [',
      };
    }

    if (operation === 'health') {
      return { status: 200, data: { ok: true, status: 'healthy', engine: 'mock-agenticleaf' } };
    }

    if (operation === 'tailor_resume' || operation === 'tailor') {
      const patchedTex =
        '\\documentclass{article}\n\\begin{document}\n% Tailored for synthetic JD\nAarav Kulkarni\n\\end{document}\n';
      return {
        status: 200,
        data: {
          diff: '--- main.tex\n+++ main.tex\n@@ -1,1 +1,2 @@\n+% Tailored for synthetic JD\n',
          patchedTex,
          warnings: [],
        },
      };
    }

    if (operation === 'patch_project_file') {
      patchCount += 1;
      const filePath = typeof params.filePath === 'string' ? params.filePath : typeof params.path === 'string' ? params.path : undefined;
      const content = typeof params.content === 'string' ? params.content : undefined;
      if (filePath && content !== undefined) {
        if (isSafeDiskTarget(filePath)) {
          fs.writeFileSync(filePath, content, 'utf8');
        } else {
          virtualFiles.set(filePath, content);
        }
      }
      return {
        status: 200,
        data: { patched: true, patchCount, filePath: filePath ?? 'main.tex' },
      };
    }

    if (operation === 'compile_project' || operation === 'compile') {
      const result = evaluateCompileOutcome(params);
      return { status: 200, data: result };
    }

    if (operation === 'get_compile_diagnostics' || operation === 'diagnostics') {
      const failing =
        mode === 'COMPILE_ERROR_UNRECOVERABLE' ||
        ((mode === 'COMPILE_ERROR_REPAIRABLE_1' || mode === 'COMPILE_ERROR_REPAIRABLE_2') &&
          patchCount < (mode === 'COMPILE_ERROR_REPAIRABLE_1' ? 1 : 2));
      return {
        status: 200,
        data: {
          diagnostics: failing
            ? [
                {
                  severity: 'error',
                  line: 42,
                  file: 'main.tex',
                  message: 'Undefined control sequence: \\invalidMacro',
                },
              ]
            : [],
        },
      };
    }

    if (operation === 'validate_pdf' || operation === 'validate') {
      const { pageCount } = resolvePdfForMode();
      const maxPages = typeof params.maxPages === 'number' ? params.maxPages : 1;
      const valid = pageCount <= maxPages;
      return {
        status: 200,
        data: {
          valid,
          pageCount,
          errors: valid ? [] : [`PDF page count (${pageCount}) exceeds limit (${maxPages})`],
        },
      };
    }

    return { status: 404, data: { error: `Unknown AgenticLeaf operation: ${operation}` } };
  }

  const server = http.createServer(async (req, res) => {
    const parsed = new URL(req.url ?? '/', 'http://127.0.0.1');
    const pathname = parsed.pathname;

    if (mode === 'TIMEOUT' && pathname !== '/health') {
      const timer = setTimeout(() => {
        if (!res.writableEnded) {
          sendJson(res, 504, { error: 'Mock AgenticLeaf simulated timeout' });
        }
      }, timeoutDelayMs);
      req.on('close', () => clearTimeout(timer));
      return;
    }

    if (req.method === 'GET' && pathname === '/health') {
      const out = handleOperation('health', {}, 'rest');
      if (out.rawText !== undefined) {
        res.writeHead(out.status, { 'Content-Type': 'application/json' });
        res.end(out.rawText);
        return;
      }
      sendJson(res, out.status, out.data);
      return;
    }

    let body: Record<string, unknown> = {};
    try {
      body = await readJsonBody(req);
    } catch {
      sendJson(res, 400, { error: 'Invalid JSON body' });
      return;
    }

    if (pathname === '/mcp') {
      const rpcId = body.id ?? 1;
      const rpcMethod = typeof body.method === 'string' ? body.method : '';
      const rpcParams = (body.params && typeof body.params === 'object' ? body.params : {}) as Record<string, unknown>;

      let toolName = rpcMethod;
      let toolArgs = rpcParams;
      if (rpcMethod === 'tools/call') {
        toolName = typeof rpcParams.name === 'string' ? rpcParams.name : '';
        toolArgs = (
          rpcParams.arguments && typeof rpcParams.arguments === 'object' ? rpcParams.arguments : {}
        ) as Record<string, unknown>;
      } else if (rpcMethod === 'tools/list') {
        sendJson(res, 200, {
          jsonrpc: '2.0',
          id: rpcId,
          result: {
            tools: [
              { name: 'tailor_resume' },
              { name: 'patch_project_file' },
              { name: 'compile_project' },
              { name: 'get_compile_diagnostics' },
              { name: 'validate_pdf' },
            ],
          },
        });
        return;
      }

      const out = handleOperation(toolName, toolArgs, 'mcp');
      if (out.rawText !== undefined) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(out.rawText);
        return;
      }

      if (out.status >= 400) {
        sendJson(res, 200, {
          jsonrpc: '2.0',
          id: rpcId,
          error: { code: -32601, message: 'Method not found', data: out.data },
        });
        return;
      }

      sendJson(res, 200, {
        jsonrpc: '2.0',
        id: rpcId,
        result: {
          content: [{ type: 'text', text: JSON.stringify(out.data) }],
          structuredContent: out.data,
        },
      });
      return;
    }

    const restOpMap: Record<string, string> = {
      '/api/tailor': 'tailor_resume',
      '/api/patch': 'patch_project_file',
      '/api/compile': 'compile_project',
      '/api/diagnostics': 'get_compile_diagnostics',
      '/api/validate': 'validate_pdf',
    };

    const op = restOpMap[pathname];
    if (op) {
      const out = handleOperation(op, body, 'rest');
      if (out.rawText !== undefined) {
        res.writeHead(out.status, { 'Content-Type': 'application/json' });
        res.end(out.rawText);
        return;
      }
      sendJson(res, out.status, out.data);
      return;
    }

    sendJson(res, 404, { error: `Unknown endpoint: ${pathname}` });
  });

  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve());
  });

  const addr = server.address();
  if (!addr || typeof addr === 'string') {
    throw new Error('Failed to bind mock AgenticLeaf server');
  }

  return {
    port: addr.port,
    baseUrl: `http://127.0.0.1:${addr.port}`,
    mcpUrl: `http://127.0.0.1:${addr.port}/mcp`,
    callLog,
    setMode(newMode) {
      mode = newMode;
      compileAttemptCount = 0;
      patchCount = 0;
    },
    getMode() {
      return mode;
    },
    resetCounters() {
      compileAttemptCount = 0;
      patchCount = 0;
      callLog.length = 0;
      virtualFiles.clear();
    },
    async close() {
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
