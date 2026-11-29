import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import {
  isValidPdfBuffer,
  isValidZipBuffer,
  inspectPdfBuffer,
  inspectZipBuffer,
  stageAttachment,
} from '../../src/telegram/attachmentVault.ts';
import {
  buildZipArchive,
  compressedStreamPdf,
  corruptedTruncatedPdf,
  encryptedPdf,
  oversizedPdf,
  scannedNonSearchablePdf,
  validLatexZip,
  validPdf,
  zipBombRealDeflate,
  zipDisallowedExt,
  zipEncryptedFlag,
  zipNestedArchive,
  zipNoTex,
  zipSymlink,
  zipTraversalBackslash,
  zipTraversalPosix,
} from '../fixtures/attachmentGenerator.ts';

test('AttachmentVault: PDF Security, Page Count, ObjStm & Searchable Text Validation (TC-03, AS-12, R1-18)', (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jobautom-pdf-vault-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  // 1. Valid 1-page and 2-page searchable PDFs pass and stage with mode 0600
  const pdf1 = validPdf(1);
  assert.equal(isValidPdfBuffer(pdf1), true);
  const res1 = stageAttachment(pdf1, 'resume_1p.pdf', tmpDir);
  assert.equal(res1.valid, true);
  assert.equal(res1.attachment?.type, 'PDF');
  assert.ok(fs.existsSync(res1.attachment!.stagedPath));
  assert.equal(fs.statSync(res1.attachment!.stagedPath).mode & 0o777, 0o600);

  const pdf2 = validPdf(2);
  assert.equal(stageAttachment(pdf2, 'resume_2p.pdf', tmpDir).valid, true);

  // 2. Compressed /ObjStm 2-page PDF passes while 3-page /ObjStm PDF fails
  assert.equal(inspectPdfBuffer(compressedStreamPdf(2)).valid, true);
  assert.equal(inspectPdfBuffer(compressedStreamPdf(3)).valid, false);

  // 3. Invalid PDF vectors must reject
  const badVectors: Array<[string, Buffer]> = [
    ['non-pdf header', Buffer.from('NOT_A_PDF_FILE_HEADER')],
    ['corrupted/truncated', corruptedTruncatedPdf()],
    ['encrypted /Encrypt', encryptedPdf()],
    ['oversized >20MB', oversizedPdf(21 * 1024 * 1024)],
    ['scanned non-searchable', scannedNonSearchablePdf()],
    ['3-page >2 pages', validPdf(3)],
  ];
  for (const [label, buf] of badVectors) {
    const res = stageAttachment(buf, 'bad.pdf', tmpDir);
    assert.equal(res.valid, false, `Expected PDF rejection for ${label}`);
    assert.ok(res.errors.length > 0);
  }
});

test('AttachmentVault: ZIP Central Directory Security & Data-Descriptor Bomb Defense (TC-03, AS-11)', (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jobautom-zip-vault-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  // 1. Valid LaTeX ZIP passes & stages with mode 0600
  const goodZip = validLatexZip();
  assert.equal(isValidZipBuffer(goodZip), true);
  const goodInsp = inspectZipBuffer(goodZip);
  assert.equal(goodInsp.safe, true);
  assert.equal(goodInsp.hasTex, true);

  const staged = stageAttachment(goodZip, 'custom_resume.zip', tmpDir);
  assert.equal(staged.valid, true);
  assert.equal(staged.attachment?.type, 'LATEX_ZIP');
  assert.equal(fs.statSync(staged.attachment!.stagedPath).mode & 0o777, 0o600);

  // 2. Malicious ZIP vectors must all reject
  const maliciousVectors: Array<[string, Buffer]> = [
    ['POSIX traversal ../', zipTraversalPosix()],
    ['Backslash traversal ..\\', zipTraversalBackslash()],
    [
      'Absolute path',
      buildZipArchive([
        { name: 'main.tex', data: Buffer.from('\\documentclass{article}') },
        { name: '/etc/passwd', data: Buffer.from('root:x:0:0') },
      ]),
    ],
    [
      'Drive letter path',
      buildZipArchive([
        { name: 'main.tex', data: Buffer.from('\\documentclass{article}') },
        { name: 'C:\\evil.tex', data: Buffer.from('bad') },
      ]),
    ],
    ['Unix symlink S_IFLNK', zipSymlink()],
    ['Encrypted flag 0x01', zipEncryptedFlag()],
    ['Nested inner.zip', zipNestedArchive()],
    ['Disallowed .sh', zipDisallowedExt('.sh')],
    ['Disallowed .ps1', zipDisallowedExt('.ps1')],
    ['Disallowed .jar', zipDisallowedExt('.jar')],
    ['Disallowed .py', zipDisallowedExt('.py')],
    ['Data-descriptor 60MB real-deflate ZIP bomb', zipBombRealDeflate()],
    ['Missing EOCD / header-only ZIP', goodZip.subarray(0, 60)],
  ];

  for (const [label, buf] of maliciousVectors) {
    const insp = inspectZipBuffer(buf);
    assert.equal(insp.safe, false, `Expected inspectZipBuffer rejection for ${label}`);
    assert.ok(insp.errors.length > 0);
  }

  // 3. No .tex inside ZIP rejected by stageAttachment
  const noTexRes = stageAttachment(zipNoTex(), 'notex.zip', tmpDir);
  assert.equal(noTexRes.valid, false);
  assert.ok(noTexRes.errors.some((e) => /\.tex/i.test(e)));
});

test('AttachmentVault Regression: EOCD Undercount, Local-vs-CD Filename Mismatch & Whitespace-Only PDF Operators', () => {
  // 1. EOCD totalEntries mismatch hiding a second malicious CD entry
  const twoEntryZip = buildZipArchive([
    { name: 'main.tex', data: Buffer.from('\\documentclass{article}\\begin{document}Hi\\end{document}') },
    { name: '../../evil.ps1', data: Buffer.from('Write-Host pwn') },
  ]);
  const eocdOffset = twoEntryZip.length - 22;
  const tamperedEocdCount = Buffer.from(twoEntryZip);
  tamperedEocdCount.writeUInt16LE(1, eocdOffset + 8);
  tamperedEocdCount.writeUInt16LE(1, eocdOffset + 10);
  const eocdMismatchRes = inspectZipBuffer(tamperedEocdCount);
  assert.equal(eocdMismatchRes.safe, false);
  assert.ok(eocdMismatchRes.errors.some((e) => /Central Directory size mismatch/i.test(e)));

  // Also reject diskEntries !== totalEntries
  const tamperedDiskEntries = Buffer.from(twoEntryZip);
  tamperedDiskEntries.writeUInt16LE(1, eocdOffset + 8);
  const diskMismatchRes = inspectZipBuffer(tamperedDiskEntries);
  assert.equal(diskMismatchRes.safe, false);

  // 2. Local File Header filename mismatch vs Central Directory filename
  const mismatchZip = buildZipArchive([
    { name: '../../sh', data: Buffer.from('\\documentclass{article}\\begin{document}Hi\\end{document}') },
  ]);
  const mismatchCdOffset = mismatchZip.readUInt32LE(mismatchZip.length - 22 + 16);
  Buffer.from('main.tex', 'utf8').copy(mismatchZip, mismatchCdOffset + 46);
  const localMismatchRes = inspectZipBuffer(mismatchZip);
  assert.equal(localMismatchRes.safe, false);
  assert.ok(localMismatchRes.errors.some((e) => /Local file header filename mismatch/i.test(e)));

  // 3. PDF whitespace-only text operators must be rejected as non-searchable
  const makeStreamPdf = (streamBody: string): Buffer => {
    const objs = [
      '<< /Type /Catalog /Pages 2 0 R >>',
      '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
      '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R >>',
      `<< /Length ${Buffer.byteLength(streamBody, 'latin1')} >>\nstream\n${streamBody}\nendstream`,
    ];
    const header = '%PDF-1.4\n';
    const offsets: number[] = [0];
    let pos = Buffer.byteLength(header, 'latin1');
    const chunks = [header];
    objs.forEach((body, idx) => {
      offsets.push(pos);
      const entry = `${idx + 1} 0 obj\n${body}\nendobj\n`;
      chunks.push(entry);
      pos += Buffer.byteLength(entry, 'latin1');
    });
    const xrefStart = pos;
    let xref = `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n`;
    for (let i = 1; i <= objs.length; i++) {
      xref += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`;
    }
    xref += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xrefStart}\n%%EOF\n`;
    chunks.push(xref);
    return Buffer.from(chunks.join(''), 'latin1');
  };

  for (const wsStream of [
    'BT /F1 12 Tf 72 720 Td (   ) Tj ET',
    'BT /F1 12 Tf 72 720 Td [ () (   ) ] TJ ET',
    'BT /F1 12 Tf 72 720 Td <2020> Tj ET',
    'BT /F1 12 Tf 72 720 Td [ <0020> -50 (\\040\\t) ] TJ ET',
    'BT /F1 12 Tf 72 720 Td (\\000\\000) Tj ET',
    'BT /F1 12 Tf 72 720 Td (\\013) Tj ET',
    'BT /F1 12 Tf 72 720 Td (\\0) Tj ET',
  ]) {
    const res = inspectPdfBuffer(makeStreamPdf(wsStream));
    assert.equal(res.searchable, false, `Expected non-searchable for: ${wsStream}`);
    assert.equal(res.valid, false);
  }

  for (const realStream of [
    'BT /F1 12 Tf 72 720 Td <48656c6c6f> Tj ET',
    'BT /F1 12 Tf 72 720 Td [ () -20 (Hello) ] TJ ET',
    'BT /F1 12 Tf 72 720 Td (\\101\\102) Tj ET',
    'BT /F1 12 Tf 72 720 Td (\\\\000) Tj ET',
  ]) {
    const res = inspectPdfBuffer(makeStreamPdf(realStream));
    assert.equal(res.searchable, true, `Expected searchable for: ${realStream}`);
    assert.equal(res.valid, true);
  }

  // 4. Local File Header vs Central Directory encryption bit & compression method mismatch
  const localFlagTampered = buildZipArchive([
    { name: 'main.tex', data: Buffer.from('\\documentclass{article}\\begin{document}Hi\\end{document}') },
  ]);
  localFlagTampered.writeUInt16LE(0x0001, 6); // Set encryption bit on LFH while CD has 0x0000
  const localFlagRes = inspectZipBuffer(localFlagTampered);
  assert.equal(localFlagRes.safe, false);
  assert.ok(localFlagRes.errors.some((e) => /Encrypted ZIP/i.test(e)));

  const localMethodTampered = buildZipArchive([
    { name: 'main.tex', data: Buffer.from('\\documentclass{article}\\begin{document}Hi\\end{document}'), method: 8 },
  ]);
  localMethodTampered.writeUInt16LE(0, 8); // Set method=0 on LFH while CD has method=8
  const localMethodRes = inspectZipBuffer(localMethodTampered);
  assert.equal(localMethodRes.safe, false);
  assert.ok(localMethodRes.errors.some((e) => /compression method mismatch/i.test(e)));

  // Legitimate streaming 0x08 data-descriptor flag difference must NOT be rejected
  const streamingDiffZip = buildZipArchive([
    {
      name: 'main.tex',
      data: Buffer.from('\\documentclass{article}\\begin{document}Hi\\end{document}'),
      useDataDescriptor: true,
    },
  ]);
  // Clear 0x08 in CD while keeping 0x08 in LFH (or vice versa)
  const streamingCdOff = streamingDiffZip.readUInt32LE(streamingDiffZip.length - 22 + 16);
  streamingDiffZip.writeUInt16LE(0x0000, streamingCdOff + 8);
  assert.equal(inspectZipBuffer(streamingDiffZip).safe, true);
});
