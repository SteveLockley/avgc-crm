// Shape of a database backup in SharePoint.
//
// A backup is a folder, Backups/avgc-backup-<UTC timestamp>/, holding:
//   part-0001.json …  the rows, split so no file is much over PART_BYTES
//   manifest.json     written last; a folder without one is an unfinished backup
//
// Splitting matters: the database no longer fits comfortably in one Worker
// request as a single JSON document, and restore works through one part per
// request.

export const BACKUP_PREFIX = 'avgc-backup-';
export const MANIFEST_FILE = 'manifest.json';
export const BACKUP_FORMAT = 2;

/** Target size of one part file. Rows are never split, so a part can run over. */
export const PART_BYTES = 1_500_000;

/** One table's rows, or a run of them, inside a part. */
export interface Slice {
  table: string;
  /** Rows in this slice have rowid > after (null = from the start of the table). */
  after: number | null;
  /** True when this slice runs to the end of the table. */
  final: boolean;
  columns: string[];
  rowids: number[];
  rows: unknown[][];
}

export interface Part {
  part: number;
  slices: Slice[];
}

export interface ManifestPart {
  file: string;
  bytes: number;
  rows: number;
  sha256: string;
  tables: string[];
}

export interface ManifestTable {
  name: string;
  rows: number;
}

export interface SchemaObject {
  type: string;
  name: string;
  tbl_name: string;
  sql: string;
}

export interface Manifest {
  format: number;
  name: string;
  createdAt: string;
  source: string;
  /** Tables in restore order: a table always comes after the tables it references. */
  tables: ManifestTable[];
  /** Search indexes (FTS5); not backed up as rows, rebuilt after a restore. */
  searchIndexes: string[];
  parts: ManifestPart[];
  totals: { tables: number; rows: number; bytes: number };
  /** Everything needed to recreate an empty database. */
  schema: SchemaObject[];
}

export function partFileName(part: number): string {
  return `part-${String(part).padStart(4, '0')}.json`;
}

/** avgc-backup-2026-12-05T02-00-07 */
export function backupName(now: Date): string {
  return BACKUP_PREFIX + now.toISOString().slice(0, 19).replace(/:/g, '-');
}

const NAME_PATTERN = /^avgc-backup-(\d{4})-(\d{2})-(\d{2})T(\d{2})-(\d{2})-(\d{2})(\.json)?$/;

/** True for names this system wrote. Anything else in the folder is left alone. */
export function isBackupName(name: string): boolean {
  return NAME_PATTERN.test(name);
}

/** When the backup was taken, read from its name; null if it is not one of ours. */
export function backupTime(name: string): Date | null {
  const m = NAME_PATTERN.exec(name);
  if (!m) return null;
  const time = Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]);
  return Number.isNaN(time) ? null : new Date(time);
}

export async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map(b => b.toString(16).padStart(2, '0')).join('');
}

export function byteLength(text: string): number {
  return new TextEncoder().encode(text).length;
}

export function quoteIdent(name: string): string {
  return '"' + name.replace(/"/g, '""') + '"';
}
