/**
 * The staff app's API. POST /api/staff { action, … }
 *
 *   request-code { email, position }  start signing in: `email` is an email address (a code is emailed)
 *                                     or a mobile number (the code comes from the manager, by WhatsApp)
 *   verify-code  { email, code, position }  sign this phone in (or queue it for a manager's approval)
 *
 * Signing in only works in the region of the club (signInPlace): the phone's
 * position is checked and not kept.
 *   state                             who is signed in, whether they are clocked in, their shifts
 *   clock-in     { position }
 *   clock-out    { position, at?, method? }
 *   staying-later                     "I'm still working" at the end-of-shift reminder
 *   sign-out
 *
 * Open in the middleware: staff are not CRM admins. Everything past sign-in is
 * tied to the phone's own cookie (src/lib/staff/auth.ts).
 */

import type { APIContext } from 'astro';
import {
  STAFF_DEVICE_COOKIE, staffDeviceCookieOptions, checkDevice, randomToken, requestCode, signOutDevice, verifyCode,
} from '../../lib/staff/auth';
import { ClockError, clockIn, clockOut, parsePosition, signInPlace, staffState, stayingLater } from '../../lib/staff/clock';
import { PRACTICE_COOKIE, PRACTICE_DEVICE_COOKIE } from '../../lib/staff/practice';

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } });

export async function POST({ request, locals, cookies }: APIContext) {
  const env = (locals as any).runtime?.env;
  // A phone opened as /staff?practice works on the practice copy (Staff > Practice), with its own sign-in
  const practice = !!env?.PRACTICE_DB && cookies.get(PRACTICE_COOKIE)?.value === '1';
  const db = practice ? env.PRACTICE_DB : env?.DB;
  const DEVICE_COOKIE = practice ? PRACTICE_DEVICE_COOKIE : STAFF_DEVICE_COOKIE;
  if (!db) return json({ error: 'The staff app is not available just now. Please try again later.' }, 500);

  let body: any;
  try {
    body = await request.json();
  } catch {
    return json({ error: 'Invalid request' }, 400);
  }

  let deviceToken = cookies.get(DEVICE_COOKIE)?.value;

  try {
    // Staff can only sign a phone in at the club
    if (body?.action === 'request-code' || body?.action === 'verify-code') {
      const place = await signInPlace(db, parsePosition(body.position));
      if (!place.ok) return json({ success: false, error: place.error, where: 'away' }, 403);
    }

    switch (body?.action) {
      case 'request-code': {
        // The phone gets its identity before the code is sent, so the code can be tied to it
        if (!deviceToken || !/^[0-9a-f]{64}$/.test(deviceToken)) {
          deviceToken = randomToken();
          cookies.set(DEVICE_COOKIE, deviceToken, staffDeviceCookieOptions());
        }
        const result = await requestCode(db, env, String(body.email || ''), deviceToken);
        return json(result, result.success ? 200 : 400);
      }

      case 'verify-code': {
        if (!deviceToken) return json({ success: false, error: 'Ask for a code on this phone first.' }, 400);
        const result = await verifyCode(db, String(body.email || ''), String(body.code || ''), deviceToken, request.headers.get('User-Agent'));
        if (result.success) cookies.set(DEVICE_COOKIE, deviceToken, staffDeviceCookieOptions());   // keep it for another year
        return json(result, result.success ? 200 : 400);
      }

      case 'sign-out': {
        await signOutDevice(db, deviceToken);
        cookies.delete(DEVICE_COOKIE, { path: '/' });
        return json({ success: true });
      }
    }

    // Everything else needs a signed-in phone
    const who = await checkDevice(db, deviceToken);
    if (who.status === 'signed-out') return json({ status: 'signed-out' }, body?.action === 'state' ? 200 : 401);
    if (who.status === 'pending') return json({ status: 'pending', firstName: who.firstName }, body?.action === 'state' ? 200 : 403);

    switch (body?.action) {
      case 'state':
        break;
      case 'clock-in':
        await clockIn(db, who.staff.id, parsePosition(body.position));
        break;
      case 'clock-out':
        await clockOut(db, who.staff.id, { at: body.at, method: body.method, position: parsePosition(body.position) });
        break;
      case 'staying-later':
        await stayingLater(db, who.staff.id);
        break;
      default:
        return json({ error: 'Unknown action' }, 400);
    }
    return json({ status: 'signed-in', state: await staffState(db, who.staff) });
  } catch (error) {
    if (error instanceof ClockError) return json({ error: error.message }, 409);
    console.error('Staff API error:', error);
    return json({ error: 'Something went wrong. Please try again.' }, 500);
  }
}
