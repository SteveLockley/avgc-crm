// Bring the database back to the state held in a backup.
//
// Restore works one part file per request and only writes the rows that
// differ: it compares each part with the live rows in the same rowid range,
// removes rows the backup does not have, then adds or corrects the rest. That
// keeps every request small, lets the page show exactly what a restore will
// change before anything is written, and means a restore that is interrupted
// can simply be run again.
//
// Order matters because of foreign keys: rows are removed from referencing
// tables first (parts last to first), then added to referenced tables first
// (parts first to last).

import {
  BACKUP_FORMAT, MANIFEST_FILE, quoteIdent, sha256Hex,
  type Manifest, type Part, type Slice,
} from './format';
import { readSchema } from './schema';
import type { BackupStore } from './store';

export type RestoreMode = 'compare' | 'delete' | 'upsert';

/** Tables a restore never touches: the record of the backups themselves. */
export const NEVER_RESTORED = ['backup_runs'];

const ROWID = '__rowid__';
/**
 * Row writes per request; the page calls again until a part is finished. Kept
 * well inside Cloudflare's 1,000 queries per request even when every write has
 * to be retried singly.
 */
export const MAX_WRITES_PER_CALL = 250;
const STATEMENTS_PER_BATCH = 50;
const BYTES_PER_BATCH = 1_000_000;
const ROWIDS_PER_DELETE = 2000;
const MAX_ERRORS_REPORTED = 20;

type Row = Record<string, unknown>;

export interface TableCounts {
  /** Rows identical in the backup and the database. */
  same: number;
  /** Rows in both, with different contents. */
  changed: number;
  /** Rows in the backup that the database lacks. */
  missing: number;
  /** Rows in the database that the backup does not have. */
  extra: number;
  deleted: number;
  inserted: number;
  updated: number;
  failed: number;
}

export interface RestoreError {
  table: string;
  rowid?: number;
  message: string;
}

export interface PartResult {
  part: number;
  mode: RestoreMode;
  tables: Record<string, TableCounts>;
  /** Tables in the backup that the database does not have (or that are never restored). */
  skipped: string[];
  errors: RestoreError[];
  /** Pass back as `cursor` to carry on with the same part; null when it is finished. */
  more: { skip: number } | null;
}

export interface BackupDescription {
  name: string;
  createdAt: string;
  source: string;
  parts: number;
  totals: Manifest['totals'];
  tables: { name: string; rows: number; inDatabase: boolean }[];
  /** Tables created since the backup was taken; a restore leaves them as they are. */
  onlyInDatabase: string[];
}

const emptyCounts = (): TableCounts =>
  ({ same: 0, changed: 0, missing: 0, extra: 0, deleted: 0, inserted: 0, updated: 0, failed: 0 });

const sameValue = (a: unknown, b: unknown) =>
  (a ?? null) === (b ?? null) || (typeof a === 'number' && typeof b === 'number' && Number.isNaN(a) && Number.isNaN(b));

export async function loadManifest(store: BackupStore, name: string): Promise<Manifest> {
  if (name.endsWith('.json')) {
    throw new Error('This backup is in the old single-file format and cannot be restored from this page.');
  }
  const text = await store.get(name, MANIFEST_FILE);
  if (text === null) throw new Error('This backup has no manifest, so it did not finish and cannot be restored.');
  const manifest = JSON.parse(text) as Manifest;
  if (manifest.format !== BACKUP_FORMAT) throw new Error(`Backup format ${manifest.format} is not supported.`);
  return manifest;
}

async function loadPart(store: BackupStore, manifest: Manifest, number: number): Promise<Part> {
  const entry = manifest.parts[number - 1];
  if (!entry) throw new Error(`Backup has no part ${number}.`);
  const text = await store.get(manifest.name, entry.file);
  if (text === null) throw new Error(`${entry.file} is missing from the backup.`);
  if ((await sha256Hex(text)) !== entry.sha256) throw new Error(`${entry.file} is damaged (checksum does not match).`);
  return JSON.parse(text) as Part;
}

async function databaseTables(db: any): Promise<Set<string>> {
  const result = await db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table'`).all();
  return new Set((result.results || []).map((r: any) => r.name as string));
}

export async function describeBackup(db: any, store: BackupStore, name: string): Promise<BackupDescription> {
  const manifest = await loadManifest(store, name);
  const schema = await readSchema(db);
  const live = new Set(schema.tables);
  const inBackup = new Set(manifest.tables.map(t => t.name));
  return {
    name: manifest.name,
    createdAt: manifest.createdAt,
    source: manifest.source,
    parts: manifest.parts.length,
    totals: manifest.totals,
    tables: manifest.tables.map(t => ({ ...t, inDatabase: live.has(t.name) && !NEVER_RESTORED.includes(t.name) })),
    onlyInDatabase: schema.tables.filter(t => !inBackup.has(t) && !NEVER_RESTORED.includes(t)),
  };
}

/** The live rows covering the same rowid range as a slice. */
function rangeQuery(db: any, slice: Slice, columns: string) {
  const table = quoteIdent(slice.table);
  const upTo = slice.final ? null : slice.rowids[slice.rowids.length - 1];
  const where: string[] = [];
  const values: number[] = [];
  if (slice.after !== null) { where.push('rowid > ?'); values.push(slice.after); }
  if (upTo !== null) { where.push('rowid <= ?'); values.push(upTo); }
  const statement = db.prepare(
    `SELECT ${columns} FROM ${table}${where.length ? ' WHERE ' + where.join(' AND ') : ''} ORDER BY rowid`
  );
  return values.length ? statement.bind(...values) : statement;
}

interface WriteOp {
  table: string;
  rowid: number;
  kind: 'insert' | 'update';
  sql: string;
  values: unknown[];
  bytes: number;
}

const isForeignKeyError = (message: string) => /FOREIGN KEY/i.test(message);

/** Run writes in transactions; if one is refused, run its statements singly to find the rows at fault. */
async function applyWrites(db: any, ops: WriteOp[]): Promise<{ done: WriteOp[]; failed: { op: WriteOp; message: string }[] }> {
  const done: WriteOp[] = [];
  const failed: { op: WriteOp; message: string }[] = [];
  const bind = (op: WriteOp) => db.prepare(op.sql).bind(...op.values);

  for (let start = 0; start < ops.length;) {
    const batch: WriteOp[] = [];
    let bytes = 0;
    while (start < ops.length && batch.length < STATEMENTS_PER_BATCH &&
           (batch.length === 0 || bytes + ops[start].bytes <= BYTES_PER_BATCH)) {
      bytes += ops[start].bytes;
      batch.push(ops[start++]);
    }
    try {
      // Deferred checks let a row and the row it refers to arrive in the same transaction in either order
      await db.batch([db.prepare('PRAGMA defer_foreign_keys = ON'), ...batch.map(bind)]);
      done.push(...batch);
    } catch {
      for (const op of batch) {
        try {
          await bind(op).run();
          done.push(op);
        } catch (e: any) {
          failed.push({ op, message: e?.message || String(e) });
        }
      }
    }
  }

  // A row refused for a missing parent may only have been waiting for a later row in this same run
  const waiting = failed.filter(f => isForeignKeyError(f.message));
  if (waiting.length && done.length) {
    for (const item of waiting) {
      try {
        await bind(item.op).run();
        done.push(item.op);
        failed.splice(failed.indexOf(item), 1);
      } catch { /* still refused: reported */ }
    }
  }
  return { done, failed };
}

/**
 * Work through one part of a backup.
 *   compare  count how the database differs from the backup; writes nothing
 *   delete   remove rows the backup does not have
 *   upsert   add missing rows and correct changed ones
 */
export async function processPart(
  db: any,
  store: BackupStore,
  name: string,
  partNumber: number,
  mode: RestoreMode,
  cursor?: { skip: number } | null
): Promise<PartResult> {
  const manifest = await loadManifest(store, name);
  const part = await loadPart(store, manifest, partNumber);
  const live = await databaseTables(db);

  const result: PartResult = { part: partNumber, mode, tables: {}, skipped: [], errors: [], more: null };
  const counts = (table: string) => (result.tables[table] ||= emptyCounts());
  const report = (error: RestoreError) => {
    if (result.errors.length < MAX_ERRORS_REPORTED) result.errors.push(error);
  };

  const slices = part.slices.filter(slice => {
    const usable = live.has(slice.table) && !NEVER_RESTORED.includes(slice.table);
    if (!usable && !result.skipped.includes(slice.table)) result.skipped.push(slice.table);
    return usable;
  });
  if (slices.length === 0) return result;

  if (mode === 'delete') {
    const current = await db.batch(slices.map(slice => rangeQuery(db, slice, `rowid AS ${ROWID}`)));
    // Last slice first: tables that reference others come later in a backup
    for (let i = slices.length - 1; i >= 0; i--) {
      const slice = slices[i];
      const inBackup = new Set(slice.rowids);
      const extra = ((current[i].results || []) as Row[])
        .map(row => row[ROWID] as number)
        .filter(rowid => !inBackup.has(rowid));
      if (extra.length === 0) continue;
      const statements = [db.prepare('PRAGMA defer_foreign_keys = ON')];
      for (let start = 0; start < extra.length; start += ROWIDS_PER_DELETE) {
        // rowids are integers read from the database, so they are safe to write into the statement
        const ids = extra.slice(start, start + ROWIDS_PER_DELETE).map(id => Math.trunc(Number(id))).join(',');
        statements.push(db.prepare(`DELETE FROM ${quoteIdent(slice.table)} WHERE rowid IN (${ids})`));
      }
      try {
        await db.batch(statements);
        counts(slice.table).deleted += extra.length;
      } catch (e: any) {
        counts(slice.table).failed += extra.length;
        report({ table: slice.table, message: `Could not remove ${extra.length} rows: ${e?.message || e}` });
      }
    }
    return result;
  }

  // compare and upsert both need the live rows, and the live columns (a column
  // added or dropped since the backup is left out of the comparison)
  const tableNames = [...new Set(slices.map(s => s.table))];
  const liveColumns = new Map<string, Set<string>>();
  for (const table of tableNames) {
    const info = await db.prepare(`PRAGMA table_info(${quoteIdent(table)})`).all();
    liveColumns.set(table, new Set((info.results || []).map((c: any) => c.name as string)));
  }
  const current = await db.batch(slices.map(slice => rangeQuery(db, slice, `rowid AS ${ROWID}, *`)));

  const ops: WriteOp[] = [];
  slices.forEach((slice, i) => {
    const table = quoteIdent(slice.table);
    const tally = counts(slice.table);
    const columns = slice.columns
      .map((name, index) => ({ name, index }))
      .filter(c => liveColumns.get(slice.table)!.has(c.name));
    const liveRows = new Map<number, Row>();
    for (const row of (current[i].results || []) as Row[]) liveRows.set(row[ROWID] as number, row);

    const updates: WriteOp[] = [];
    const inserts: WriteOp[] = [];
    slice.rowids.forEach((rowid, r) => {
      const wanted = slice.rows[r];
      const existing = liveRows.get(rowid);
      if (!existing) {
        tally.missing++;
        if (mode !== 'upsert') return;
        const values = columns.map(c => wanted[c.index] ?? null);
        inserts.push({
          table: slice.table, rowid, kind: 'insert',
          // rowid is given as well as the columns so tables without an integer key keep their row numbers
          sql: `INSERT INTO ${table} (rowid${columns.map(c => ', ' + quoteIdent(c.name)).join('')}) ` +
               `VALUES (?${', ?'.repeat(columns.length)})`,
          values: [rowid, ...values],
          bytes: JSON.stringify(values).length,
        });
        return;
      }
      liveRows.delete(rowid);
      const differing = columns.filter(c => !sameValue(wanted[c.index], existing[c.name]));
      if (differing.length === 0) { tally.same++; return; }
      tally.changed++;
      if (mode !== 'upsert') return;
      const values = differing.map(c => wanted[c.index] ?? null);
      updates.push({
        table: slice.table, rowid, kind: 'update',
        sql: `UPDATE ${table} SET ${differing.map(c => quoteIdent(c.name) + ' = ?').join(', ')} WHERE rowid = ?`,
        values: [...values, rowid],
        bytes: JSON.stringify(values).length,
      });
    });
    tally.extra += liveRows.size;
    // Corrections before additions, so a value freed by a correction can be used by a new row
    ops.push(...updates, ...inserts);
  });

  if (mode === 'compare') return result;

  // Rows refused on an earlier call for this part are still first in the list: step over them
  const skip = Math.min(cursor?.skip || 0, ops.length);
  const attempt = ops.slice(skip, skip + MAX_WRITES_PER_CALL);
  const { done, failed } = await applyWrites(db, attempt);
  for (const op of done) counts(op.table)[op.kind === 'insert' ? 'inserted' : 'updated']++;
  for (const { op, message } of failed) {
    counts(op.table).failed++;
    report({ table: op.table, rowid: op.rowid, message });
  }
  if (skip + attempt.length < ops.length) result.more = { skip: skip + failed.length };
  return result;
}

/** After the last part: rebuild the search indexes and record the restore. */
export async function finishRestore(
  db: any,
  store: BackupStore,
  name: string,
  actor: string,
  summary: unknown
): Promise<{ rebuilt: string[] }> {
  const manifest = await loadManifest(store, name);
  const schema = await readSchema(db);
  const rebuilt: string[] = [];
  for (const index of schema.searchIndexes) {
    const ident = quoteIdent(index);
    await db.prepare(`INSERT INTO ${ident}(${ident}) VALUES('rebuild')`).run();
    rebuilt.push(index);
  }
  if (schema.tables.includes('audit_log')) {
    await db.prepare(
      `INSERT INTO audit_log (user_email, action, entity_type, entity_id, details) VALUES (?, 'restore', 'database', NULL, ?)`
    ).bind(actor, JSON.stringify({ backup: manifest.name, takenAt: manifest.createdAt, summary })).run();
  }
  return { rebuilt };
}
