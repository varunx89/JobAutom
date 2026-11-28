import fs from 'node:fs';
import path from 'node:path';
import type { AgenticLeafAdapter, CompileDiagnostics } from './types.ts';

export class ConcreteAgenticLeafAdapter implements AgenticLeafAdapter {
  private endpointUrl: string;
  private mockMode: boolean;

  constructor(endpointUrl: string, mockMode: boolean = false) {
    this.endpointUrl = endpointUrl;
    this.mockMode = mockMode;
  }

  async tailorResume(
    sourcePath: string,
    jdText: string,
    constraints: Record<string, unknown>
  ): Promise<{ diff: string; patchedTex: string }> {
    if (this.mockMode || !this.endpointUrl) {
      const original = fs.existsSync(sourcePath) ? fs.readFileSync(sourcePath, 'utf8') : '';
      const patchedTex = original + '\n% Tailored for JD keywords\n';
      return {
        diff: '--- resume.tex\n+++ resume.tex\n@@ -1,1 +1,2 @@\n+% Tailored for JD keywords\n',
        patchedTex,
      };
    }

    const res = await fetch(`${this.endpointUrl}/api/tailor`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sourcePath, jdText, constraints }),
    });

    if (!res.ok) {
      throw new Error(`AgenticLeaf tailor failed with HTTP ${res.status}`);
    }

    return (await res.json()) as any;
  }

  async compileProject(entryFile: string, compilerBin?: string): Promise<CompileDiagnostics> {
    if (this.mockMode) {
      const outDir = path.dirname(entryFile);
      const pdfPath = path.join(outDir, 'resume.pdf');
      fs.writeFileSync(pdfPath, Buffer.from('%PDF-1.4 Mock Compiled PDF'));
      return {
        success: true,
        pageCount: 1,
        outputPdfPath: pdfPath,
      };
    }

    // Call local AgenticLeaf MCP/REST or CLI compiler
    const res = await fetch(`${this.endpointUrl}/api/compile`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ entryFile, compilerBin }),
    }).catch(() => null);

    if (!res || !res.ok) {
      // Return diagnostics indicating compiler failure (allowing self-healing or baseline fallback)
      return {
        success: false,
        errors: ['AgenticLeaf compilation endpoint unreachable or compiler exited non-zero'],
      };
    }

    return (await res.json()) as any;
  }

  async validatePdf(pdfPath: string, maxPages: number = 2): Promise<{ valid: boolean; pageCount: number; errors: string[] }> {
    if (!fs.existsSync(pdfPath)) {
      return { valid: false, pageCount: 0, errors: [`PDF file does not exist: ${pdfPath}`] };
    }

    const buf = fs.readFileSync(pdfPath);
    if (buf.length < 5 || buf.subarray(0, 5).toString('ascii') !== '%PDF-') {
      return { valid: false, pageCount: 0, errors: ['File is not a valid PDF'] };
    }

    // Simple page count heuristic: count "/Type /Page" occurrences (avoiding /Pages)
    const content = buf.toString('latin1');
    const matches = content.match(/\/Type\s*\/Page\b/g);
    const count = matches ? matches.length : 1;

    const errors: string[] = [];
    if (count > maxPages) {
      errors.push(`PDF page count (${count}) exceeds maximum allowed pages (${maxPages})`);
    }

    return {
      valid: errors.length === 0,
      pageCount: count,
      errors,
    };
  }
}
