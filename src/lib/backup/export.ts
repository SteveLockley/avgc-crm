// Export the whole database into a backup folder, a part at a time.
//
// Nothing here holds more than a couple of megabytes of rows at once: tables
// are read in pages sized from a small sample, and a part file is uploaded and
// dropped as soon as it is full.

import {
  BACKUP_FORMAT, MANIFEST_FILE, PART_BYTES,
  byteLength, partFileName, quoteIdent, sha256Hex,
  type Manifest, type ManifestPart, type Part, type Slice,
} from './format';
import { readSchema } from './schema';
import type { BackupStore } from './store';

const ROWID = '__rowid__';
const PROBE_ROWS = 3;
const STATEMENTS_PER_BATCH = 40;
/** Rows are read in pages of about this many bytes. */
const PAGE_BYTES = 1_000_000;
const MAX_PAGE_ROWS = 5000;
/** Tables estimated under this size are read whole, several to a query batch. */
const SMALL_TABLE_BYTES = 400_000;
const SMALL_TABLE_ROWS = 2000;

type Row = Record<string, unknown>;

interface TablePlan {
  name: string;
  rows: number;
  rowBytes: number;
}

const rowBytes = (row: Row) => JSON.stringify(row).length;

async function planTables(db: any, tables: string[]): Promise<TablePlan[]> {
  const plans: TablePlan[] = [];
  const perBatch = Math.floor(STATEMENTS_PER_BATCH / 2);
  for (let i = 0; i < tables.length; i += perBatch) {
    const chunk = tables.slice(i, i + perBatch);
    const results = await db.batch(chunk.flatMap(name => [
      db.prepare(`SELECT COUNT(*) AS n FROM ${quoteIdent(name)}`),
      db.prepare(`SELECT * FROM ${quoteIdent(name)} LIMIT ${PROBE_ROWS}`),
    ]));
    chunk.forEach((name, j) => {
      const count = Number(results[j * 2].results?.[0]?.n || 0);
      const sample = (results[j * 2 + 1].results || []) as Row[];
      // Size the pages from the largest sampled row, so a table of big rows starts small
      const largest = sample.reduce((max, row) => Math.max(max, rowBytes(row)), 0);
      plans.push({ name, rows: count, rowBytes: Math.max(largest, 64) });
    });
  }
  return plans;
}

/** Collects rows into part files and uploads each one as it fills. */
class PartWriter {
  readonly parts: ManifestPart[] = [];
  readonly rowsByTable = new Map<string, number>();
  private slices: Slice[] = [];
  private bytes = 0;
  private lastRowid = new Map<string, number>();

  constructor(private store: BackupStore, private folder: string) {}

  private openSlice(table: string): Slice {
    const last = this.slices[this.slices.length - 1];
    if (last && last.table === table && !last.final) return last;
    const slice: Slice = {
      table, after: this.lastRowid.get(table) ?? null, final: false, columns: [], rowids: [], rows: [],
    };
    this.slices.push(slice);
    return slice;
  }

  async add(table: string, rows: Row[]): Promise<void> {
    for (const row of rows) {
      const slice = this.openSlice(table);
      if (slice.rows.length === 0) slice.columns = Object.keys(row).filter(c => c !== ROWID);
      const values = slice.columns.map(c => row[c] ?? null);
      slice.rowids.push(row[ROWID] as number);
      slice.rows.push(values);
      this.lastRowid.set(table, row[ROWID] as number);
      this.rowsByTable.set(table, (this.rowsByTable.get(table) || 0) + 1);
      this.bytes += JSON.stringify(values).length + 12;
      if (this.bytes >= PART_BYTES) await this.flush();
    }
  }

  /** The table has no more rows: its last slice runs to the end of the table. */
  endTable(table: string): void {
    if (!this.rowsByTable.has(table)) this.rowsByTable.set(table, 0);
    this.openSlice(table).final = true;
  }

  async flush(): Promise<void> {
    if (this.slices.length === 0) return;
    const number = this.parts.length + 1;
    const part: Part = { part: number, slices: this.slices };
    const text = JSON.stringify(part);
    const file = partFileName(number);
    await this.store.put(this.folder, file, text);
    this.parts.push({
      file,
      bytes: byteLength(text),
      rows: this.slices.reduce((sum, s) => sum + s.rows.length, 0),
      sha256: await sha256Hex(text),
      tables: [...new Set(this.slices.map(s => s.table))],
    });
    this.slices = [];
    this.bytes = 0;
  }
}

/**
 * Write a complete backup into `folder` (which must already exist) and return
 * its manifest. The manifest is written last, so a folder that has one is a
 * finished backup.
 */
export async function exportDatabase(
  db: any,
  store: BackupStore,
  options: { folder: string; source: string; now?: Date }
): Promise<Manifest> {
  const schema = await readSchema(db);
  const plans = await planTables(db, schema.tables);
  const writer = new PartWriter(store, options.folder);
  const select = (name: string) => `SELECT rowid AS ${ROWID}, * FROM ${quoteIdent(name)}`;

  for (let i = 0; i < plans.length;) {
    const isSmall = (p: TablePlan) => p.rows <= SMALL_TABLE_ROWS && p.rows * p.rowBytes <= SMALL_TABLE_BYTES;

    if (isSmall(plans[i])) {
      // Read a run of small tables whole, in one query batch
      const group: TablePlan[] = [];
      let estimate = 0;
      while (i < plans.length && isSmall(plans[i]) && group.length < STATEMENTS_PER_BATCH &&
             (group.length === 0 || estimate + plans[i].rows * plans[i].rowBytes <= PAGE_BYTES)) {
        estimate += plans[i].rows * plans[i].rowBytes;
        group.push(plans[i++]);
      }
      const results = await db.batch(group.map(p => db.prepare(`${select(p.name)} ORDER BY rowid`)));
      for (let j = 0; j < group.length; j++) {
        await writer.add(group[j].name, (results[j].results || []) as Row[]);
        writer.endTable(group[j].name);
      }
      continue;
    }

    // A larger table: page through it by rowid, sizing each page from what came before
    const plan = plans[i++];
    let perRow = plan.rowBytes;
    let last: number | null = null;
    for (;;) {
      const limit = Math.max(2, Math.min(MAX_PAGE_ROWS, Math.floor(PAGE_BYTES / perRow)));
      const statement = last === null
        ? db.prepare(`${select(plan.name)} ORDER BY rowid LIMIT ?`).bind(limit)
        : db.prepare(`${select(plan.name)} WHERE rowid > ? ORDER BY rowid LIMIT ?`).bind(last, limit);
      const page = ((await statement.all()).results || []) as Row[];
      if (page.length === 0) break;
      await writer.add(plan.name, page);
      last = page[page.length - 1][ROWID] as number;
      if (page.length < limit) break;
      const observed = page.reduce((sum, row) => sum + rowBytes(row), 0) / page.length;
      perRow = Math.max(64, observed);
    }
    writer.endTable(plan.name);
  }
  await writer.flush();

  const tables = schema.tables.map(name => ({ name, rows: writer.rowsByTable.get(name) || 0 }));
  const manifest: Manifest = {
    format: BACKUP_FORMAT,
    name: options.folder,
    createdAt: (options.now || new Date()).toISOString(),
    source: options.source,
    tables,
    searchIndexes: schema.searchIndexes,
    parts: writer.parts,
    totals: {
      tables: tables.length,
      rows: tables.reduce((sum, t) => sum + t.rows, 0),
      bytes: writer.parts.reduce((sum, p) => sum + p.bytes, 0),
    },
    schema: schema.objects,
  };
  await store.put(options.folder, MANIFEST_FILE, JSON.stringify(manifest, null, 1));
  return manifest;
}
