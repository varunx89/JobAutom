import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildZipBuffer } from '../../src/archiver/zipPackager.ts';
import { readZipEntry, readZipIndex } from '../../src/archiver/zipReader.ts';

test('zipReader reads Central Directory and extracts Stored/Deflate entries without disk extraction', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jobautom-zipreader-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const prefix = '2026-12-05_Acme_SWE_12345678';
  const pdfBytes = Buffer.from('%PDF-1.4\n1 0 obj\n<< /Type /Catalog >>\nendobj\n', 'utf8');
  const repeatedLog = Buffer.from('INFO starting step\n'.repeat(250), 'utf8');

  const entries = new Map<string, Buffer>([
    [`${prefix}/JD.md`, Buffer.from('# Software Engineer\nBuild distributed services.', 'utf8')],
    [`${prefix}/resume.pdf`, pdfBytes],
    [`${prefix}/logs/agy_stderr.log`, Buffer.alloc(0)],
    [`${prefix}/logs/session_output.log`, repeatedLog],
  ]);

  const zipBuf = buildZipBuffer(entries);
  const zipPath = path.join(tmpDir, 'test_archive.zip');
  fs.writeFileSync(zipPath, zipBuf);

  const index = await readZipIndex(zipPath);
  assert.equal(index.fileSizeBytes, zipBuf.length);
  assert.equal(index.entries.length, 4);

  const jdInfo = index.entries.find((e) => e.displayPath === 'JD.md');
  assert.ok(jdInfo);
  assert.equal(jdInfo.name, `${prefix}/JD.md`);

  const emptyErrInfo = index.entries.find((e) => e.displayPath === 'logs/agy_stderr.log');
  assert.ok(emptyErrInfo);
  assert.equal(emptyErrInfo.method, 0);
  assert.equal(emptyErrInfo.uncompressedSize, 0);

  // Read via clean displayPath
  const jdRead = await readZipEntry(zipPath, 'JD.md');
  assert.ok(jdRead);
  assert.equal(jdRead.truncated, false);
  assert.equal(jdRead.data.toString('utf8'), '# Software Engineer\nBuild distributed services.');

  // Read via exact ZIP entry name
  const pdfRead = await readZipEntry(zipPath, `${prefix}/resume.pdf`);
  assert.ok(pdfRead);
  assert.equal(pdfRead.data.equals(pdfBytes), true);

  // Read empty Stored entry
  const emptyRead = await readZipEntry(zipPath, 'logs/agy_stderr.log');
  assert.ok(emptyRead);
  assert.equal(emptyRead.data.length, 0);

  // Respect maxBytes truncation cap on compressed stream
  const cappedLog = await readZipEntry(zipPath, 'logs/session_output.log', { maxBytes: 64 });
  assert.ok(cappedLog);
  assert.equal(cappedLog.truncated, true);
  assert.equal(cappedLog.data.length, 64);

  // Reject path traversal queries
  assert.equal(await readZipEntry(zipPath, '../secret.txt'), null);
  assert.equal(await readZipEntry(zipPath, '/etc/passwd'), null);
  assert.equal(await readZipEntry(zipPath, 'missing.txt'), null);
});
