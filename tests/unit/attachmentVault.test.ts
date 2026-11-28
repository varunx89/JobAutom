import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import {
  isValidPdfBuffer,
  isValidZipBuffer,
  inspectZipBuffer,
  stageAttachment,
} from '../../src/telegram/attachmentVault.ts';

test('AttachmentVault: PDF Magic Bytes and Validation', () => {
  const validPdf = Buffer.from('%PDF-1.4\n%âãÏÓ\n1 0 obj\n<<>>\nendobj\ntrailer\n<<>>\n%%EOF');
  assert.equal(isValidPdfBuffer(validPdf), true);

  const corruptedPdf = Buffer.from('NOT_A_PDF_FILE_HEADER');
  assert.equal(isValidPdfBuffer(corruptedPdf), false);

  const tmpDir = path.join(os.tmpdir(), `jobautom-vault-test-${Date.now()}`);
  const validRes = stageAttachment(validPdf, 'resume.pdf', tmpDir);
  assert.equal(validRes.valid, true);
  assert.equal(validRes.attachment?.type, 'PDF');
  assert.ok(fs.existsSync(validRes.attachment!.stagedPath));

  const invalidRes = stageAttachment(corruptedPdf, 'corrupted.pdf', tmpDir);
  assert.equal(invalidRes.valid, false);
  assert.ok(invalidRes.errors[0].includes('valid PDF signature'));

  // Cleanup
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('AttachmentVault: ZIP Security and Inspection', () => {
  // Construct a minimal valid ZIP in memory
  // Local file header: PK\x03\x04
  function createZipBuffer(fileName: string, content: string = 'test'): Buffer {
    const fnBuf = Buffer.from(fileName, 'utf8');
    const contentBuf = Buffer.from(content, 'utf8');

    const header = Buffer.alloc(30);
    header.writeUInt32LE(0x04034b50, 0); // PK\x03\x04
    header.writeUInt16LE(20, 4); // version needed
    header.writeUInt16LE(0, 6); // general purpose bit
    header.writeUInt16LE(0, 8); // compression method (stored)
    header.writeUInt16LE(0, 10); // mod time
    header.writeUInt16LE(0, 12); // mod date
    header.writeUInt32LE(0, 14); // crc32
    header.writeUInt32LE(contentBuf.length, 18); // compressed size
    header.writeUInt32LE(contentBuf.length, 22); // uncompressed size
    header.writeUInt16LE(fnBuf.length, 26); // file name length
    header.writeUInt16LE(0, 28); // extra field length

    return Buffer.concat([header, fnBuf, contentBuf]);
  }

  // 1. Valid LaTeX ZIP with main.tex
  const validZip = createZipBuffer('main.tex', '\\documentclass{article}\n\\begin{document}Hello\\end{document}');
  assert.equal(isValidZipBuffer(validZip), true);
  const insp1 = inspectZipBuffer(validZip);
  assert.equal(insp1.safe, true);
  assert.equal(insp1.hasTex, true);

  // 2. Directory traversal attempt: ../evil.tex
  const traversalZip = createZipBuffer('../evil.tex');
  const insp2 = inspectZipBuffer(traversalZip);
  assert.equal(insp2.safe, false);
  assert.ok(insp2.errors.some((e) => e.includes('Directory traversal attack')));

  // 3. Executable file in ZIP: script.sh
  const exeZip = createZipBuffer('script.sh');
  const insp3 = inspectZipBuffer(exeZip);
  assert.equal(insp3.safe, false);
  assert.ok(insp3.errors.some((e) => e.includes('Disallowed executable file type')));

  // 4. Staging validation
  const tmpDir = path.join(os.tmpdir(), `jobautom-zip-test-${Date.now()}`);
  const stagedSuccess = stageAttachment(validZip, 'custom_resume.zip', tmpDir);
  assert.equal(stagedSuccess.valid, true);
  assert.equal(stagedSuccess.attachment?.type, 'LATEX_ZIP');

  fs.rmSync(tmpDir, { recursive: true, force: true });
});
