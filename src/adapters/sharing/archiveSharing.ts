import fs from 'node:fs';

export interface ArchiveSharingAdapter {
  exportArchive(archivePath: string): Promise<{ success: boolean; shareUrl?: string; localPath: string }>;
}

export class DefaultArchiveSharingAdapter implements ArchiveSharingAdapter {
  async exportArchive(archivePath: string): Promise<{ success: boolean; shareUrl?: string; localPath: string }> {
    if (!fs.existsSync(archivePath)) {
      throw new Error(`Archive not found at path: ${archivePath}`);
    }
    // By default, deployment-agnostic return provides verified local filesystem path
    return {
      success: true,
      localPath: archivePath,
    };
  }
}
