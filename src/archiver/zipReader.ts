import fs from 'node:fs';
import zlib from 'node:zlib';

const EOCD_SIG = 0x06054b50;
const CENTRAL_DIR_SIG = 0x02014b50;
const LOCAL_HEADER_SIG = 0x04034b50;

// Maximum EOCD size: 22-byte fixed header + 65535-byte max archive comment
const MAX_EOCD_TAIL_BYTES = 22 + 0xffff;
const MAX_CENTRAL_DIR_BYTES = 16 * 1024 * 1024;
const MAX_COMPRESSED_SLICE_BYTES = 24 * 1024 * 1024;
export const DEFAULT_MAX_PEEK_BYTES = 8 * 1024 * 1024;

export interface ZipEntryInfo {
  name: string;
  displayPath: string;
  method: number;
  crc32: number;
  compressedSize: number;
  uncompressedSize: number;
  localHeaderOffset: number;
}

export interface ZipIndexResult {
  fileSizeBytes: number;
  entries: ZipEntryInfo[];
}

export interface ZipEntryReadResult {
  entry: ZipEntryInfo;
  data: Buffer;
  truncated: boolean;
}

function isSafeZipPath(entryName: string): boolean {
  if (!entryName || entryName.includes('\0') || entryName.includes('\\')) return false;
  if (entryName.startsWith('/')) return false;
  const parts = entryName.split('/');
  return !parts.some((p) => p === '..' || p === '.');
}

function stripCommonRootPrefix(names: string[]): Map<string, string> {
  const result = new Map<string, string>();
  if (names.length === 0) return result;

  const firstSlash = names[0].indexOf('/');
  if (firstSlash > 0) {
    const candidatePrefix = names[0].slice(0, firstSlash + 1);
    const allSharePrefix = names.every((n) => n.startsWith(candidatePrefix) && n.length > candidatePrefix.length);
    if (allSharePrefix) {
      for (const n of names) {
        result.set(n, n.slice(candidatePrefix.length));
      }
      return result;
    }
  }

  for (const n of names) {
    result.set(n, n);
  }
  return result;
}

async function readExactAt(
  fh: fs.promises.FileHandle,
  position: number,
  length: number
): Promise<Buffer> {
  const buf = Buffer.allocUnsafe(length);
  let totalRead = 0;
  while (totalRead < length) {
    const { bytesRead } = await fh.read(buf, totalRead, length - totalRead, position + totalRead);
    if (bytesRead === 0) {
      throw new Error(`Unexpected EOF reading ZIP at offset ${position + totalRead}`);
    }
    totalRead += bytesRead;
  }
  return buf;
}

async function readIndexFromHandle(
  fh: fs.promises.FileHandle,
  fileSizeBytes: number
): Promise<ZipEntryInfo[]> {
  if (fileSizeBytes < 22) {
    throw new Error('Invalid ZIP archive: file smaller than 22 bytes');
  }

  const tailSize = Math.min(fileSizeBytes, MAX_EOCD_TAIL_BYTES);
  const tailOffset = fileSizeBytes - tailSize;
  const tailBuf = await readExactAt(fh, tailOffset, tailSize);

  let eocdPos = -1;
  for (let i = tailSize - 22; i >= 0; i--) {
    if (tailBuf.readUInt32LE(i) === EOCD_SIG) {
      const commentLen = tailBuf.readUInt16LE(i + 20);
      if (i + 22 + commentLen === tailSize) {
        eocdPos = i;
        break;
      }
    }
  }

  if (eocdPos === -1) {
    throw new Error('Invalid ZIP archive: End of Central Directory record not found');
  }

  const totalEntries = tailBuf.readUInt16LE(eocdPos + 10);
  const centralDirSize = tailBuf.readUInt32LE(eocdPos + 12);
  const centralDirOffset = tailBuf.readUInt32LE(eocdPos + 16);

  if (centralDirSize > MAX_CENTRAL_DIR_BYTES) {
    throw new Error(`ZIP Central Directory exceeds safety limit (${centralDirSize} bytes)`);
  }
  if (centralDirOffset + centralDirSize > fileSizeBytes) {
    throw new Error('Invalid ZIP archive: Central Directory extends beyond EOF');
  }

  const cdBuf = centralDirSize > 0
    ? await readExactAt(fh, centralDirOffset, centralDirSize)
    : Buffer.alloc(0);

  const rawEntries: Array<Omit<ZipEntryInfo, 'displayPath'>> = [];
  let pos = 0;

  while (pos + 46 <= cdBuf.length && rawEntries.length < totalEntries) {
    const sig = cdBuf.readUInt32LE(pos);
    if (sig !== CENTRAL_DIR_SIG) {
      throw new Error(`Invalid ZIP Central Directory signature at offset ${pos}`);
    }

    const method = cdBuf.readUInt16LE(pos + 10);
    const crc32 = cdBuf.readUInt32LE(pos + 16);
    const compressedSize = cdBuf.readUInt32LE(pos + 20);
    const uncompressedSize = cdBuf.readUInt32LE(pos + 24);
    const nameLen = cdBuf.readUInt16LE(pos + 28);
    const extraLen = cdBuf.readUInt16LE(pos + 30);
    const commentLen = cdBuf.readUInt16LE(pos + 32);
    const localHeaderOffset = cdBuf.readUInt32LE(pos + 42);

    const recordEnd = pos + 46 + nameLen + extraLen + commentLen;
    if (recordEnd > cdBuf.length) {
      throw new Error('Invalid ZIP Central Directory: truncated entry header');
    }

    const name = cdBuf.toString('utf8', pos + 46, pos + 46 + nameLen);
    pos = recordEnd;

    // Skip explicit directory markers and reject unsafe names
    if (name.endsWith('/') || !isSafeZipPath(name)) {
      continue;
    }

    rawEntries.push({
      name,
      method,
      crc32,
      compressedSize,
      uncompressedSize,
      localHeaderOffset,
    });
  }

  const displayMap = stripCommonRootPrefix(rawEntries.map((e) => e.name));
  return rawEntries.map((e) => ({
    ...e,
    displayPath: displayMap.get(e.name) ?? e.name,
  }));
}

async function inflateRawWithCap(compressed: Buffer, maxBytes: number): Promise<{ data: Buffer; truncated: boolean }> {
  if (maxBytes <= 0) {
    return { data: Buffer.alloc(0), truncated: compressed.length > 0 };
  }

  return await new Promise((resolve, reject) => {
    const inflater = zlib.createInflateRaw();
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    let truncated = false;
    let settled = false;

    const finish = () => {
      if (settled) return;
      settled = true;
      resolve({
        data: chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, totalBytes),
        truncated,
      });
    };

    inflater.on('data', (chunk: Buffer) => {
      if (settled) return;
      if (totalBytes + chunk.length > maxBytes) {
        const remaining = maxBytes - totalBytes;
        if (remaining > 0) {
          chunks.push(chunk.subarray(0, remaining));
          totalBytes += remaining;
        }
        truncated = true;
        inflater.destroy();
        finish();
        return;
      }
      chunks.push(chunk);
      totalBytes += chunk.length;
    });

    inflater.on('end', finish);
    inflater.on('error', (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    });

    inflater.end(compressed);
  });
}

/**
 * Reads only the ZIP End-of-Central-Directory and Central Directory without extracting payloads.
 */
export async function readZipIndex(zipPath: string): Promise<ZipIndexResult> {
  const fh = await fs.promises.open(zipPath, 'r');
  try {
    const stat = await fh.stat();
    const entries = await readIndexFromHandle(fh, stat.size);
    return { fileSizeBytes: stat.size, entries };
  } finally {
    await fh.close();
  }
}

/**
 * Reads and decompresses a single ZIP entry in memory using its Central Directory offset.
 * Never writes extracted files to disk or buffers the entire archive.
 */
export async function readZipEntry(
  zipPath: string,
  requestedPath: string,
  options: { maxBytes?: number } = {}
): Promise<ZipEntryReadResult | null> {
  const normalizedRequest = requestedPath.trim();
  if (!isSafeZipPath(normalizedRequest)) {
    return null;
  }

  const maxBytes = options.maxBytes ?? DEFAULT_MAX_PEEK_BYTES;
  const fh = await fs.promises.open(zipPath, 'r');
  try {
    const stat = await fh.stat();
    const entries = await readIndexFromHandle(fh, stat.size);

    const entry =
      entries.find((e) => e.name === normalizedRequest) ??
      entries.find((e) => e.displayPath === normalizedRequest);
    if (!entry) {
      return null;
    }

    if (entry.localHeaderOffset + 30 > stat.size) {
      throw new Error(`Invalid local header offset for ZIP entry '${entry.name}'`);
    }

    const localHeader = await readExactAt(fh, entry.localHeaderOffset, 30);
    if (localHeader.readUInt32LE(0) !== LOCAL_HEADER_SIG) {
      throw new Error(`Invalid local file header signature for ZIP entry '${entry.name}'`);
    }

    const lhNameLen = localHeader.readUInt16LE(26);
    const lhExtraLen = localHeader.readUInt16LE(28);
    const dataOffset = entry.localHeaderOffset + 30 + lhNameLen + lhExtraLen;

    if (dataOffset + entry.compressedSize > stat.size) {
      throw new Error(`ZIP entry '${entry.name}' compressed data extends beyond EOF`);
    }
    if (entry.compressedSize > MAX_COMPRESSED_SLICE_BYTES) {
      throw new Error(`ZIP entry '${entry.name}' exceeds maximum readable compressed slice`);
    }

    if (entry.compressedSize === 0) {
      return { entry, data: Buffer.alloc(0), truncated: false };
    }

    if (entry.method === 0) {
      const readLen = Math.min(entry.compressedSize, maxBytes);
      const data = await readExactAt(fh, dataOffset, readLen);
      return {
        entry,
        data,
        truncated: entry.compressedSize > maxBytes,
      };
    }

    if (entry.method === 8) {
      const compressedBuf = await readExactAt(fh, dataOffset, entry.compressedSize);
      const { data, truncated } = await inflateRawWithCap(compressedBuf, maxBytes);
      return { entry, data, truncated };
    }

    throw new Error(`Unsupported ZIP compression method ${entry.method} for '${entry.name}'`);
  } finally {
    await fh.close();
  }
}
