import zlib from 'node:zlib';

/**
 * Generates a real, minimal 1x1 RGBA PNG buffer with valid PNG signature,
 * IHDR, zlib-compressed IDAT, and IEND chunks with CRC32 checksums.
 */
function makePngChunk(type: string, data: Buffer): Buffer {
  const typeBuf = Buffer.from(type, 'ascii');
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);

  const crcInput = Buffer.concat([typeBuf, data]);
  const crc = zlib.crc32(crcInput) >>> 0;
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc, 0);

  return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
}

export function createValidMinimalPng(): Buffer {
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(1, 0); // width: 1
  ihdr.writeUInt32BE(1, 4); // height: 1
  ihdr[8] = 8; // bit depth: 8
  ihdr[9] = 6; // color type: RGBA
  ihdr[10] = 0; // compression
  ihdr[11] = 0; // filter
  ihdr[12] = 0; // interlace

  // 1 scanline: filter byte 0 + RGBA (0x22, 0x66, 0xcc, 0xff)
  const rawScanline = Buffer.from([0x00, 0x22, 0x66, 0xcc, 0xff]);
  const compressedIdat = zlib.deflateSync(rawScanline);

  return Buffer.concat([
    signature,
    makePngChunk('IHDR', ihdr),
    makePngChunk('IDAT', compressedIdat),
    makePngChunk('IEND', Buffer.alloc(0)),
  ]);
}

export const VALID_MINIMAL_PNG_BUFFER: Buffer = createValidMinimalPng();

export function isValidPngBuffer(buf: Buffer): boolean {
  if (!Buffer.isBuffer(buf) || buf.length < 24) return false;
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  return buf.subarray(0, 8).equals(sig) && buf.includes(Buffer.from('IHDR', 'ascii')) && buf.includes(Buffer.from('IEND', 'ascii'));
}

function escapePdfString(text: string): string {
  return text.replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)');
}

function finalizePdfObjects(objects: string[], rootObjNum: number, extraTrailerEntries = ''): Buffer {
  const chunks: Buffer[] = [Buffer.from('%PDF-1.4\n%\xE2\xE3\xCF\xD3\n', 'latin1')];
  const offsets: number[] = [0];
  let currentOffset = chunks[0].length;

  for (let i = 0; i < objects.length; i++) {
    offsets.push(currentOffset);
    const objStr = `${i + 1} 0 obj\n${objects[i]}\nendobj\n`;
    const objBuf = Buffer.from(objStr, 'latin1');
    chunks.push(objBuf);
    currentOffset += objBuf.length;
  }

  const xrefStart = currentOffset;
  const xrefLines = [`xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`];
  for (let i = 1; i <= objects.length; i++) {
    xrefLines.push(`${String(offsets[i]).padStart(10, '0')} 00000 n \n`);
  }
  const trailer =
    `trailer\n<< /Size ${objects.length + 1} /Root ${rootObjNum} 0 R ${extraTrailerEntries}>>\n` +
    `startxref\n${xrefStart}\n%%EOF\n`;

  chunks.push(Buffer.from(xrefLines.join('') + trailer, 'latin1'));
  return Buffer.concat(chunks);
}

/**
 * Builds a valid, searchable multi-page PDF 1.4 document with selectable text streams.
 */
export function validPdf(pages = 1, text = 'Aarav Kulkarni Software Engineer Resume'): Buffer {
  const safePages = Math.max(1, Math.floor(pages));
  const objects: string[] = [];

  // 1: Catalog, 2: Pages, 3: Font
  const pageObjNums: number[] = [];
  let nextObjNum = 4;
  for (let i = 0; i < safePages; i++) {
    pageObjNums.push(nextObjNum);
    nextObjNum += 2; // page + content stream
  }

  objects.push(`<< /Type /Catalog /Pages 2 0 R >>`);
  objects.push(`<< /Type /Pages /Kids [${pageObjNums.map((n) => `${n} 0 R`).join(' ')}] /Count ${safePages} >>`);
  objects.push(`<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>`);

  const escaped = escapePdfString(text);
  for (let i = 0; i < safePages; i++) {
    const pageNum = pageObjNums[i];
    const contentNum = pageNum + 1;
    const streamBody = `BT /F1 12 Tf 72 720 Td (${escaped} - Page ${i + 1}) Tj ET`;
    objects.push(
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents ${contentNum} 0 R >>`
    );
    objects.push(`<< /Length ${Buffer.byteLength(streamBody, 'latin1')} >>\nstream\n${streamBody}\nendstream`);
  }

  return finalizePdfObjects(objects, 1);
}

/**
 * Builds a PDF 1.5 with an /ObjStm compressed object stream storing the /Page dictionaries.
 * Naive raw-bytes regexes looking for `/Type /Page` miss the compressed pages inside /ObjStm.
 */
export function compressedStreamPdf(pages = 2, text = 'Aarav Kulkarni Compressed Resume'): Buffer {
  const safePages = Math.max(1, Math.floor(pages));
  const escaped = escapePdfString(text);

  // Objects 1..3 are Catalog/Pages/Font, 4..(3+safePages) are content streams,
  // (4+safePages) is /ObjStm, and (4+safePages+1)..(4+2*safePages) are embedded /Page dicts
  const objects: string[] = [];
  const headerChunks: Buffer[] = [Buffer.from('%PDF-1.5\n%\xE2\xE3\xCF\xD3\n', 'latin1')];
  const offsets: number[] = [0];
  let currentOffset = headerChunks[0].length;

  const pageKidsRefs: string[] = [];
  const embeddedEntries: Array<{ id: number; body: string }> = [];
  let contentStartObj = 4;
  for (let i = 0; i < safePages; i++) {
    const pageObjId = 4 + safePages + 1 + i;
    pageKidsRefs.push(`${pageObjId} 0 R`);
    const contentObjId = contentStartObj + i;
    embeddedEntries.push({
      id: pageObjId,
      body: `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents ${contentObjId} 0 R >>`,
    });
  }

  objects.push(`<< /Type /Catalog /Pages 2 0 R >>`);
  objects.push(`<< /Type /Pages /Kids [${pageKidsRefs.join(' ')}] /Count ${safePages} >>`);
  objects.push(`<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>`);

  for (let i = 0; i < safePages; i++) {
    const streamBody = `BT /F1 12 Tf 72 720 Td (${escaped} - Page ${i + 1}) Tj ET`;
    objects.push(`<< /Length ${Buffer.byteLength(streamBody, 'latin1')} >>\nstream\n${streamBody}\nendstream`);
  }

  // Build /ObjStm payload
  const bodyStrings: string[] = [];
  const indexPairs: string[] = [];
  let relOffset = 0;
  for (const entry of embeddedEntries) {
    indexPairs.push(`${entry.id} ${relOffset}`);
    const piece = entry.body + '\n';
    bodyStrings.push(piece);
    relOffset += Buffer.byteLength(piece, 'latin1');
  }
  const indexHeader = indexPairs.join(' ') + '\n';
  const rawObjStm = Buffer.from(indexHeader + bodyStrings.join(''), 'latin1');
  const compressedObjStm = zlib.deflateSync(rawObjStm);
  const firstOffset = Buffer.byteLength(indexHeader, 'latin1');

  for (let i = 0; i < objects.length; i++) {
    offsets.push(currentOffset);
    const buf = Buffer.from(`${i + 1} 0 obj\n${objects[i]}\nendobj\n`, 'latin1');
    headerChunks.push(buf);
    currentOffset += buf.length;
  }

  const objStmNum = objects.length + 1;
  offsets.push(currentOffset);
  const objStmPrefix = Buffer.from(
    `${objStmNum} 0 obj\n<< /Type /ObjStm /N ${embeddedEntries.length} /First ${firstOffset} /Filter /FlateDecode /Length ${compressedObjStm.length} >>\nstream\n`,
    'latin1'
  );
  const objStmSuffix = Buffer.from('\nendstream\nendobj\n', 'latin1');
  headerChunks.push(objStmPrefix, compressedObjStm, objStmSuffix);
  currentOffset += objStmPrefix.length + compressedObjStm.length + objStmSuffix.length;

  const xrefStart = currentOffset;
  const xrefLines = [`xref\n0 ${objStmNum + 1}\n0000000000 65535 f \n`];
  for (let i = 1; i <= objStmNum; i++) {
    xrefLines.push(`${String(offsets[i]).padStart(10, '0')} 00000 n \n`);
  }
  const trailerSize = 4 + safePages + 1 + safePages;
  const trailer =
    `trailer\n<< /Size ${trailerSize} /Root 1 0 R >>\n` +
    `startxref\n${xrefStart}\n%%EOF\n`;

  headerChunks.push(Buffer.from(xrefLines.join('') + trailer, 'latin1'));
  return Buffer.concat(headerChunks);
}

/**
 * Valid PDF containing only an Image XObject and zero selectable text operators.
 */
export function scannedNonSearchablePdf(): Buffer {
  const imageBytes = Buffer.from([0xff, 0x00, 0x80, 0x40]);
  const contentStream = 'q 612 0 0 792 0 0 cm /Im1 Do Q';
  const objects = [
    `<< /Type /Catalog /Pages 2 0 R >>`,
    `<< /Type /Pages /Kids [3 0 R] /Count 1 >>`,
    `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /XObject << /Im1 4 0 R >> >> /Contents 5 0 R >>`,
    `<< /Type /XObject /Subtype /Image /Width 1 /Height 1 /ColorSpace /DeviceRGB /BitsPerComponent 8 /Length ${imageBytes.length} >>\nstream\n${imageBytes.toString('latin1')}\nendstream`,
    `<< /Length ${Buffer.byteLength(contentStream, 'latin1')} >>\nstream\n${contentStream}\nendstream`,
  ];
  return finalizePdfObjects(objects, 1);
}

/**
 * Valid PDF structure containing an /Encrypt security dictionary.
 */
export function encryptedPdf(): Buffer {
  const objects = [
    `<< /Type /Catalog /Pages 2 0 R >>`,
    `<< /Type /Pages /Kids [3 0 R] /Count 1 >>`,
    `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] >>`,
    `<< /Filter /Standard /V 2 /R 3 /Length 128 /O <00112233445566778899AABBCCDDEEFF00112233445566778899AABBCCDDEEFF> /U <FFEEDDCCBBAA99887766554433221100FFEEDDCCBBAA99887766554433221100> /P -4 >>`,
  ];
  return finalizePdfObjects(objects, 1, '/Encrypt 4 0 R ');
}

/**
 * Truncated/corrupted PDF missing xref and %%EOF.
 */
export function corruptedTruncatedPdf(): Buffer {
  return Buffer.from(
    '%PDF-1.4\n1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n2 0 obj\n<< /Type /Pages /Kids [3 0 R',
    'latin1'
  );
}

/**
 * PDF exceeding Telegram/vault size bounds (default 21 MiB).
 */
export function oversizedPdf(sizeBytes = 21 * 1024 * 1024): Buffer {
  const base = validPdf(1, 'Oversized Resume Document');
  if (base.length >= sizeBytes) {
    return base;
  }
  const eofMarker = Buffer.from('%%EOF\n', 'latin1');
  const padSize = Math.max(0, sizeBytes - base.length);
  const paddingLine = '% ' + 'A'.repeat(1020) + '\n';
  const lineBuf = Buffer.from(paddingLine, 'latin1');
  const fullLines = Math.floor(padSize / lineBuf.length);
  const rem = padSize % lineBuf.length;

  const parts: Buffer[] = [base.subarray(0, base.length - eofMarker.length)];
  for (let i = 0; i < fullLines; i++) {
    parts.push(lineBuf);
  }
  if (rem > 2) {
    parts.push(Buffer.from('% ' + 'B'.repeat(rem - 3) + '\n', 'latin1'));
  } else if (rem > 0) {
    parts.push(Buffer.from('%'.repeat(rem), 'latin1'));
  }
  parts.push(eofMarker);
  return Buffer.concat(parts);
}

export interface ZipEntrySpec {
  name: string;
  data: Buffer;
  method?: 0 | 8;
  flags?: number;
  externalAttributes?: number;
  versionMadeBy?: number;
  spoofLocalUncompressedSize?: number;
  spoofLocalCompressedSize?: number;
  useDataDescriptor?: boolean;
}

export function buildZipArchive(entries: ZipEntrySpec[]): Buffer {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, 'utf8');
    const method = entry.method ?? 8;
    const rawData = entry.data;
    const crc = zlib.crc32(rawData) >>> 0;
    const compressed = method === 8 ? zlib.deflateRawSync(rawData) : rawData;

    const useDD = Boolean(entry.useDataDescriptor);
    let flags = entry.flags ?? 0;
    if (useDD) {
      flags = flags | 0x08;
    }

    const localCompSize =
      entry.spoofLocalCompressedSize !== undefined
        ? entry.spoofLocalCompressedSize
        : useDD
          ? 0
          : compressed.length;
    const localUncompSize =
      entry.spoofLocalUncompressedSize !== undefined
        ? entry.spoofLocalUncompressedSize
        : useDD
          ? 0
          : rawData.length;
    const localCrc = useDD ? 0 : crc;

    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4); // version needed
    localHeader.writeUInt16LE(flags, 6);
    localHeader.writeUInt16LE(method, 8);
    localHeader.writeUInt16LE(0, 10); // mod time
    localHeader.writeUInt16LE(0x5421, 12); // mod date
    localHeader.writeUInt32LE(localCrc, 14);
    localHeader.writeUInt32LE(localCompSize, 18);
    localHeader.writeUInt32LE(localUncompSize, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);
    localHeader.writeUInt16LE(0, 28); // extra len

    localParts.push(localHeader, nameBuf, compressed);

    let ddLen = 0;
    if (useDD) {
      const dd = Buffer.alloc(16);
      dd.writeUInt32LE(0x08074b50, 0);
      dd.writeUInt32LE(crc, 4);
      dd.writeUInt32LE(compressed.length, 8);
      dd.writeUInt32LE(rawData.length, 12);
      localParts.push(dd);
      ddLen = 16;
    }

    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0);
    centralHeader.writeUInt16LE(entry.versionMadeBy ?? ((3 << 8) | 20), 4);
    centralHeader.writeUInt16LE(20, 6);
    centralHeader.writeUInt16LE(flags, 8);
    centralHeader.writeUInt16LE(method, 10);
    centralHeader.writeUInt16LE(0, 12);
    centralHeader.writeUInt16LE(0x5421, 14);
    centralHeader.writeUInt32LE(crc, 16);
    centralHeader.writeUInt32LE(compressed.length, 20);
    centralHeader.writeUInt32LE(rawData.length, 24);
    centralHeader.writeUInt16LE(nameBuf.length, 28);
    centralHeader.writeUInt16LE(0, 30); // extra len
    centralHeader.writeUInt16LE(0, 32); // comment len
    centralHeader.writeUInt16LE(0, 34); // disk start
    centralHeader.writeUInt16LE(0, 36); // internal attrs
    centralHeader.writeUInt32LE((entry.externalAttributes ?? (0o100644 << 16)) >>> 0, 38);
    centralHeader.writeUInt32LE(offset, 42);

    centralParts.push(centralHeader, nameBuf);
    offset += 30 + nameBuf.length + compressed.length + ddLen;
  }

  const centralDir = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralDir.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, centralDir, eocd]);
}

export function validLatexZip(): Buffer {
  return buildZipArchive([
    {
      name: 'main.tex',
      data: Buffer.from(
        '\\documentclass{article}\n\\begin{document}\nAarav Kulkarni - Software Engineer\n\\end{document}\n',
        'utf8'
      ),
    },
    {
      name: 'custom.cls',
      data: Buffer.from('% Custom resume class\n\\ProvidesClass{custom}\n', 'utf8'),
    },
  ]);
}

export function zipNoTex(): Buffer {
  return buildZipArchive([
    {
      name: 'README.md',
      data: Buffer.from('# No LaTeX source here\n', 'utf8'),
    },
  ]);
}

export function zipTraversalPosix(): Buffer {
  return buildZipArchive([
    {
      name: 'main.tex',
      data: Buffer.from('\\documentclass{article}\\begin{document}Safe\\end{document}', 'utf8'),
    },
    {
      name: '../../etc/passwd',
      data: Buffer.from('root:x:0:0:root:/root:/bin/bash\n', 'utf8'),
    },
  ]);
}

export function zipTraversalBackslash(): Buffer {
  return buildZipArchive([
    {
      name: 'main.tex',
      data: Buffer.from('\\documentclass{article}\\begin{document}Safe\\end{document}', 'utf8'),
    },
    {
      name: '..\\..\\evil.tex',
      data: Buffer.from('\\input{/etc/passwd}\n', 'utf8'),
    },
  ]);
}

/**
 * Generates a real deflate ZIP bomb (60 MiB of zeros compressing to ~60 KiB)
 * with data-descriptor flag 0x08 and spoofed local header sizes to defeat header-only checks.
 */
export function zipBombRealDeflate(inflatedBytes = 60 * 1024 * 1024): Buffer {
  const payload = Buffer.alloc(inflatedBytes, 0);
  return buildZipArchive([
    {
      name: 'main.tex',
      data: payload,
      method: 8,
      useDataDescriptor: true,
      spoofLocalUncompressedSize: 100,
    },
  ]);
}

export function zipSymlink(): Buffer {
  return buildZipArchive([
    {
      name: 'main.tex',
      data: Buffer.from('\\documentclass{article}\\begin{document}Hello\\end{document}', 'utf8'),
    },
    {
      name: 'secret_link.tex',
      data: Buffer.from('/etc/passwd', 'utf8'),
      method: 0,
      versionMadeBy: (3 << 8) | 20, // Unix
      externalAttributes: (0o120777 << 16) >>> 0, // S_IFLNK | 0777
    },
  ]);
}

export function zipEncryptedFlag(): Buffer {
  return buildZipArchive([
    {
      name: 'main.tex',
      data: Buffer.from('encrypted-payload-bytes', 'utf8'),
      flags: 0x01,
    },
  ]);
}

export function zipNestedArchive(): Buffer {
  const inner = validLatexZip();
  return buildZipArchive([
    {
      name: 'main.tex',
      data: Buffer.from('\\documentclass{article}\\begin{document}Outer\\end{document}', 'utf8'),
    },
    {
      name: 'inner.zip',
      data: inner,
    },
  ]);
}

export function zipDisallowedExt(ext = '.sh'): Buffer {
  const cleanExt = ext.startsWith('.') ? ext : `.${ext}`;
  return buildZipArchive([
    {
      name: 'main.tex',
      data: Buffer.from('\\documentclass{article}\\begin{document}Resume\\end{document}', 'utf8'),
    },
    {
      name: `payload${cleanExt}`,
      data: Buffer.from('#!/bin/sh\necho pwned\n', 'utf8'),
    },
  ]);
}
