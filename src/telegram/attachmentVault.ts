import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

export interface StagedAttachment {
  type: 'PDF' | 'LATEX_ZIP';
  originalFilename: string;
  sha256: string;
  fileSizeBytes: number;
  stagedPath: string;
  extractedDir?: string;
}

export interface AttachmentValidationResult {
  valid: boolean;
  errors: string[];
  attachment?: StagedAttachment;
}

export const MAX_ATTACHMENT_BYTES = 20 * 1024 * 1024; // 20 MiB Bot API cap (CONF-13)
export const MAX_UNCOMPRESSED_ZIP_BYTES = 50 * 1024 * 1024; // 50 MiB
export const MAX_ZIP_FILE_COUNT = 200;
export const MAX_PDF_PAGES = 2;

const DISALLOWED_EXTENSIONS = new Set([
  '.exe',
  '.sh',
  '.bat',
  '.cmd',
  '.ps1',
  '.psm1',
  '.bin',
  '.dll',
  '.so',
  '.dylib',
  '.elf',
  '.py',
  '.js',
  '.mjs',
  '.cjs',
  '.vbs',
  '.vbe',
  '.msi',
  '.jar',
  '.war',
  '.scr',
  '.pif',
  '.com',
  '.rb',
  '.pl',
  '.php',
  '.apk',
  '.deb',
  '.rpm',
]);

const NESTED_ARCHIVE_EXTENSIONS = new Set([
  '.zip',
  '.tar',
  '.gz',
  '.tgz',
  '.bz2',
  '.xz',
  '.7z',
  '.rar',
  '.zst',
  '.lz4',
]);

/**
 * Validates PDF magic bytes (%PDF-).
 */
export function isValidPdfBuffer(buf: Buffer): boolean {
  if (buf.length < 5) return false;
  return buf.subarray(0, 5).toString('ascii') === '%PDF-';
}

/**
 * Validates ZIP magic bytes (PK\x03\x04).
 */
export function isValidZipBuffer(buf: Buffer): boolean {
  if (buf.length < 4) return false;
  return buf[0] === 0x50 && buf[1] === 0x4b && buf[2] === 0x03 && buf[3] === 0x04;
}

function findEocdOffset(buf: Buffer): number {
  const minOffset = Math.max(0, buf.length - 65557);
  for (let i = buf.length - 22; i >= minOffset; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      const commentLen = buf.readUInt16LE(i + 20);
      if (i + 22 + commentLen === buf.length) {
        return i;
      }
    }
  }
  return -1;
}

/**
 * Inspects ZIP archive buffer via EOCD + Central Directory + bounded real decompression:
 * - Rejects truncated/corrupt/multi-disk ZIPs without valid EOCD + CD
 * - Rejects encryption flags (0x01) / strong encryption (method 99)
 * - Rejects POSIX/Windows path traversal (../, ..\, /, C:\, NUL bytes)
 * - Rejects Unix symlinks (S_IFLNK = 0o120000)
 * - Rejects nested archives and executable/script extensions
 * - Defeats data-descriptor (0x08) & spoofed-size ZIP bombs via bounded zlib.inflateRawSync + CRC32 check
 */
export function inspectZipBuffer(buf: Buffer): {
  safe: boolean;
  errors: string[];
  hasTex: boolean;
  fileList: string[];
} {
  const errors: string[] = [];
  const fileList: string[] = [];
  let hasTex = false;

  if (buf.length > MAX_ATTACHMENT_BYTES) {
    return {
      safe: false,
      errors: [`CORRUPTED_ATTACHMENT: ZIP size (${buf.length} bytes) exceeds 20 MiB limit`],
      hasTex: false,
      fileList: [],
    };
  }

  if (!isValidZipBuffer(buf)) {
    return {
      safe: false,
      errors: ['CORRUPTED_ATTACHMENT: Invalid ZIP magic bytes'],
      hasTex: false,
      fileList: [],
    };
  }

  const eocdOffset = findEocdOffset(buf);
  if (eocdOffset === -1) {
    return {
      safe: false,
      errors: ['CORRUPTED_ATTACHMENT: Missing or invalid ZIP End of Central Directory (EOCD)'],
      hasTex: false,
      fileList: [],
    };
  }

  const diskNum = buf.readUInt16LE(eocdOffset + 4);
  const cdDisk = buf.readUInt16LE(eocdOffset + 6);
  const diskEntries = buf.readUInt16LE(eocdOffset + 8);
  const totalEntries = buf.readUInt16LE(eocdOffset + 10);
  const cdSize = buf.readUInt32LE(eocdOffset + 12);
  const cdOffset = buf.readUInt32LE(eocdOffset + 16);

  if (diskNum !== 0 || cdDisk !== 0 || diskEntries !== totalEntries) {
    return {
      safe: false,
      errors: ['CORRUPTED_ATTACHMENT: Multi-disk or mismatched EOCD entry count in ZIP archive'],
      hasTex: false,
      fileList: [],
    };
  }

  if (totalEntries > MAX_ZIP_FILE_COUNT) {
    return {
      safe: false,
      errors: [`Excessive file count in archive (${totalEntries} exceeds ${MAX_ZIP_FILE_COUNT})`],
      hasTex: false,
      fileList: [],
    };
  }

  if (cdOffset + cdSize > eocdOffset) {
    return {
      safe: false,
      errors: ['CORRUPTED_ATTACHMENT: ZIP Central Directory exceeds archive bounds'],
      hasTex: false,
      fileList: [],
    };
  }

  let cdPos = cdOffset;
  let totalUncompressed = 0;
  let brokeEarly = false;

  for (let entryIdx = 0; entryIdx < totalEntries; entryIdx++) {
    if (cdPos + 46 > cdOffset + cdSize || buf.readUInt32LE(cdPos) !== 0x02014b50) {
      errors.push('CORRUPTED_ATTACHMENT: Invalid Central Directory header');
      brokeEarly = true;
      break;
    }

    const versionMadeBy = buf.readUInt16LE(cdPos + 4);
    const flags = buf.readUInt16LE(cdPos + 8);
    const method = buf.readUInt16LE(cdPos + 10);
    const cdCrc32 = buf.readUInt32LE(cdPos + 16) >>> 0;
    const cdCompSize = buf.readUInt32LE(cdPos + 20);
    const cdUncompSize = buf.readUInt32LE(cdPos + 24);
    const nameLen = buf.readUInt16LE(cdPos + 28);
    const extraLen = buf.readUInt16LE(cdPos + 30);
    const commentLen = buf.readUInt16LE(cdPos + 32);
    const extAttrs = buf.readUInt32LE(cdPos + 38);
    const localOffset = buf.readUInt32LE(cdPos + 42);

    const nameStart = cdPos + 46;
    if (nameStart + nameLen + extraLen + commentLen > cdOffset + cdSize) {
      errors.push('CORRUPTED_ATTACHMENT: Truncated Central Directory entry');
      brokeEarly = true;
      break;
    }

    const fileName = buf.subarray(nameStart, nameStart + nameLen).toString('utf8');
    cdPos = nameStart + nameLen + extraLen + commentLen;
    fileList.push(fileName);

    // 1. Encryption check
    if ((flags & 0x0001) !== 0 || method === 99) {
      errors.push(`Encrypted ZIP archive rejected (entry: ${fileName})`);
      continue;
    }

    // 2. Traversal / unsafe path check (POSIX + Windows)
    if (
      fileName.includes('\0') ||
      fileName.includes('..') ||
      fileName.includes('\\') ||
      fileName.startsWith('/') ||
      /^[a-zA-Z]:/.test(fileName) ||
      path.isAbsolute(fileName)
    ) {
      errors.push(`Directory traversal attack detected in ZIP: ${fileName}`);
    }

    // 3. Symlink check (Unix external attributes high 16 bits, S_IFLNK = 0o120000)
    const creatorOs = (versionMadeBy >> 8) & 0xff;
    const unixMode = (extAttrs >>> 16) & 0o170000;
    if ((creatorOs === 3 || creatorOs === 19 || unixMode !== 0) && unixMode === 0o120000) {
      errors.push(`Symlink entry detected in ZIP: ${fileName}`);
    }

    const isDir = fileName.endsWith('/');
    if (!isDir) {
      const ext = path.extname(fileName).toLowerCase();
      if (NESTED_ARCHIVE_EXTENSIONS.has(ext)) {
        errors.push(`Nested archive not permitted in ZIP: ${fileName}`);
      }
      if (DISALLOWED_EXTENSIONS.has(ext)) {
        errors.push(`Disallowed executable file type detected in archive: ${fileName}`);
      }
      if (ext === '.tex') {
        hasTex = true;
      }
    }

    // 4. Locate local header and verify flags/method/filename + true decompressed payload size
    if (localOffset + 30 > cdOffset || buf.readUInt32LE(localOffset) !== 0x04034b50) {
      errors.push(`CORRUPTED_ATTACHMENT: Invalid local file header for '${fileName}'`);
      brokeEarly = true;
      break;
    }

    const localFlags = buf.readUInt16LE(localOffset + 6);
    const localMethod = buf.readUInt16LE(localOffset + 8);
    if ((localFlags & 0x0001) !== 0 || (localFlags & 0x0001) !== (flags & 0x0001)) {
      errors.push(`Encrypted ZIP archive rejected (local header encryption flag on '${fileName}')`);
      brokeEarly = true;
      break;
    }
    if (localMethod !== method) {
      errors.push(
        `CORRUPTED_ATTACHMENT: Local file header compression method mismatch (CD=${method}, local=${localMethod}) for '${fileName}'`
      );
      brokeEarly = true;
      break;
    }

    const localNameLen = buf.readUInt16LE(localOffset + 26);
    const localExtraLen = buf.readUInt16LE(localOffset + 28);
    if (localOffset + 30 + localNameLen > cdOffset) {
      errors.push(`CORRUPTED_ATTACHMENT: Local file header filename exceeds archive bounds for '${fileName}'`);
      brokeEarly = true;
      break;
    }
    const localFileName = buf.subarray(localOffset + 30, localOffset + 30 + localNameLen).toString('utf8');
    if (localFileName !== fileName) {
      errors.push(
        `CORRUPTED_ATTACHMENT: Local file header filename mismatch (CD='${fileName}', local='${localFileName}')`
      );
      brokeEarly = true;
      break;
    }

    const dataStart = localOffset + 30 + localNameLen + localExtraLen;
    if (dataStart + cdCompSize > cdOffset) {
      errors.push(`CORRUPTED_ATTACHMENT: Entry '${fileName}' payload exceeds archive bounds`);
      brokeEarly = true;
      break;
    }

    const remainingBudget = MAX_UNCOMPRESSED_ZIP_BYTES - totalUncompressed;
    if (cdUncompSize > remainingBudget) {
      errors.push(
        `Zip bomb detected: declared uncompressed size exceeds ${MAX_UNCOMPRESSED_ZIP_BYTES / (1024 * 1024)}MB`
      );
      brokeEarly = true;
      break;
    }

    const slice = buf.subarray(dataStart, dataStart + cdCompSize);
    if (method === 0) {
      if (slice.length !== cdUncompSize || slice.length > remainingBudget) {
        errors.push(`Zip bomb or size mismatch in stored entry '${fileName}'`);
        brokeEarly = true;
        break;
      }
      const actualCrc = zlib.crc32(slice) >>> 0;
      if (actualCrc !== cdCrc32) {
        errors.push(`CORRUPTED_ATTACHMENT: CRC32 mismatch on '${fileName}'`);
        brokeEarly = true;
        break;
      }
      totalUncompressed += slice.length;
    } else if (method === 8) {
      let inflated: Buffer;
      try {
        inflated = zlib.inflateRawSync(slice, { maxOutputLength: remainingBudget + 1 });
      } catch (err: any) {
        if (err?.code === 'ERR_BUFFER_TOO_LARGE') {
          errors.push(
            `Zip bomb detected: true decompressed size exceeds ${MAX_UNCOMPRESSED_ZIP_BYTES / (1024 * 1024)}MB`
          );
        } else {
          errors.push(`CORRUPTED_ATTACHMENT: Failed to deflate '${fileName}': ${err?.message || err}`);
        }
        brokeEarly = true;
        break;
      }

      if (inflated.length > remainingBudget) {
        errors.push(
          `Zip bomb detected: true decompressed size exceeds ${MAX_UNCOMPRESSED_ZIP_BYTES / (1024 * 1024)}MB`
        );
        brokeEarly = true;
        break;
      }
      if (inflated.length !== cdUncompSize) {
        errors.push(`CORRUPTED_ATTACHMENT: Decompressed size mismatch on '${fileName}'`);
        brokeEarly = true;
        break;
      }
      const actualCrc = zlib.crc32(inflated) >>> 0;
      if (actualCrc !== cdCrc32) {
        errors.push(`CORRUPTED_ATTACHMENT: CRC32 mismatch on '${fileName}'`);
        brokeEarly = true;
        break;
      }
      totalUncompressed += inflated.length;
    } else {
      errors.push(`Unsupported ZIP compression method ${method} on '${fileName}'`);
      brokeEarly = true;
      break;
    }
  }

  if (!brokeEarly && cdPos !== cdOffset + cdSize) {
    errors.push(
      `CORRUPTED_ATTACHMENT: ZIP Central Directory size mismatch (parsed ${cdPos - cdOffset} bytes, expected ${cdSize} bytes)`
    );
  }

  return {
    safe: errors.length === 0,
    errors,
    hasTex,
    fileList,
  };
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
        // Ignore non-deflate or corrupt individual stream
      }
    }
  }

  return decodedTexts;
}

function hasVisibleLiteralText(inner: string): boolean {
  const unescaped = inner.replace(
    /\\(\r\n|\r|\n|[nrtbf()\\]|[0-7]{1,3}|.)/g,
    (_m, esc: string) => {
      if (
        esc === '\r\n' ||
        esc === '\r' ||
        esc === '\n' ||
        esc === 'n' ||
        esc === 'r' ||
        esc === 't' ||
        esc === 'b' ||
        esc === 'f'
      ) {
        return '';
      }
      if (esc === '(' || esc === ')' || esc === '\\') {
        return esc;
      }
      if (/^[0-7]{1,3}$/.test(esc)) {
        const code = Number.parseInt(esc, 8);
        return code <= 0x20 ? '' : String.fromCharCode(code);
      }
      return esc;
    }
  );
  return unescaped.replace(/\s+/g, '').length > 0;
}

function hasVisibleHexText(hexInner: string): boolean {
  const hex = hexInner.replace(/\s+/g, '');
  if (hex.length === 0) return false;
  const padded = hex.length % 2 === 1 ? `${hex}0` : hex;
  for (let i = 0; i < padded.length; i += 2) {
    const byte = Number.parseInt(padded.slice(i, i + 2), 16);
    if (
      byte !== 0x00 &&
      byte !== 0x09 &&
      byte !== 0x0a &&
      byte !== 0x0b &&
      byte !== 0x0c &&
      byte !== 0x0d &&
      byte !== 0x20
    ) {
      return true;
    }
  }
  return false;
}

function hasSearchableTextOperators(decodedChunks: string[]): boolean {
  for (const chunk of decodedChunks) {
    const btBlocks = chunk.match(/BT\b[\s\S]*?\bET\b/g);
    if (!btBlocks) continue;
    for (const block of btBlocks) {
      for (const m of block.matchAll(/\(((?:\\.|[^\\)])*)\)\s*(?:Tj|'|")(?![A-Za-z0-9_])/g)) {
        if (hasVisibleLiteralText(m[1])) return true;
      }
      for (const m of block.matchAll(/<([0-9a-fA-F\s]*)>\s*(?:Tj|'|")(?![A-Za-z0-9_])/g)) {
        if (hasVisibleHexText(m[1])) return true;
      }
      for (const m of block.matchAll(/\[((?:\\.|[^\\\]])*)\]\s*TJ(?![A-Za-z0-9_])/g)) {
        const arrContent = m[1];
        for (const lit of arrContent.matchAll(/\(((?:\\.|[^\\)])*)\)/g)) {
          if (hasVisibleLiteralText(lit[1])) return true;
        }
        for (const hex of arrContent.matchAll(/<([0-9a-fA-F\s]*)>/g)) {
          if (hasVisibleHexText(hex[1])) return true;
        }
      }
    }
  }
  return false;
}

/**
 * Inspects a PDF buffer for structural validity, encryption, size, page count (<= 2), and searchable text.
 */
export function inspectPdfBuffer(buf: Buffer): {
  valid: boolean;
  errors: string[];
  pageCount: number;
  searchable: boolean;
} {
  const errors: string[] = [];

  if (buf.length === 0) {
    return { valid: false, errors: ['CORRUPTED_ATTACHMENT: Empty PDF buffer'], pageCount: 0, searchable: false };
  }

  if (buf.length > MAX_ATTACHMENT_BYTES) {
    return {
      valid: false,
      errors: [`CORRUPTED_ATTACHMENT: PDF size (${buf.length} bytes) exceeds 20 MiB cap`],
      pageCount: 0,
      searchable: false,
    };
  }

  if (!isValidPdfBuffer(buf)) {
    return {
      valid: false,
      errors: ['CORRUPTED_ATTACHMENT: File does not match valid PDF signature (%PDF-)'],
      pageCount: 0,
      searchable: false,
    };
  }

  const tail = buf.subarray(Math.max(0, buf.length - 2048)).toString('latin1');
  const fullText = buf.toString('latin1');
  const hasEof = /%%EOF\b/.test(tail);
  const hasStartXref = /\bstartxref\b/.test(tail) || /\bstartxref\b/.test(fullText);
  const hasXref = /\bxref\b/.test(fullText) || /\/Type\s*\/XRef\b/.test(fullText);

  if (!hasEof || !hasStartXref || !hasXref) {
    errors.push('CORRUPTED_ATTACHMENT: Truncated or malformed PDF (missing xref/startxref/%%EOF)');
  }

  if (/\/Encrypt\b/.test(fullText)) {
    errors.push('CORRUPTED_ATTACHMENT: Encrypted PDF is not supported');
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

  const pageCount = Math.max(pageObjCount, pagesDictCount);
  if (pageCount === 0) {
    errors.push('CORRUPTED_ATTACHMENT: PDF contains 0 detectable pages');
  } else if (pageCount > MAX_PDF_PAGES) {
    errors.push(`CORRUPTED_ATTACHMENT: PDF page count (${pageCount}) exceeds maximum of ${MAX_PDF_PAGES} pages`);
  }

  const searchable = hasSearchableTextOperators(decodedChunks);
  if (!searchable) {
    errors.push('CORRUPTED_ATTACHMENT: Non-searchable/scanned PDF rejected (no selectable text operators)');
  }

  return {
    valid: errors.length === 0,
    errors,
    pageCount,
    searchable,
  };
}

/**
 * Validates and stages an attachment buffer into the destination staging directory (mode 0700/0600).
 */
export function stageAttachment(
  fileBuffer: Buffer,
  filename: string,
  stagingDir: string
): AttachmentValidationResult {
  if (fileBuffer.length === 0) {
    return { valid: false, errors: ['CORRUPTED_ATTACHMENT: Attachment file buffer is empty'] };
  }
  if (fileBuffer.length > MAX_ATTACHMENT_BYTES) {
    return {
      valid: false,
      errors: [`CORRUPTED_ATTACHMENT: Attachment exceeds ${MAX_ATTACHMENT_BYTES / (1024 * 1024)}MB cap`],
    };
  }

  const sha256 = crypto.createHash('sha256').update(fileBuffer).digest('hex');
  const ext = path.extname(filename).toLowerCase();

  if (!fs.existsSync(stagingDir)) {
    fs.mkdirSync(stagingDir, { recursive: true, mode: 0o700 });
  } else {
    try {
      fs.chmodSync(stagingDir, 0o700);
    } catch {
      // ignore chmod errors on unsupported fs
    }
  }

  if (ext === '.pdf') {
    const pdfRes = inspectPdfBuffer(fileBuffer);
    if (!pdfRes.valid) {
      return { valid: false, errors: pdfRes.errors };
    }

    const stagedPath = path.join(stagingDir, `${sha256.slice(0, 16)}.pdf`);
    fs.writeFileSync(stagedPath, fileBuffer, { mode: 0o600 });
    try {
      fs.chmodSync(stagedPath, 0o600);
    } catch {
      // ignore
    }

    return {
      valid: true,
      errors: [],
      attachment: {
        type: 'PDF',
        originalFilename: filename,
        sha256,
        fileSizeBytes: fileBuffer.length,
        stagedPath,
      },
    };
  }

  if (ext === '.zip') {
    if (!isValidZipBuffer(fileBuffer)) {
      return {
        valid: false,
        errors: ['CORRUPTED_ATTACHMENT: File does not match valid ZIP signature (PK\\x03\\x04)'],
      };
    }

    const inspection = inspectZipBuffer(fileBuffer);
    if (!inspection.safe) {
      return { valid: false, errors: inspection.errors };
    }

    if (!inspection.hasTex) {
      return {
        valid: false,
        errors: ['CORRUPTED_ATTACHMENT: LaTeX ZIP archive must contain at least one .tex file'],
      };
    }

    const stagedPath = path.join(stagingDir, `${sha256.slice(0, 16)}.zip`);
    fs.writeFileSync(stagedPath, fileBuffer, { mode: 0o600 });
    try {
      fs.chmodSync(stagedPath, 0o600);
    } catch {
      // ignore
    }

    return {
      valid: true,
      errors: [],
      attachment: {
        type: 'LATEX_ZIP',
        originalFilename: filename,
        sha256,
        fileSizeBytes: fileBuffer.length,
        stagedPath,
      },
    };
  }

  return {
    valid: false,
    errors: [
      `CORRUPTED_ATTACHMENT: Unsupported attachment extension '${ext}'. Only .pdf and .zip (LaTeX) are accepted.`,
    ],
  };
}
