import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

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

const DISALLOWED_EXTENSIONS = new Set([
  '.exe', '.sh', '.bat', '.cmd', '.bin', '.dll', '.so', '.dylib', '.elf', '.py', '.js', '.vbs', '.msi'
]);

const MAX_UNCOMPRESSED_ZIP_BYTES = 50 * 1024 * 1024; // 50MB
const MAX_ZIP_FILE_COUNT = 200;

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

/**
 * Inspects ZIP archive buffer for security vulnerabilities:
 * - Directory traversal (../, absolute paths)
 * - Zip bombs (uncompressed size > 50MB or excessive file count)
 * - Executable extensions
 * - Presence of required .tex file
 */
export function inspectZipBuffer(buf: Buffer): { safe: boolean; errors: string[]; hasTex: boolean; fileList: string[] } {
  const errors: string[] = [];
  const fileList: string[] = [];
  let hasTex = false;
  let totalUncompressed = 0;
  let offset = 0;

  while (offset + 30 <= buf.length) {
    // Check local file header signature 0x04034b50 (PK\x03\x04)
    if (buf.readUInt32LE(offset) !== 0x04034b50) {
      break;
    }

    const compressedSize = buf.readUInt32LE(offset + 18);
    const uncompressedSize = buf.readUInt32LE(offset + 22);
    const fileNameLen = buf.readUInt16LE(offset + 26);
    const extraFieldLen = buf.readUInt16LE(offset + 28);

    offset += 30;
    if (offset + fileNameLen > buf.length) {
      errors.push('Malformed ZIP file header: filename truncated');
      break;
    }

    const fileName = buf.subarray(offset, offset + fileNameLen).toString('utf8');
    offset += fileNameLen + extraFieldLen;

    // Check directory traversal
    if (fileName.includes('..') || path.isAbsolute(fileName) || fileName.startsWith('/')) {
      errors.push(`Directory traversal attack detected in ZIP: ${fileName}`);
    }

    // Check executable extensions
    const ext = path.extname(fileName).toLowerCase();
    if (DISALLOWED_EXTENSIONS.has(ext)) {
      errors.push(`Disallowed executable file type detected in archive: ${fileName}`);
    }

    if (ext === '.tex') {
      hasTex = true;
    }

    totalUncompressed += uncompressedSize;
    fileList.push(fileName);

    if (totalUncompressed > MAX_UNCOMPRESSED_ZIP_BYTES) {
      errors.push(`Zip bomb detected: uncompressed size exceeds ${MAX_UNCOMPRESSED_ZIP_BYTES / (1024 * 1024)}MB`);
      break;
    }

    if (fileList.length > MAX_ZIP_FILE_COUNT) {
      errors.push(`Excessive file count in archive (exceeds ${MAX_ZIP_FILE_COUNT})`);
      break;
    }

    offset += compressedSize;
  }

  return {
    safe: errors.length === 0,
    errors,
    hasTex,
    fileList,
  };
}

/**
 * Validates and stages an attachment buffer into the destination staging directory.
 */
export function stageAttachment(
  fileBuffer: Buffer,
  filename: string,
  stagingDir: string
): AttachmentValidationResult {
  const errors: string[] = [];

  if (fileBuffer.length === 0) {
    return { valid: false, errors: ['Attachment file buffer is empty'] };
  }

  const sha256 = crypto.createHash('sha256').update(fileBuffer).digest('hex');
  const ext = path.extname(filename).toLowerCase();

  if (!fs.existsSync(stagingDir)) {
    fs.mkdirSync(stagingDir, { recursive: true, mode: 0o700 });
  }

  if (ext === '.pdf') {
    if (!isValidPdfBuffer(fileBuffer)) {
      return { valid: false, errors: ['File does not match valid PDF signature (%PDF-)'] };
    }

    const stagedPath = path.join(stagingDir, `${sha256.slice(0, 16)}.pdf`);
    fs.writeFileSync(stagedPath, fileBuffer);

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
      return { valid: false, errors: ['File does not match valid ZIP signature (PK\\x03\\x04)'] };
    }

    const inspection = inspectZipBuffer(fileBuffer);
    if (!inspection.safe) {
      return { valid: false, errors: inspection.errors };
    }

    if (!inspection.hasTex) {
      return { valid: false, errors: ['LaTeX ZIP archive must contain at least one .tex file'] };
    }

    const stagedPath = path.join(stagingDir, `${sha256.slice(0, 16)}.zip`);
    fs.writeFileSync(stagedPath, fileBuffer);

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
    errors: [`Unsupported attachment extension '${ext}'. Only .pdf and .zip (LaTeX) are accepted.`],
  };
}
