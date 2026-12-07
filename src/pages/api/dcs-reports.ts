/**
 * Fetch the payroll bureau's new reports from its portal into SharePoint.
 * POST /api/dcs-reports
 *
 * Called once a day by the scheduled job (cron/dcs-reports) with
 * `Authorization: Bearer <DCS_SYNC_SECRET>`. People press "Check DCS now" on
 * Staff > DCS reports instead, which runs the same thing. This route is open in
 * the middleware so the scheduled job can reach it, so it checks the caller
 * itself. The work is in src/lib/staff/dcs-reports.ts.
 */

import type { APIContext } from 'astro';
import { sendEmail } from '../../lib/email';
import { clubReportStore, loadSyncStatus, openClubPortal, syncDcsReports } from '../../lib/staff/dcs-reports';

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

const escapeHtml = (text: string) => text.replace(/[&<>]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c] as string));

export async function POST({ locals, request }: APIContext) {
  const env = (locals as any).runtime?.env;
  const bearer = (request.headers.get('Authorization') || '').replace(/^Bearer\s+/i, '');
  if (!env?.DCS_SYNC_SECRET || !bearer || !sameSecret(bearer, env.DCS_SYNC_SECRET)) return json({ error: 'Unauthorized' }, 401);
  if (!env?.DB) return json({ error: 'Database not available' }, 500);

  const before = await loadSyncStatus(env.DB);
  const status = await syncDcsReports(env.DB, () => openClubPortal(env.DB, env), (locals as any).reportStore ?? clubReportStore(env), { by: 'scheduled' });

  // Nobody is watching the daily run: say when it starts failing (once, not every day)
  if (status.error && !before?.error) {
    try {
      await sendEmail({
        to: 'manager@alnmouthvillage.golf',
        bcc: ['steve.lockley@alnmouthvillage.golf'],
        subject: 'AVGC: the payroll reports could not be fetched from DCS',
        html: `<p>The CRM's daily check of the DCS portal for new payroll reports did not work.</p>
<p><b>Reason:</b> ${escapeHtml(status.error)}</p>
<p>If the DCS password has been changed, the new one needs putting on the server. CRM &gt; Staff &gt; DCS reports has a button to try again.
You will not get this email again until it has worked once.</p>`,
      }, env);
    } catch (e) {
      console.error('Could not send the DCS failure email:', e);
    }
  }
  return json(status, status.error ? 502 : 200);
}
