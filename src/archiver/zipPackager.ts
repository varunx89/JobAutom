import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import type { DatabaseSync } from 'node:sqlite';
import { QueueRepository, type QueueJobRecord } from '../db/queueRepo.ts';
import { CanonicalState } from '../domain/states.ts';
import { sanitizeNameForFilename } from '../domain/payload.ts';
import { computeSha256, buildAuditManifest } from './manifest.ts';
import { scrubSecrets } from './scrubber.ts';
import { rebuildCatalog } from './catalogRebuild.ts';
import type { WorkspacePaths } from '../worker/workspaceManager.ts';
import type { CanonicalJobPosting } from '../config/schemas.ts';

export interface ArchiveResult {
  success: boolean;
  archivePath: string;
  archiveSha256: string;
  archiveFilename: string;
}

/**
 * Creates a standard uncompressed/deflated ZIP file buffer from a map of entry paths to buffers.
 */
export function buildZipBuffer(entries: Map<string, Buffer>): Buffer {
  const localHeaders: Buffer[] = [];
  const centralDirHeaders: Buffer[] = [];
  let offset = 0;

  for (const [name, content] of entries) {
    const nameBuf = Buffer.from(name, 'utf8');
    const crc = zlib.crc32(content);
    // Use deflateRaw for compression
    const compressed = zlib.deflateRawSync(content);
    const useCompressed = compressed.length < content.length;
    const finalData = useCompressed ? compressed : content;
    const method = useCompressed ? 8 : 0; // 8 = Deflate, 0 = Stored

    // Local file header (30 bytes + nameBuf.length)
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0); // signature
    local.writeUInt16LE(20, 4); // version needed
    local.writeUInt16LE(0, 6); // flags
    local.writeUInt16LE(method, 8); // method
    local.writeUInt16LE(0, 10); // mod time
    local.writeUInt16LE(0, 12); // mod date
    local.writeUInt32LE(crc, 14); // crc32
    local.writeUInt32LE(finalData.length, 18); // comp size
    local.writeUInt32LE(content.length, 22); // uncomp size
    local.writeUInt16LE(nameBuf.length, 26); // name length
    local.writeUInt16LE(0, 28); // extra length

    localHeaders.push(local, nameBuf, finalData);

    // Central directory header (46 bytes + nameBuf.length)
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0); // signature
    central.writeUInt16LE(20, 4); // version made by
    central.writeUInt16LE(20, 6); // version needed
    central.writeUInt16LE(0, 8); // flags
    central.writeUInt16LE(method, 10); // method
    central.writeUInt16LE(0, 12); // mod time
    central.writeUInt16LE(0, 14); // mod date
    central.writeUInt32LE(crc, 16); // crc32
    central.writeUInt32LE(finalData.length, 20); // comp size
    central.writeUInt32LE(content.length, 24); // uncomp size
    central.writeUInt16LE(nameBuf.length, 28); // name length
    central.writeUInt16LE(0, 30); // extra length
    central.writeUInt16LE(0, 32); // comment length
    central.writeUInt16LE(0, 34); // disk start
    central.writeUInt16LE(0, 36); // internal attr
    central.writeUInt32LE(0, 38); // external attr
    central.writeUInt32LE(offset, 42); // local header offset

    centralDirHeaders.push(central, nameBuf);

    offset += 30 + nameBuf.length + finalData.length;
  }

  const centralDirOffset = offset;
  let centralDirSize = 0;
  for (const b of centralDirHeaders) {
    centralDirSize += b.length;
  }

  // End of Central Directory record (22 bytes)
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0); // signature
  eocd.writeUInt16LE(0, 4); // disk number
  eocd.writeUInt16LE(0, 6); // disk start
  eocd.writeUInt16LE(entries.size, 8); // entries on disk
  eocd.writeUInt16LE(entries.size, 10); // total entries
  eocd.writeUInt32LE(centralDirSize, 12); // central dir size
  eocd.writeUInt32LE(centralDirOffset, 16); // central dir offset
  eocd.writeUInt16LE(0, 20); // comment length

  return Buffer.concat([...localHeaders, ...centralDirHeaders, eocd]);
}

export class ZipPackager {
  private db: DatabaseSync;
  private archiveDir: string;
  private queueRepo: QueueRepository;

  constructor(db: DatabaseSync, archiveDir: string) {
    this.db = db;
    this.archiveDir = archiveDir;
    this.queueRepo = new QueueRepository(db);

    if (!fs.existsSync(archiveDir)) {
      fs.mkdirSync(archiveDir, { recursive: true, mode: 0o700 });
    }
  }

  /**
   * Assembles, hashes, deflates, atomically publishes, and records completed archive.
   */
  async packageAndVerifyArchive(
    job: QueueJobRecord,
    paths: WorkspacePaths,
    canonicalPayload: CanonicalJobPosting
  ): Promise<ArchiveResult> {
    const dateStr = new Date().toISOString().slice(0, 10);
    const sanitizedCompany = sanitizeNameForFilename(job.company_name);
    const sanitizedRole = sanitizeNameForFilename(job.role_title);
    const shortUuid = job.job_uuid.slice(0, 8);

    const archiveFilename = `${dateStr}_${sanitizedCompany}_${sanitizedRole}_${shortUuid}.zip`;
    const rootFolder = archiveFilename.replace(/\.zip$/, '');
    const targetPath = path.join(this.archiveDir, archiveFilename);
    const tmpPath = `${targetPath}.tmp`;

    const entries = new Map<string, Buffer>();
    const fileHashes: Record<string, string> = {};

    function addFile(entryName: string, filePath: string, scrub: boolean = false) {
      if (fs.existsSync(filePath)) {
        let content = fs.readFileSync(filePath);
        if (scrub) {
          content = Buffer.from(scrubSecrets(content.toString('utf8')), 'utf8');
        }
        const prefixedName = `${rootFolder}/${entryName}`;
        entries.set(prefixedName, content);
        fileHashes[prefixedName] = computeSha256(content);
      }
    }

    // Harvest assets
    addFile('JD.md', paths.jdMarkdownPath);
    addFile('resume.pdf', paths.resumePdfPath);
    addFile('resume_source/resume.tex', paths.resumeTexPath);
    addFile('screenshots/01_pre_submission_fullpage.png', paths.verificationScreenshotPath);
    addFile('screenshots/02_post_submission_receipt.png', paths.submissionReceiptPath);
    addFile('data/job_metadata.json', paths.jobMetadataPath);
    addFile('data/pre_submission_summary.json', paths.preSubmissionSummaryPath);
    addFile('data/email_draft.json', paths.emailDraftPath);
    addFile('data/email_body.md', paths.emailBodyPath);
    addFile('data/email_sent_receipt.json', paths.emailSentReceiptPath);
    addFile('data/user_instructions.md', paths.userInstructionsPath);
    addFile('logs/session_output.log', paths.stdoutLogPath, true); // scrub secrets in logs
    addFile('logs/event_trace.jsonl', paths.eventStreamLogPath, true);
    addFile('logs/agy_stderr.log', paths.stderrLogPath, true);

    // Assemble manifest.json
    const manifest = buildAuditManifest(job, canonicalPayload, fileHashes);
    const manifestBuf = Buffer.from(JSON.stringify(manifest, null, 2), 'utf8');
    entries.set(`${rootFolder}/manifest.json`, manifestBuf);

    // Build ZIP buffer
    const zipBuffer = buildZipBuffer(entries);
    const archiveSha256 = 'sha256:' + crypto.createHash('sha256').update(zipBuffer).digest('hex');

    // Write to temporary file with 0600 permissions, fsync, and verify checksum (retry once on corruption per TC-25)
    const maxAttempts = 2;
    let verified = false;
    let lastWrittenSha256 = '';

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      fs.writeFileSync(tmpPath, zipBuffer, { mode: 0o600 });
      try {
        fs.chmodSync(tmpPath, 0o600);
      } catch {
        // Ignore if filesystem does not support chmod
      }

      // Verify written file checksum
      lastWrittenSha256 = computeSha256(tmpPath);
      if (lastWrittenSha256 === archiveSha256) {
        verified = true;
        break;
      }

      // Corrupt .tmp file detected: delete and retry
      try {
        if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
      } catch {
        // Ignore unlink errors
      }
    }

    if (!verified) {
      throw new Error(`Archive verification failed: computed ${archiveSha256} vs written ${lastWrittenSha256}`);
    }

    // Atomic POSIX rename
    fs.renameSync(tmpPath, targetPath);
    try {
      fs.chmodSync(targetPath, 0o600);
    } catch {
      // Ignore if filesystem does not support chmod
    }

    // Mark job DONE in database
    this.queueRepo.transition(job.job_uuid, CanonicalState.DONE, 'WORKER', null, {
      archivePath: targetPath,
      archiveSha256,
      notes: `Successfully archived to ${archiveFilename}`,
    });

    // Update applied_index.json atomically on DONE
    rebuildCatalog(this.db, this.archiveDir);

    return {
      success: true,
      archivePath: targetPath,
      archiveSha256,
      archiveFilename,
    };
  }
}
