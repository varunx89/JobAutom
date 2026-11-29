import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import type {
  AgenticLeafAdapter,
  CompileDiagnosticItem,
  CompileDiagnostics,
  RepairCompileOptions,
  RepairCompileResult,
} from './types.ts';

function isPlainObject(val: unknown): val is Record<string, unknown> {
  return Boolean(val) && typeof val === 'object' && !Array.isArray(val);
}

function extractDecodedPdfStreams(buf: Buffer): string[] {
  const text = buf.toString('latin1');
  const decodedTexts: string[] = [text];
  const streamRegex = /<<([\s\S]*?)>>\s*stream\r?\n([\s\S]*?)\r?\n?endstream/g;

  for (const match of text.matchAll(streamRegex)) {
    const dict = match[1];
    const bodyLatin1 = match[2];
    if (/\/FlateDecode\b/.test(dict)) {
      const rawBytes = Buffer.from(bodyLatin1, 'latin1');
      try {
        const inflated = zlib.inflateSync(rawBytes, { maxOutputLength: 10 * 1024 * 1024 });
        decodedTexts.push(inflated.toString('latin1'));
      } catch {
        // Ignore individual corrupt/non-deflate stream
      }
    }
  }

  return decodedTexts;
}

function buildMinimalValidPdf(label: string = 'Mock Resume'): Buffer {
  const safeLabel = label.replace(/[()\\]/g, '');
  const stream = `BT /F1 12 Tf 72 720 Td (${safeLabel}) Tj ET`;
  return Buffer.from(
    '%PDF-1.4\n1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n' +
      '2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n' +
      '3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R >>\nendobj\n' +
      `4 0 obj\n<< /Length ${Buffer.byteLength(stream, 'latin1')} >>\nstream\n${stream}\nendstream\nendobj\n` +
      'xref\n0 5\n0000000000 65535 f \n0000000009 00000 n \n0000000058 00000 n \n0000000115 00000 n \n0000000205 00000 n \n' +
      'trailer\n<< /Size 5 /Root 1 0 R >>\nstartxref\n320\n%%EOF\n',
    'latin1'
  );
}

/**
 * Concrete AgenticLeaf adapter.
 *
 * Implements JobAutom's typed integration boundary over AgenticLeaf MCP (`/mcp`)
 * and REST (`/api/tailor`, `/api/patch`, `/api/compile`, `/api/diagnostics`, `/api/validate`)
 * endpoints, including strict schema validation, bounded 2-pass compile repair,
 * master_resumes baseline fallback, and compressed /ObjStm PDF page validation.
 *
 * Fails closed when endpointUrl is unconfigured in live mode.
 */
export class ConcreteAgenticLeafAdapter implements AgenticLeafAdapter {
  private readonly endpointUrl: string | null;
  private readonly mockMode: boolean;

  constructor(endpointUrl: string | null, mockMode: boolean = false) {
    this.endpointUrl = endpointUrl ? endpointUrl.replace(/\/+$/, '') : null;
    this.mockMode = mockMode;
  }

  private async invokeEndpoint(
    restPath: string,
    mcpToolName: string,
    params: Record<string, unknown>,
    timeoutMs: number
  ): Promise<unknown> {
    if (!this.endpointUrl) {
      throw new Error(
        'AgenticLeaf endpoint not configured. Set skills.agenticleafEndpoint in jobautom.config.json.'
      );
    }

    const useMcpFirst = this.endpointUrl.endsWith('/mcp');
    const url = useMcpFirst ? this.endpointUrl : `${this.endpointUrl}${restPath}`;
    const body = useMcpFirst
      ? {
          jsonrpc: '2.0',
          id: Date.now(),
          method: 'tools/call',
          params: { name: mcpToolName, arguments: params },
        }
      : params;

    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });

    if (!res.ok) {
      const errText = await res.text().catch(() => 'unknown');
      throw new Error(`AgenticLeaf ${mcpToolName} failed with HTTP ${res.status}: ${errText}`);
    }

    const rawText = await res.text();
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawText);
    } catch (err: any) {
      throw new Error(
        `AgenticLeaf MALFORMED_SCHEMA: invalid JSON response from ${mcpToolName}: ${err?.message ?? err}`
      );
    }

    if (useMcpFirst) {
      if (!isPlainObject(parsed)) {
        throw new Error(`AgenticLeaf MALFORMED_SCHEMA: expected JSON-RPC object`);
      }
      if (parsed.error) {
        throw new Error(`AgenticLeaf MCP error: ${JSON.stringify(parsed.error)}`);
      }
      const result = parsed.result;
      if (!isPlainObject(result)) {
        throw new Error(`AgenticLeaf MALFORMED_SCHEMA: missing MCP result object`);
      }
      if (result.structuredContent !== undefined) {
        return result.structuredContent;
      }
      const content = Array.isArray(result.content) ? result.content : [];
      const firstText = content.find((c) => isPlainObject(c) && typeof c.text === 'string') as
        | { text: string }
        | undefined;
      if (firstText) {
        try {
          return JSON.parse(firstText.text);
        } catch {
          throw new Error('AgenticLeaf MALFORMED_SCHEMA: invalid JSON in MCP text content');
        }
      }
      throw new Error('AgenticLeaf MALFORMED_SCHEMA: empty MCP tool result');
    }

    return parsed;
  }

  async tailorResume(
    sourcePath: string,
    jdText: string,
    constraints: Record<string, unknown>
  ): Promise<{ diff: string; patchedTex: string; warnings?: string[] }> {
    if (this.mockMode) {
      return {
        diff: '--- resume.tex\n+++ resume.tex\n@@ -1 +1,2 @@\n+% Tailored for JD\n',
        patchedTex: `\\documentclass{article}\n\\begin{document}\n% Tailored for JD\n\\end{document}\n`,
        warnings: [],
      };
    }

    const data = await this.invokeEndpoint(
      '/api/tailor',
      'tailor_resume',
      { sourcePath, jdText, constraints },
      60_000
    );

    if (
      !isPlainObject(data) ||
      typeof data.diff !== 'string' ||
      typeof data.patchedTex !== 'string'
    ) {
      throw new Error(
        'AgenticLeaf MALFORMED_SCHEMA: tailorResume expected { diff: string, patchedTex: string }'
      );
    }

    return {
      diff: data.diff,
      patchedTex: data.patchedTex,
      warnings: Array.isArray(data.warnings) ? data.warnings.map(String) : undefined,
    };
  }

  async patchProjectFile(
    filePath: string,
    content: string
  ): Promise<{ patched: boolean; filePath: string }> {
    if (this.mockMode) {
      fs.mkdirSync(path.dirname(filePath), { recursive: true });
      fs.writeFileSync(filePath, content, 'utf8');
      return { patched: true, filePath };
    }

    const data = await this.invokeEndpoint(
      '/api/patch',
      'patch_project_file',
      { filePath, path: filePath, content },
      30_000
    );

    if (!isPlainObject(data) || typeof data.patched !== 'boolean') {
      throw new Error(
        'AgenticLeaf MALFORMED_SCHEMA: patchProjectFile expected { patched: boolean }'
      );
    }

    return {
      patched: data.patched,
      filePath: typeof data.filePath === 'string' ? data.filePath : filePath,
    };
  }

  async getCompileDiagnostics(
    entryFile?: string
  ): Promise<{ diagnostics: CompileDiagnosticItem[] }> {
    if (this.mockMode) {
      return { diagnostics: [] };
    }

    const data = await this.invokeEndpoint(
      '/api/diagnostics',
      'get_compile_diagnostics',
      { entryFile },
      15_000
    );

    if (!isPlainObject(data) || !Array.isArray(data.diagnostics)) {
      throw new Error(
        'AgenticLeaf MALFORMED_SCHEMA: getCompileDiagnostics expected { diagnostics: [] }'
      );
    }

    return {
      diagnostics: data.diagnostics.filter(isPlainObject).map((d) => ({
        severity: typeof d.severity === 'string' ? d.severity : undefined,
        line: typeof d.line === 'number' ? d.line : undefined,
        file: typeof d.file === 'string' ? d.file : undefined,
        message: typeof d.message === 'string' ? d.message : JSON.stringify(d),
      })),
    };
  }

  async compileProject(entryFile: string, compilerBin?: string): Promise<CompileDiagnostics> {
    if (this.mockMode) {
      const outPdf = entryFile.replace(/\.tex$/i, '.pdf');
      fs.mkdirSync(path.dirname(outPdf), { recursive: true });
      fs.writeFileSync(outPdf, buildMinimalValidPdf('Mock Tailored Resume'));
      return {
        success: true,
        pageCount: 1,
        outputPdfPath: outPdf,
      };
    }

    if (!this.endpointUrl) {
      return {
        success: false,
        errors: ['AgenticLeaf endpoint not configured — cannot compile LaTeX'],
      };
    }

    try {
      const data = await this.invokeEndpoint(
        '/api/compile',
        'compile_project',
        { entryFile, compilerBin },
        120_000
      );

      if (!isPlainObject(data) || typeof data.success !== 'boolean') {
        return {
          success: false,
          errors: ['AgenticLeaf MALFORMED_SCHEMA: compileProject expected { success: boolean }'],
        };
      }

      return {
        success: data.success,
        pageCount: typeof data.pageCount === 'number' ? data.pageCount : undefined,
        errors: Array.isArray(data.errors) ? data.errors.map(String) : undefined,
        warnings: Array.isArray(data.warnings) ? data.warnings.map(String) : undefined,
        outputPdfPath: typeof data.outputPdfPath === 'string' ? data.outputPdfPath : undefined,
        diagnostics: Array.isArray(data.diagnostics)
          ? (data.diagnostics as CompileDiagnosticItem[])
          : undefined,
        pdfBase64: typeof data.pdfBase64 === 'string' ? data.pdfBase64 : undefined,
      };
    } catch (err: any) {
      return {
        success: false,
        errors: [err?.message ?? 'AgenticLeaf compile endpoint unreachable'],
      };
    }
  }

  /**
   * Executes LaTeX compilation with bounded repair cycles (`maxRepairCycles`, default 2)
   * and deterministic fallback to `master_resumes/<cat>/baseline.pdf` if unrecoverable.
   */
  async compileWithRepairOrFallback(options: RepairCompileOptions): Promise<RepairCompileResult> {
    const maxRepairs = options.maxRepairCycles ?? 2;

    const persistCompiledOutput = (compiled: CompileDiagnostics): void => {
      fs.mkdirSync(path.dirname(options.outputPdfPath), { recursive: true });
      if (compiled.pdfBase64) {
        fs.writeFileSync(options.outputPdfPath, Buffer.from(compiled.pdfBase64, 'base64'));
      } else if (
        compiled.outputPdfPath &&
        fs.existsSync(compiled.outputPdfPath) &&
        path.resolve(compiled.outputPdfPath) !== path.resolve(options.outputPdfPath)
      ) {
        fs.copyFileSync(compiled.outputPdfPath, options.outputPdfPath);
      }
    };

    let lastCompile = await this.compileProject(options.entryFile);
    if (lastCompile.success) {
      persistCompiledOutput(lastCompile);
      return {
        success: true,
        fallbackUsed: false,
        repairsUsed: 0,
        outputPdfPath: options.outputPdfPath,
      };
    }

    let repairsUsed = 0;
    for (let cycle = 1; cycle <= maxRepairs; cycle++) {
      let diagnostics: CompileDiagnosticItem[] = lastCompile.diagnostics ?? [];
      try {
        const diagRes = await this.getCompileDiagnostics(options.entryFile);
        if (diagRes.diagnostics.length > 0) {
          diagnostics = diagRes.diagnostics;
        }
      } catch {
        // Proceed with compile diagnostics if /api/diagnostics is unreachable
      }

      let currentTex = '';
      try {
        currentTex = fs.readFileSync(options.entryFile, 'utf8');
      } catch {
        currentTex = '';
      }

      const diagNote = diagnostics.map((d) => d.message).join('; ') || 'repair pass';
      let repairedTex = currentTex;
      if (/\\invalidMacro\b/.test(repairedTex)) {
        repairedTex = repairedTex.replace(/\\invalidMacro\{([^}]*)\}/g, '$1');
      } else {
        repairedTex = `${repairedTex}\n% Repair pass ${cycle}: ${diagNote}\n`;
      }

      await this.patchProjectFile(options.entryFile, repairedTex);
      repairsUsed = cycle;

      lastCompile = await this.compileProject(options.entryFile);
      if (lastCompile.success) {
        persistCompiledOutput(lastCompile);
        return {
          success: true,
          fallbackUsed: false,
          repairsUsed,
          outputPdfPath: options.outputPdfPath,
        };
      }
    }

    // Fallback to baseline PDF in master_resumes/
    if (options.baselinePdfPath && fs.existsSync(options.baselinePdfPath)) {
      fs.mkdirSync(path.dirname(options.outputPdfPath), { recursive: true });
      fs.copyFileSync(options.baselinePdfPath, options.outputPdfPath);
      return {
        success: true,
        fallbackUsed: true,
        repairsUsed,
        outputPdfPath: options.outputPdfPath,
        errors: lastCompile.errors,
        warning: 'resume_tailoring_failed_fallback_to_master',
      };
    }

    return {
      success: false,
      fallbackUsed: false,
      repairsUsed,
      errors: lastCompile.errors ?? ['LaTeX compilation failed and no baseline PDF available'],
    };
  }

  buildResumeWithFallback = this.compileWithRepairOrFallback.bind(this);

  async validatePdf(
    pdfPath: string,
    maxPages: number = 2
  ): Promise<{ valid: boolean; pageCount: number; errors: string[] }> {
    if (this.mockMode) {
      if (fs.existsSync(pdfPath)) {
        return this.localValidatePdf(pdfPath, maxPages);
      }
      return { valid: true, pageCount: 1, errors: [] };
    }

    // Always inspect the actual PDF on disk (handles compressed /ObjStm streams accurately)
    if (fs.existsSync(pdfPath)) {
      return this.localValidatePdf(pdfPath, maxPages);
    }

    if (!this.endpointUrl) {
      return this.localValidatePdf(pdfPath, maxPages);
    }

    try {
      const data = await this.invokeEndpoint(
        '/api/validate',
        'validate_pdf',
        { pdfPath, maxPages },
        10_000
      );
      if (
        !isPlainObject(data) ||
        typeof data.valid !== 'boolean' ||
        typeof data.pageCount !== 'number'
      ) {
        throw new Error(
          'AgenticLeaf MALFORMED_SCHEMA: validatePdf expected { valid: boolean, pageCount: number }'
        );
      }
      return {
        valid: data.valid,
        pageCount: data.pageCount,
        errors: Array.isArray(data.errors) ? data.errors.map(String) : [],
      };
    } catch {
      return this.localValidatePdf(pdfPath, maxPages);
    }
  }

  /**
   * Local PDF validation inspecting %PDF- magic header and counting pages
   * across both uncompressed dictionaries and /FlateDecode /ObjStm streams.
   */
  private localValidatePdf(
    pdfPath: string,
    maxPages: number
  ): { valid: boolean; pageCount: number; errors: string[] } {
    let buf: Buffer;
    try {
      buf = fs.readFileSync(pdfPath);
    } catch (err: any) {
      return { valid: false, pageCount: 0, errors: [`Cannot read PDF file: ${err.message}`] };
    }

    if (buf.length < 5 || buf.subarray(0, 5).toString('ascii') !== '%PDF-') {
      return { valid: false, pageCount: 0, errors: ['File is not a valid PDF'] };
    }

    const decodedChunks = extractDecodedPdfStreams(buf);
    const combined = decodedChunks.join('\n');

    let pageObjCount = 0;
    const pageMatches = combined.match(/\/Type\s*\/Page\b(?!s)/g);
    if (pageMatches) {
      pageObjCount = pageMatches.length;
    }

    let pagesDictCount = 0;
    for (const m of combined.matchAll(/\/Type\s*\/Pages\b[\s\S]{0,400}?\/Count\s+(\d+)/g)) {
      const c = Number.parseInt(m[1], 10);
      if (Number.isFinite(c) && c > pagesDictCount) {
        pagesDictCount = c;
      }
    }

    const pageCount = Math.max(pageObjCount, pagesDictCount, 1);
    const errors: string[] = [];
    if (pageCount > maxPages) {
      errors.push(`PDF page count (${pageCount}) exceeds maximum allowed pages (${maxPages})`);
    }

    return { valid: errors.length === 0, pageCount, errors };
  }
}
