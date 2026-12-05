// A BackupStore held in memory, for tests.
import type { BackupStore, StoredItem } from '../../src/lib/backup/store';

export class MemoryBackupStore implements BackupStore {
  folders = new Map<string, Map<string, string>>();
  /** Old-format single files, by name. */
  files = new Map<string, string>();
  /** Set to make the next put fail, to simulate SharePoint going away mid-backup. */
  failPutAfter = Infinity;
  puts = 0;

  async list(): Promise<StoredItem[]> {
    const size = (m: Map<string, string>) => [...m.values()].reduce((sum, text) => sum + text.length, 0);
    return [
      ...[...this.folders].map(([name, files]) => ({ name, isFolder: true, size: size(files), modified: '' })),
      ...[...this.files].map(([name, text]) => ({ name, isFolder: false, size: text.length, modified: '' })),
    ];
  }
  async createFolder(name: string) {
    if (this.folders.has(name)) throw new Error('folder exists');
    this.folders.set(name, new Map());
  }
  async put(folder: string, file: string, content: string) {
    if (++this.puts > this.failPutAfter) throw new Error('SharePoint unavailable');
    this.folders.get(folder)!.set(file, content);
  }
  async get(folder: string, file: string) {
    return this.folders.get(folder)?.get(file) ?? null;
  }
  async remove(name: string) {
    this.folders.delete(name);
    this.files.delete(name);
  }
}
