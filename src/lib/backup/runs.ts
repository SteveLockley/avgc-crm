// Take a backup and keep a record of it.
//
// Every run, scheduled or manual, is written to backup_runs so the Database
// page can show when the last good backup was taken and whether a night was
// missed. The record is a convenience: if the table is not there yet (migration
// 070 not applied) the backup itself still runs.

import { backupName, type Manifest } from './format';
import { exportDatabase } from './export';
import { backupsToPrune, RETENTION } from './retention';
import type { BackupStore } from './store';

export type BackupSource = 'scheduled' | 'manual' | 'pre-restore';

/** Admins who may take a backup or restore one from the CRM. */
export const BACKUP_ADMINS = ['admin@alnmouthvillage.golf', 'steve.lockley@alnmouthvillage.golf'];

export const canManageBackups = (email?: string | null) =>
  BACKUP_ADMINS.includes((email || '').trim().toLowerCase());

/** A run still marked as running after this long is taken to have died. */
const STALE_RUN_MINUTES = 15;
/** Old backups removed after any one run; the rest go on later nights. */
const MAX_PRUNED_PER_RUN = 20;
/** The nightly run is expected to succeed at least this often. */
export const BACKUP_OVERDUE_HOURS = 36;

export interface BackupRun {
  id: number;
  started_at: string;
  finished_at: string | null;
  source: string;
  actor: string | null;
  status: 'running' | 'success' | 'failed';
  folder: string | null;
  table_count: number | null;
  row_count: number | null;
  byte_count: number | null;
  part_count: number | null;
  pruned_count: number | null;
  error: string | null;
}

export type BackupOutcome =
  | { ok: true; name: string; manifest: Manifest; pruned: string[]; pruneError?: string }
  | { ok: false; status: number; error: string };

const errorText = (e: unknown) => (e instanceof Error ? e.message : String(e));

async function quietly<T>(work: () => Promise<T>): Promise<T | null> {
  try { return await work(); } catch { return null; }
}

export async function runBackup(
  db: any,
  store: BackupStore,
  options: { source: BackupSource; actor?: string | null; now?: Date }
): Promise<BackupOutcome> {
  const now = options.now || new Date();
  const name = backupName(now);

  // One at a time: two runs in the same second would share a folder
  const running = await quietly(() => db.prepare(
    `SELECT id, started_at FROM backup_runs WHERE status = 'running' ORDER BY id DESC LIMIT 1`
  ).first()) as { id: number; started_at: string } | null;
  if (running) {
    const ageMinutes = (now.getTime() - new Date(running.started_at).getTime()) / 60_000;
    if (ageMinutes < STALE_RUN_MINUTES) {
      return { ok: false, status: 409, error: 'A backup is already running. Try again in a few minutes.' };
    }
    await quietly(() => db.prepare(
      `UPDATE backup_runs SET status = 'failed', finished_at = ?, error = 'Did not finish' WHERE id = ?`
    ).bind(now.toISOString(), running.id).run());
  }

  const started = await quietly(() => db.prepare(
    `INSERT INTO backup_runs (started_at, source, actor, status, folder) VALUES (?, ?, ?, 'running', ?)`
  ).bind(now.toISOString(), options.source, options.actor || null, name).run()) as any;
  const runId: number | null = started?.meta?.last_row_id ?? null;

  let folderMade = false;
  try {
    await store.createFolder(name);
    folderMade = true;
    const manifest = await exportDatabase(db, store, { folder: name, source: options.source, now });

    // The backup is safe; thinning out old ones must not turn it into a failure
    let pruned: string[] = [];
    let pruneError: string | undefined;
    try {
      const items = await store.list();
      const toPrune = backupsToPrune(items.map(i => i.name), now, RETENTION).slice(0, MAX_PRUNED_PER_RUN);
      for (const old of toPrune) {
        await store.remove(old);
        pruned.push(old);
      }
    } catch (e) {
      pruneError = errorText(e);
    }

    if (runId !== null) {
      await quietly(() => db.prepare(
        `UPDATE backup_runs SET status = 'success', finished_at = ?, table_count = ?, row_count = ?, byte_count = ?, part_count = ?, pruned_count = ?, error = ?
         WHERE id = ?`
      ).bind(
        new Date().toISOString(), manifest.totals.tables, manifest.totals.rows, manifest.totals.bytes,
        manifest.parts.length, pruned.length, pruneError ? `Old backups not removed: ${pruneError}` : null, runId
      ).run());
    }
    return { ok: true, name, manifest, pruned, pruneError };
  } catch (e) {
    const error = errorText(e);
    // Do not leave half a backup looking like the newest one
    if (folderMade) await quietly(() => store.remove(name));
    if (runId !== null) {
      await quietly(() => db.prepare(
        `UPDATE backup_runs SET status = 'failed', finished_at = ?, error = ? WHERE id = ?`
      ).bind(new Date().toISOString(), error.slice(0, 1000), runId).run());
    }
    return { ok: false, status: 500, error };
  }
}

export interface BackupStatus {
  /** False until migration 070 has been applied. */
  recorded: boolean;
  lastSuccess: BackupRun | null;
  lastRun: BackupRun | null;
  recent: BackupRun[];
  /** No good backup within BACKUP_OVERDUE_HOURS. */
  overdue: boolean;
}

export async function backupStatus(db: any, now: Date = new Date()): Promise<BackupStatus> {
  let recent: BackupRun[];
  try {
    const result = await db.prepare(`SELECT * FROM backup_runs ORDER BY id DESC LIMIT 15`).all();
    recent = (result.results || []) as BackupRun[];
  } catch {
    return { recorded: false, lastSuccess: null, lastRun: null, recent: [], overdue: true };
  }
  let lastSuccess = recent.find(r => r.status === 'success') || null;
  if (!lastSuccess && recent.length) {
    lastSuccess = (await db.prepare(
      `SELECT * FROM backup_runs WHERE status = 'success' ORDER BY id DESC LIMIT 1`
    ).first()) as BackupRun | null;
  }
  const ageHours = lastSuccess
    ? (now.getTime() - new Date(lastSuccess.finished_at || lastSuccess.started_at).getTime()) / 3_600_000
    : Infinity;
  return { recorded: true, lastSuccess, lastRun: recent[0] || null, recent, overdue: ageHours > BACKUP_OVERDUE_HOURS };
}
