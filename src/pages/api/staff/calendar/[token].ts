/**
 * A member of staff's rota as a calendar file.
 * GET /api/staff/calendar/{calendar token}            all shifts from today
 * GET /api/staff/calendar/{calendar token}?week=YYYY-MM-DD   the week starting that Monday
 *
 * The token in the address is the person's own secret, because a phone's
 * calendar opens the file without the app's sign-in cookie.
 */

import type { APIRoute } from 'astro';
import { shiftsCalendar } from '../../../../lib/staff/ics';
import { addDays, isDate, ukParts, ukToUtc, weekStart } from '../../../../lib/staff/time';
import type { Shift } from '../../../../lib/staff/clock';

export const GET: APIRoute = async ({ params, url, locals }) => {
  const env = (locals as any).runtime?.env;
  const token = String(params.token || '').replace(/\.ics$/, '');
  if (!env?.DB || !/^[0-9a-f]{32,64}$/.test(token)) return new Response('Not found', { status: 404 });

  // The token is the person's own secret: looked up in the club's staff list, then in the practice copy (Staff > Practice)
  const find = (db: any) => db.prepare(`SELECT id, role FROM staff WHERE calendar_token = ? AND active = 1`).bind(token).first() as Promise<{ id: number; role: string | null } | null>;
  let db = env.DB;
  let staff = await find(db);
  if (!staff && env.PRACTICE_DB) { db = env.PRACTICE_DB; staff = await find(db); }
  if (!staff) return new Response('Not found', { status: 404 });

  const week = url.searchParams.get('week');
  let from: string;
  let to: string | null = null;
  if (isDate(week)) {
    const monday = weekStart(week);
    from = ukToUtc(monday, '00:00').toISOString();
    to = ukToUtc(addDays(monday, 7), '00:00').toISOString();
  } else {
    from = ukToUtc(ukParts(new Date()).date, '00:00').toISOString();
  }

  const rows = await db.prepare(
    `SELECT id, starts_at, ends_at, kind, note FROM staff_shifts
     WHERE staff_id = ? AND kind = 'shift' AND starts_at >= ? ${to ? 'AND starts_at < ?' : ''} ORDER BY starts_at LIMIT 400`
  ).bind(...(to ? [staff.id, from, to] : [staff.id, from])).all();

  return new Response(shiftsCalendar((rows.results || []) as Shift[], { role: staff.role }), {
    headers: {
      'Content-Type': 'text/calendar; charset=utf-8',
      'Content-Disposition': `inline; filename="avgc-shifts${isDate(week) ? '-' + weekStart(week) : ''}.ics"`,
      'Cache-Control': 'private, no-store',
    },
  });
};
