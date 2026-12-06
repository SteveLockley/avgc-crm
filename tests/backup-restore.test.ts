// Backup and restore, run against the real code in src/lib/backup with
// better-sqlite3 standing in for D1 and memory standing in for SharePoint.

import { describe, it, expect, beforeEach } from 'vitest';
import Database from 'better-sqlite3';
import { fakeD1, dumpDatabase } from './helpers/fake-d1';
import { MemoryBackupStore } from './helpers/memory-backup-store';
import { exportDatabase } from '../src/lib/backup/export';
import { backupName, backupTime, isBackupName, MANIFEST_FILE, PART_BYTES, type Manifest, type Part } from '../src/lib/backup/format';
import { referencedTables, restoreOrder, readSchema } from '../src/lib/backup/schema';
import { describeBackup, processPart, MAX_WRITES_PER_CALL } from '../src/lib/backup/restore';
import { compareBackup, restoreBackup, type RestorePost } from '../src/lib/backup/restore-client';
import { backupsToPrune } from '../src/lib/backup/retention';
import { runBackup, backupStatus } from '../src/lib/backup/runs';
import { POST as backupPost } from '../src/pages/api/backup';
import { GET as restoreGet, POST as restorePost } from '../src/pages/api/restore';

const SCHEMA = `
  CREATE TABLE members (
    id INTEGER PRIMARY KEY AUTOINCREMENT, first_name TEXT, surname TEXT NOT NULL, email TEXT UNIQUE,
    balance REAL DEFAULT 0, payer_id INTEGER REFERENCES members(id) ON DELETE SET NULL
  );
  CREATE TABLE invoices (
    id INTEGER PRIMARY KEY AUTOINCREMENT, member_id INTEGER NOT NULL REFERENCES members(id) ON DELETE CASCADE,
    total REAL, notes TEXT
  );
  CREATE TABLE invoice_items (
    id INTEGER PRIMARY KEY AUTOINCREMENT, invoice_id INTEGER NOT NULL REFERENCES invoices(id) ON DELETE CASCADE, description TEXT
  );
  CREATE TABLE app_settings (key TEXT PRIMARY KEY, value TEXT);
  CREATE TABLE readings (id INTEGER PRIMARY KEY AUTOINCREMENT, taken_at TEXT, kwh REAL);
  CREATE TABLE reports (id INTEGER PRIMARY KEY AUTOINCREMENT, body TEXT);
  CREATE TABLE audit_log (id INTEGER PRIMARY KEY AUTOINCREMENT, user_email TEXT, action TEXT NOT NULL, entity_type TEXT, entity_id INTEGER, details TEXT, created_at TEXT DEFAULT (datetime('now')));
  CREATE TABLE backup_runs (
    id INTEGER PRIMARY KEY AUTOINCREMENT, started_at TEXT NOT NULL, finished_at TEXT, source TEXT NOT NULL, actor TEXT,
    status TEXT NOT NULL, folder TEXT, table_count INTEGER, row_count INTEGER, byte_count INTEGER, part_count INTEGER,
    pruned_count INTEGER, error TEXT
  );
  CREATE INDEX idx_invoices_member ON invoices(member_id);
  CREATE VIRTUAL TABLE members_fts USING fts5(surname, first_name, email, content='members', content_rowid='id');
  CREATE TRIGGER members_ai AFTER INSERT ON members BEGIN
    INSERT INTO members_fts(rowid, surname, first_name, email) VALUES (new.id, new.surname, new.first_name, new.email);
  END;
  CREATE TRIGGER members_ad AFTER DELETE ON members BEGIN
    INSERT INTO members_fts(members_fts, rowid, surname, first_name, email) VALUES('delete', old.id, old.surname, old.first_name, old.email);
  END;
  CREATE TRIGGER members_au AFTER UPDATE ON members BEGIN
    INSERT INTO members_fts(members_fts, rowid, surname, first_name, email) VALUES('delete', old.id, old.surname, old.first_name, old.email);
    INSERT INTO members_fts(rowid, surname, first_name, email) VALUES (new.id, new.surname, new.first_name, new.email);
  END;
`;

function seed(raw: Database.Database) {
  const member = raw.prepare(`INSERT INTO members (first_name, surname, email, balance, payer_id) VALUES (?, ?, ?, ?, ?)`);
  // Member 1 is a dependant of member 3, who is added after them
  member.run('Ann', 'Archer', 'ann@example.org', 12.5, null);
  member.run('Bob', "O'Brien", 'bob@example.org', 0, null);
  member.run('Cat', 'Çelik', null, -3.25, null);
  raw.prepare(`UPDATE members SET payer_id = 3 WHERE id = 1`).run();
  raw.prepare(`INSERT INTO invoices (member_id, total, notes) VALUES (1, 450, 'Line one\nLine "two"'), (3, 99.99, NULL)`).run();
  raw.prepare(`INSERT INTO invoice_items (invoice_id, description) VALUES (1, 'Subscription'), (1, 'Locker'), (2, 'Subscription')`).run();
  raw.prepare(`INSERT INTO app_settings (key, value) VALUES ('season', '2026'), ('club', 'AVGC')`).run();
  const reading = raw.prepare(`INSERT INTO readings (taken_at, kwh) VALUES (?, ?)`);
  for (let i = 0; i < 1200; i++) reading.run(`2026-07-01T${String(i % 24).padStart(2, '0')}:00`, i / 7);
}

function newDatabase(withData = true) {
  const raw = new Database(':memory:');
  raw.exec(SCHEMA);
  if (withData) seed(raw);
  return { raw, db: fakeD1(raw) };
}

const FOLDER = 'avgc-backup-2026-12-05T02-15-00';
async function takeBackup(db: any, store: MemoryBackupStore, folder = FOLDER) {
  await store.createFolder(folder);
  return exportDatabase(db, store, { folder, source: 'manual', now: new Date('2026-12-05T02:15:00Z') });
}

/** Calls the library the way the restore endpoint does. */
const directPost = (db: any, store: MemoryBackupStore): RestorePost => async body => {
  if (body.action === 'part') return processPart(db, store, body.name as string, body.part as number, body.mode as any, body.cursor as any);
  if (body.action === 'finish') {
    const { finishRestore } = await import('../src/lib/backup/restore');
    return finishRestore(db, store, body.name as string, 'admin@example.org', body.summary);
  }
  throw new Error('unexpected action');
};

let source: ReturnType<typeof newDatabase>;
let store: MemoryBackupStore;
beforeEach(() => {
  source = newDatabase();
  store = new MemoryBackupStore();
});

describe('backup', () => {
  it('writes every data table, parents before the tables that reference them', async () => {
    const manifest = await takeBackup(source.db, store);
    const names = manifest.tables.map(t => t.name);
    expect(names.indexOf('members')).toBeLessThan(names.indexOf('invoices'));
    expect(names.indexOf('invoices')).toBeLessThan(names.indexOf('invoice_items'));
    expect(Object.fromEntries(manifest.tables.map(t => [t.name, t.rows]))).toMatchObject({
      members: 3, invoices: 2, invoice_items: 3, app_settings: 2, readings: 1200, reports: 0,
    });
    expect(manifest.totals.rows).toBe(manifest.tables.reduce((sum, t) => sum + t.rows, 0));
    expect(JSON.parse(store.folders.get(FOLDER)!.get(MANIFEST_FILE)!)).toEqual(manifest);
  });

  it('leaves the search index out of the rows but keeps what is needed to recreate it', async () => {
    const manifest = await takeBackup(source.db, store);
    expect(manifest.searchIndexes).toEqual(['members_fts']);
    expect(manifest.tables.some(t => t.name.startsWith('members_fts'))).toBe(false);
    const kinds = manifest.schema.map(o => `${o.type}:${o.name}`);
    expect(kinds).toContain('table:members_fts');
    expect(kinds).toContain('trigger:members_au');
    expect(kinds).toContain('index:idx_invoices_member');
    expect(kinds.some(k => k.includes('members_fts_'))).toBe(false);
  });

  it('splits a large table across parts so no part is far over the target size', async () => {
    const body = 'x'.repeat(120_000);
    const insert = source.raw.prepare(`INSERT INTO reports (body) VALUES (?)`);
    for (let i = 0; i < 40; i++) insert.run(`${i}:${body}`);
    const manifest = await takeBackup(source.db, store);
    expect(manifest.parts.length).toBeGreaterThan(3);
    for (const part of manifest.parts) expect(part.bytes).toBeLessThan(PART_BYTES + 200_000);

    // The slices of the split table join up with no gaps
    const slices = manifest.parts
      .flatMap(p => (JSON.parse(store.folders.get(FOLDER)!.get(p.file)!) as Part).slices)
      .filter(s => s.table === 'reports');
    expect(slices.length).toBeGreaterThan(1);
    expect(slices[0].after).toBeNull();
    for (let i = 1; i < slices.length; i++) expect(slices[i].after).toBe(slices[i - 1].rowids.at(-1));
    expect(slices.filter(s => s.final)).toHaveLength(1);
    expect(slices.at(-1)!.final).toBe(true);
    expect(slices.flatMap(s => s.rowids)).toEqual(Array.from({ length: 40 }, (_, i) => i + 1));
  });

  it('reads the database in a modest number of queries', async () => {
    await takeBackup(source.db, store);
    expect(source.db.calls.batches + source.db.calls.statements).toBeLessThan(60);
  });
});

describe('restore', () => {
  it('rebuilds an empty database identical to the original', async () => {
    const manifest = await takeBackup(source.db, store);
    const target = newDatabase(false);
    const outcome = await restoreBackup(directPost(target.db, store), FOLDER, manifest.parts.length);

    expect(outcome.clean).toBe(true);
    expect(outcome.inserted).toBe(manifest.totals.rows - 0);   // backup_runs is empty at backup time
    expect(dumpDatabase(target.raw, ['audit_log'])).toEqual(dumpDatabase(source.raw, ['audit_log']));
    // The search index works on the restored copy
    expect(target.raw.prepare(`SELECT rowid FROM members_fts WHERE members_fts MATCH 'Archer'`).all()).toEqual([{ rowid: 1 }]);
    // and the restore is on record
    expect(target.raw.prepare(`SELECT action, user_email FROM audit_log`).all()).toEqual([{ action: 'restore', user_email: 'admin@example.org' }]);
  });

  it('puts a changed database back: edits undone, deletions returned, later additions removed', async () => {
    const manifest = await takeBackup(source.db, store);
    const before = dumpDatabase(source.raw, ['audit_log']);

    const raw = source.raw;
    raw.prepare(`UPDATE members SET surname = 'Changed', balance = 99 WHERE id = 2`).run();
    raw.prepare(`DELETE FROM members WHERE id = 3`).run();                       // cascades to invoice 2 and its item; nulls member 1's payer
    raw.prepare(`INSERT INTO members (first_name, surname, email) VALUES ('New', 'Member', 'new@example.org')`).run();
    raw.prepare(`INSERT INTO invoices (member_id, total) VALUES (4, 10)`).run();  // references the new member
    raw.prepare(`UPDATE app_settings SET value = '2027' WHERE key = 'season'`).run();
    raw.prepare(`DELETE FROM app_settings WHERE key = 'club'`).run();
    raw.prepare(`INSERT INTO app_settings (key, value) VALUES ('extra', 'x')`).run();
    raw.prepare(`DELETE FROM readings WHERE id % 5 = 0`).run();
    raw.prepare(`UPDATE readings SET kwh = kwh + 1 WHERE id % 7 = 0`).run();

    const post = directPost(source.db, store);
    const preview = await compareBackup(post, FOLDER, manifest.parts.length);
    expect(preview.tables.members).toMatchObject({ changed: 2, missing: 1, extra: 1 });   // member 2 edited, member 1's payer nulled
    // 'extra' took over the row number 'club' had, so that row shows as changed, not as one gone and one new
    expect(preview.tables.app_settings).toMatchObject({ changed: 2, missing: 0, extra: 0 });
    // readings 240 gone + 137 altered, members 4, invoices 2, an invoice item, settings 2
    expect(preview.differences).toBe(386);
    // Comparing wrote nothing
    expect(raw.prepare(`SELECT surname FROM members WHERE id = 2`).get()).toEqual({ surname: 'Changed' });

    const outcome = await restoreBackup(post, FOLDER, manifest.parts.length);
    expect(outcome.clean).toBe(true);
    expect(outcome.errors).toEqual([]);
    expect(dumpDatabase(raw, ['audit_log'])).toEqual(before);
    expect(raw.pragma('foreign_key_check')).toEqual([]);
    expect(raw.prepare(`SELECT rowid FROM members_fts WHERE members_fts MATCH 'Changed'`).all()).toEqual([]);
    expect(raw.prepare(`SELECT rowid FROM members_fts WHERE members_fts MATCH 'Brien'`).all()).toEqual([{ rowid: 2 }]);
  });

  it('is safe to run twice: the second run changes nothing', async () => {
    const manifest = await takeBackup(source.db, store);
    source.raw.prepare(`DELETE FROM readings WHERE id > 600`).run();
    const post = directPost(source.db, store);
    await restoreBackup(post, FOLDER, manifest.parts.length);
    const again = await restoreBackup(post, FOLDER, manifest.parts.length);
    // The only thing to undo is the first run's own entry in the audit log, written after the backup
    expect(again).toMatchObject({ clean: true, rounds: 1, deleted: 1, inserted: 0, updated: 0 });
  });

  it('works through a part in several calls when there is a lot to write', async () => {
    const manifest = await takeBackup(source.db, store);
    const target = newDatabase(false);
    const part = manifest.parts.findIndex(p => p.tables.includes('readings')) + 1;
    target.raw.pragma('foreign_keys = OFF');

    const first = await processPart(target.db, store, FOLDER, part, 'upsert');
    const written = Object.values(first.tables).reduce((sum, t) => sum + t.inserted, 0);
    expect(written).toBe(MAX_WRITES_PER_CALL);
    expect(first.more).toEqual({ skip: 0 });
  });

  it('carries on past a row the database refuses, and reports it', async () => {
    const manifest = await takeBackup(source.db, store);
    const target = newDatabase(false);
    // One row the database will not take back; the one before it is already there
    target.raw.prepare(`INSERT INTO app_settings (rowid, key, value) VALUES (1, 'season', '2026')`).run();
    target.raw.exec(`CREATE TRIGGER no_club BEFORE INSERT ON app_settings WHEN new.key = 'club' BEGIN SELECT RAISE(ABORT, 'club is locked'); END;`);
    const part = manifest.parts.findIndex(p => p.tables.includes('app_settings')) + 1;

    const result = await processPart(target.db, store, FOLDER, part, 'upsert');
    expect(result.tables.app_settings).toMatchObject({ inserted: 0, failed: 1, same: 1 });
    expect(result.errors).toEqual([{ table: 'app_settings', rowid: 2, message: expect.stringContaining('club is locked') }]);
    // The other tables in the same part still went in
    expect(result.tables.members.inserted).toBe(3);
    expect(target.raw.prepare(`SELECT payer_id FROM members WHERE id = 1`).get()).toEqual({ payer_id: 3 });
  });

  it('leaves alone tables the backup does not know, and columns added since', async () => {
    const manifest = await takeBackup(source.db, store);
    source.raw.exec(`CREATE TABLE later (id INTEGER PRIMARY KEY, note TEXT); INSERT INTO later (note) VALUES ('kept');
                     ALTER TABLE invoices ADD COLUMN paid_at TEXT; UPDATE invoices SET paid_at = '2026-12-06'; DROP TABLE reports;`);
    const description = await describeBackup(source.db, store, FOLDER);
    expect(description.onlyInDatabase).toEqual(['later']);
    expect(description.tables.find(t => t.name === 'reports')).toMatchObject({ inDatabase: false });
    expect(description.tables.find(t => t.name === 'backup_runs')).toMatchObject({ inDatabase: false });

    source.raw.prepare(`UPDATE invoices SET total = 1 WHERE id = 1`).run();
    const outcome = await restoreBackup(directPost(source.db, store), FOLDER, manifest.parts.length);
    expect(outcome.clean).toBe(true);
    expect(outcome.remaining.skipped.sort()).toEqual(['backup_runs', 'reports']);
    expect(source.raw.prepare(`SELECT total, paid_at FROM invoices WHERE id = 1`).get()).toEqual({ total: 450, paid_at: '2026-12-06' });
    expect(source.raw.prepare(`SELECT note FROM later`).all()).toEqual([{ note: 'kept' }]);
  });

  it('never touches the record of backups', async () => {
    source.raw.prepare(`INSERT INTO backup_runs (started_at, source, status) VALUES ('2026-12-01', 'scheduled', 'success')`).run();
    const manifest = await takeBackup(source.db, store);
    source.raw.prepare(`INSERT INTO backup_runs (started_at, source, status) VALUES ('2026-12-05', 'pre-restore', 'success')`).run();
    await restoreBackup(directPost(source.db, store), FOLDER, manifest.parts.length);
    expect(source.raw.prepare(`SELECT COUNT(*) AS n FROM backup_runs`).get()).toEqual({ n: 2 });
  });

  it('refuses a damaged, unfinished or old-format backup', async () => {
    const manifest = await takeBackup(source.db, store);
    const files = store.folders.get(FOLDER)!;
    files.set(manifest.parts[0].file, files.get(manifest.parts[0].file)!.replace('Archer', 'Arched'));
    await expect(processPart(source.db, store, FOLDER, 1, 'compare')).rejects.toThrow('damaged');

    files.delete(MANIFEST_FILE);
    await expect(describeBackup(source.db, store, FOLDER)).rejects.toThrow('did not finish');
    await expect(describeBackup(source.db, store, 'avgc-backup-2026-01-30T10-00-00.json')).rejects.toThrow('old single-file format');
  });
});

describe('schema reading', () => {
  it('finds referenced tables however they are quoted', () => {
    expect(referencedTables(`CREATE TABLE x (a INTEGER REFERENCES members(id), b REFERENCES "invoice items" (id), FOREIGN KEY (c) REFERENCES [odd](id))`))
      .toEqual(['members', 'invoice items', 'odd']);
  });

  it('orders tables parents first and survives a cycle', () => {
    expect(restoreOrder([
      { name: 'c', sql: 'CREATE TABLE c (b_id REFERENCES b(id))' },
      { name: 'b', sql: 'CREATE TABLE b (a_id REFERENCES a(id))' },
      { name: 'a', sql: 'CREATE TABLE a (self REFERENCES a(id))' },
    ])).toEqual(['a', 'b', 'c']);
    const cyclic = restoreOrder([
      { name: 'x', sql: 'CREATE TABLE x (y_id REFERENCES y(id))' },
      { name: 'y', sql: 'CREATE TABLE y (x_id REFERENCES x(id))' },
      { name: 'z', sql: 'CREATE TABLE z (x_id REFERENCES x(id))' },
    ]);
    expect(cyclic.sort()).toEqual(['x', 'y', 'z']);
  });

  it('separates data tables from search indexes and their shadow tables', async () => {
    const schema = await readSchema(source.db);
    expect(schema.searchIndexes).toEqual(['members_fts']);
    expect(schema.tables).not.toContain('members_fts');
    expect(schema.tables.some(t => t.startsWith('members_fts_'))).toBe(false);
    expect(schema.tables).toContain('backup_runs');
  });
});

describe('retention', () => {
  const name = (iso: string) => backupName(new Date(iso));
  const now = new Date('2026-12-05T03:00:00Z');

  it('names backups by UTC time and reads the time back', () => {
    expect(name('2026-12-05T02:15:07Z')).toBe('avgc-backup-2026-12-05T02-15-07');
    expect(backupTime('avgc-backup-2026-12-05T02-15-07')!.toISOString()).toBe('2026-12-05T02:15:07.000Z');
    expect(backupTime('avgc-backup-2026-01-30T10-00-00.json')!.toISOString()).toBe('2026-01-30T10:00:00.000Z');
    expect(isBackupName('avgc-backup-2026-12-05T02-15-07/../x')).toBe(false);
    expect(isBackupName('Minutes')).toBe(false);
  });

  it('keeps 30 daily and 12 monthly backups and prunes the rest', () => {
    const nightly: string[] = [];
    for (let day = 0; day < 500; day++) nightly.push(name(new Date(now.getTime() - day * 86_400_000 - 2_700_000).toISOString()));
    const prune = new Set(backupsToPrune(nightly, now));
    const kept = nightly.filter(n => !prune.has(n));
    // 30 most recent nights, plus the newest backup of each earlier month back to 12 months in all
    expect(kept.slice(0, 30)).toEqual(nightly.slice(0, 30));
    const months = new Set(kept.map(n => n.slice(12, 19)));
    expect(months.size).toBe(12);
    expect(kept.length).toBe(30 + 12 - 2);   // December and November are already covered by the nightly ones
    // Each monthly keeper is that month's last backup
    for (const keeper of kept.slice(30)) {
      const month = keeper.slice(12, 19);
      expect(keeper).toBe(nightly.find(n => n.slice(12, 19) === month));
    }
  });

  it('keeps everything from the last two days, and never names a stranger\'s file', () => {
    const names = [
      name('2026-12-05T02:15:00Z'), name('2026-12-04T16:00:00Z'), name('2026-12-04T02:15:00Z'),
      name('2026-12-02T02:15:00Z'), name('2026-12-02T01:00:00Z'), 'Minutes', 'budget.xlsx',
    ];
    expect(backupsToPrune(names, now)).toEqual([name('2026-12-02T01:00:00Z')]);
  });
});

describe('a backup run', () => {
  it('records the run, and removes backups that fall outside the policy', async () => {
    const now = new Date('2026-12-05T02:15:00Z');
    for (let day = 1; day <= 40; day++) {
      await store.createFolder(backupName(new Date(now.getTime() - day * 86_400_000)));
    }
    store.files.set('avgc-backup-2026-01-30T10-00-00.json', '{}');
    store.folders.set('Minutes', new Map());

    const outcome = await runBackup(source.db, store, { source: 'scheduled', now });
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.name).toBe('avgc-backup-2026-12-05T02-15-00');
    // 41 nights on hand: the 30 newest stay, and of the 11 older ones only October's last
    expect(outcome.pruned).toHaveLength(10);
    expect(store.folders.has('avgc-backup-2026-10-31T02-15-00')).toBe(true);
    expect(store.folders.has('Minutes')).toBe(true);
    expect(store.files.has('avgc-backup-2026-01-30T10-00-00.json')).toBe(true);

    const run = source.raw.prepare(`SELECT * FROM backup_runs`).get() as any;
    expect(run).toMatchObject({
      source: 'scheduled', status: 'success', folder: outcome.name, row_count: outcome.manifest.totals.rows,
      part_count: outcome.manifest.parts.length, pruned_count: 10, error: null,
    });
    const status = await backupStatus(source.db, new Date('2026-12-05T09:00:00Z'));
    expect(status).toMatchObject({ recorded: true, overdue: false });
    expect(status.lastSuccess?.folder).toBe(outcome.name);
    // The run's finish time is the real clock's, so "two days later" is counted from now
    expect((await backupStatus(source.db, new Date(Date.now() + 48 * 3_600_000))).overdue).toBe(true);
  });

  it('records a failure and clears away the half-written backup', async () => {
    store.failPutAfter = 0;
    const outcome = await runBackup(source.db, store, { source: 'manual', actor: 'steve@example.org' });
    expect(outcome).toMatchObject({ ok: false, status: 500, error: 'SharePoint unavailable' });
    expect(store.folders.size).toBe(0);
    expect(source.raw.prepare(`SELECT status, error, actor FROM backup_runs`).get())
      .toEqual({ status: 'failed', error: 'SharePoint unavailable', actor: 'steve@example.org' });
    expect((await backupStatus(source.db)).overdue).toBe(true);
  });

  it('will not start while another is running, unless that one has clearly died', async () => {
    const now = new Date('2026-12-05T02:15:00Z');
    const insert = source.raw.prepare(`INSERT INTO backup_runs (started_at, source, status) VALUES (?, 'manual', 'running')`);
    insert.run('2026-12-05T02:10:00.000Z');
    expect(await runBackup(source.db, store, { source: 'scheduled', now })).toMatchObject({ ok: false, status: 409 });

    source.raw.prepare(`UPDATE backup_runs SET started_at = '2026-12-05T01:00:00.000Z'`).run();
    expect((await runBackup(source.db, store, { source: 'scheduled', now })).ok).toBe(true);
    expect(source.raw.prepare(`SELECT status, error FROM backup_runs WHERE id = 1`).get()).toEqual({ status: 'failed', error: 'Did not finish' });
  });

  it('still backs up before the run table exists', async () => {
    source.raw.exec(`DROP TABLE backup_runs`);
    const outcome = await runBackup(source.db, store, { source: 'manual' });
    expect(outcome.ok).toBe(true);
    expect(await backupStatus(source.db)).toMatchObject({ recorded: false, overdue: true });
  });
});

describe('endpoints', () => {
  const call = (handler: any, options: { user?: string; headers?: Record<string, string>; body?: unknown; secret?: string }) =>
    handler({
      request: new Request('https://example.org/api/x', {
        method: 'POST', headers: options.headers, body: JSON.stringify(options.body ?? {}),
      }),
      locals: {
        runtime: { env: { DB: source.db, BACKUP_SECRET: options.secret } },
        user: options.user ? { email: options.user } : undefined,
        backupStore: store,
      },
    } as any) as Promise<Response>;

  it('backup: runs for the scheduled job with the secret, and for a backup admin', async () => {
    const scheduled = await call(backupPost, { secret: 's3cret', headers: { Authorization: 'Bearer s3cret' } });
    expect(scheduled.status).toBe(200);
    // 1,210 seeded rows plus the record of this run itself
    expect(await scheduled.json()).toMatchObject({ success: true, rows: 1211, pruned: [] });
    expect(source.raw.prepare(`SELECT source, actor FROM backup_runs`).get()).toEqual({ source: 'scheduled', actor: null });

    store = new MemoryBackupStore();
    source.raw.exec(`DELETE FROM backup_runs`);
    const manual = await call(backupPost, { user: 'Steve.Lockley@alnmouthvillage.golf', body: { source: 'pre-restore' } });
    expect(manual.status).toBe(200);
    expect(source.raw.prepare(`SELECT source, actor FROM backup_runs`).get())
      .toEqual({ source: 'pre-restore', actor: 'Steve.Lockley@alnmouthvillage.golf' });
  });

  it('backup: refuses everyone else', async () => {
    for (const options of [
      {},
      { secret: 's3cret' },
      { secret: 's3cret', headers: { Authorization: 'Bearer wrong' } },
      { secret: 's3cret', headers: { Authorization: 'Bearer s3cre' } },
      { headers: { Authorization: 'Bearer ' } },                       // no secret configured must not match an empty one
      { user: 'manager@alnmouthvillage.golf' },
    ]) {
      expect((await call(backupPost, options)).status).toBe(401);
    }
    expect(store.folders.size).toBe(0);
  });

  it('restore: lists, describes and restores for a backup admin only', async () => {
    const manifest = await takeBackup(source.db, store);
    store.files.set('avgc-backup-2026-01-30T10-00-00.json', '{}');
    store.folders.set('Minutes', new Map());
    const admin = 'admin@alnmouthvillage.golf';

    expect((await call(restoreGet, { user: 'manager@alnmouthvillage.golf' })).status).toBe(401);
    expect((await call(restorePost, { body: { action: 'part', name: FOLDER, part: 1, mode: 'delete' } })).status).toBe(401);

    const list = await (await call(restoreGet, { user: admin })).json();
    expect(list.backups.map((b: any) => [b.name, b.restorable])).toEqual([
      [FOLDER, true], ['avgc-backup-2026-01-30T10-00-00.json', false],
    ]);

    expect((await call(restorePost, { user: admin, body: { action: 'describe', name: '../Minutes' } })).status).toBe(400);
    expect((await call(restorePost, { user: admin, body: { action: 'part', name: FOLDER, part: 1, mode: 'drop' } })).status).toBe(400);
    const described = await (await call(restorePost, { user: admin, body: { action: 'describe', name: FOLDER } })).json();
    expect(described).toMatchObject({ name: FOLDER, parts: manifest.parts.length, totals: { rows: 1210 } });

    // The page's own sequence, through the endpoint
    source.raw.prepare(`DELETE FROM members WHERE id = 3`).run();
    const post: RestorePost = async body => {
      const response = await call(restorePost, { user: admin, body });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error);
      return data;
    };
    const outcome = await restoreBackup(post, FOLDER, manifest.parts.length);
    expect(outcome).toMatchObject({ clean: true, inserted: 3, updated: 1 });   // member 3, their invoice and item; member 1's payer
    expect(source.raw.prepare(`SELECT details FROM audit_log WHERE action = 'restore'`).get()).toBeTruthy();
  });
});
