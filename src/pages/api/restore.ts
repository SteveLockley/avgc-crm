/**
 * Database restore from SharePoint. Backup admins only.
 *
 * GET  /api/restore                       list the backups
 * POST /api/restore { action, name, … }
 *   describe  what the backup holds and how its tables line up with the database
 *   part      work through one part: mode 'compare' | 'delete' | 'upsert'
 *   finish    rebuild the search indexes and record the restore
 *
 * A restore is many small requests, sequenced by the Database page
 * (src/lib/backup/restore-client.ts). The work is in src/lib/backup/restore.ts.
 */

import type { APIContext } from 'astro';
import { backupTime, isBackupName } from '../../lib/backup/format';
import { describeBackup, finishRestore, processPart, type RestoreMode } from '../../lib/backup/restore';
import { canManageBackups } from '../../lib/backup/runs';
import { SharePointBackupStore, type BackupStore } from '../../lib/backup/store';

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } });

const MODES: RestoreMode[] = ['compare', 'delete', 'upsert'];

function context({ locals }: APIContext) {
  const env = (locals as any).runtime?.env;
  const email = (locals as any).user?.email as string | undefined;
  const store: BackupStore = (locals as any).backupStore || new SharePointBackupStore(env || {});
  return { env, email, store };
}

export async function GET(ctx: APIContext) {
  const { email, store } = context(ctx);
  if (!canManageBackups(email)) return json({ error: 'Unauthorized' }, 401);

  try {
    const items = await store.list();
    const backups = items
      .filter(item => isBackupName(item.name))
      .map(item => ({
        name: item.name,
        size: item.size,
        takenAt: backupTime(item.name)!.toISOString(),
        // Single .json files are from before backups were split into parts
        restorable: item.isFolder,
      }))
      .sort((a, b) => b.takenAt.localeCompare(a.takenAt));
    return json({ backups });
  } catch (error) {
    return json({ error: error instanceof Error ? error.message : 'Failed to list backups' }, 500);
  }
}

export async function POST(ctx: APIContext) {
  const { env, email, store } = context(ctx);
  if (!canManageBackups(email)) return json({ error: 'Unauthorized' }, 401);
  if (!env?.DB) return json({ error: 'Database not available' }, 500);

  let body: { action?: string; name?: string; part?: number; mode?: string; cursor?: { skip?: number } | null; summary?: unknown };
  try {
    body = await ctx.request.json();
  } catch {
    return json({ error: 'Invalid request' }, 400);
  }

  const name = String(body.name || '');
  if (!isBackupName(name)) return json({ error: 'Unknown backup' }, 400);

  try {
    if (body.action === 'describe') {
      return json(await describeBackup(env.DB, store, name));
    }

    if (body.action === 'part') {
      const part = Number(body.part);
      const mode = body.mode as RestoreMode;
      if (!Number.isInteger(part) || part < 1) return json({ error: 'Unknown part' }, 400);
      if (!MODES.includes(mode)) return json({ error: 'Unknown mode' }, 400);
      const skip = Math.max(0, Math.trunc(Number(body.cursor?.skip) || 0));
      return json(await processPart(env.DB, store, name, part, mode, { skip }));
    }

    if (body.action === 'finish') {
      return json({ success: true, ...(await finishRestore(env.DB, store, name, email!, body.summary ?? null)) });
    }

    return json({ error: 'Unknown action' }, 400);
  } catch (error) {
    console.error('Restore step failed:', error);
    return json({ error: error instanceof Error ? error.message : 'Restore failed' }, 500);
  }
}
