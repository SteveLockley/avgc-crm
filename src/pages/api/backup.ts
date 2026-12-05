/**
 * Database backup to SharePoint.
 * POST /api/backup
 *
 * Two callers:
 *   - the nightly scheduled job (cron/nightly-backup), which sends
 *     `Authorization: Bearer <BACKUP_SECRET>`
 *   - a backup admin signed in to the CRM, from the Database page
 *
 * This route is open in the middleware so the scheduled job can reach it, so
 * it checks the caller itself. The work is in src/lib/backup.
 */

import type { APIContext } from 'astro';
import { runBackup, canManageBackups, BACKUP_ADMINS, type BackupSource } from '../../lib/backup/runs';
import { SharePointBackupStore, type BackupStore } from '../../lib/backup/store';
import { sendEmail } from '../../lib/email';

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } });

/** Compare without giving away how much of the secret matched. */
function sameSecret(given: string, expected: string): boolean {
  const a = new TextEncoder().encode(given);
  const b = new TextEncoder().encode(expected);
  let difference = a.length ^ b.length;
  for (let i = 0; i < a.length; i++) difference |= a[i] ^ b[i % (b.length || 1)];
  return difference === 0;
}

function scheduledCaller(request: Request, env: any): boolean {
  if (!env?.BACKUP_SECRET) return false;
  const bearer = (request.headers.get('Authorization') || '').replace(/^Bearer\s+/i, '');
  const given = bearer || request.headers.get('X-Backup-Secret') || '';
  return given.length > 0 && sameSecret(given, env.BACKUP_SECRET);
}

export async function POST({ locals, request }: APIContext) {
  const env = (locals as any).runtime?.env;
  const adminEmail = (locals as any).user?.email as string | undefined;

  let source: BackupSource;
  if (scheduledCaller(request, env)) source = 'scheduled';
  else if (canManageBackups(adminEmail)) source = 'manual';
  else return json({ error: 'Unauthorized' }, 401);

  if (!env?.DB) return json({ error: 'Database not available' }, 500);

  if (source === 'manual') {
    const body = (await request.json().catch(() => ({}))) as { source?: string };
    if (body?.source === 'pre-restore') source = 'pre-restore';
  }

  // Tests supply their own store; in production it is always SharePoint
  const store: BackupStore = (locals as any).backupStore || new SharePointBackupStore(env);
  const outcome = await runBackup(env.DB, store, { source, actor: source === 'scheduled' ? null : adminEmail });

  if (!outcome.ok) {
    console.error('Backup failed:', outcome.error);
    // Nobody is watching a scheduled run, so say so
    if (source === 'scheduled' && outcome.status !== 409) {
      try {
        await sendEmail({
          to: BACKUP_ADMINS[1],
          subject: 'AVGC database backup failed',
          html: `<p>The nightly backup of the club database to SharePoint did not complete.</p>
<p><b>Reason:</b> ${outcome.error.replace(/[&<>]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c] as string))}</p>
<p>The CRM Database page shows the recent runs and has a Backup button to try again.</p>`,
        }, env);
      } catch (e) {
        console.error('Could not send the backup failure email:', e);
      }
    }
    return json({ error: outcome.error }, outcome.status);
  }

  return json({
    success: true,
    name: outcome.name,
    tables: outcome.manifest.totals.tables,
    rows: outcome.manifest.totals.rows,
    size: outcome.manifest.totals.bytes,
    parts: outcome.manifest.parts.length,
    pruned: outcome.pruned,
    pruneError: outcome.pruneError,
    timestamp: outcome.manifest.createdAt,
  });
}
