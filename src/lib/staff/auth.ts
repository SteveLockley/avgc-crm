// Sign-in for the staff app.
//
// A member of staff enters their email address and is emailed a six-digit code
// to type in. A code, not a link, because the app is used from the phone's home
// screen, and a link opened from the Mail app lands in the browser instead of
// the installed app.
//
// Stopping one person clocking in for another:
//   - the code only works on the phone that asked for it;
//   - each person has one phone. The first phone they sign in on is accepted;
//     any other phone waits until a manager approves it in the CRM, and
//     approving it retires the old one.
// So passing on a code, or giving a colleague access to an email account, gets
// that colleague a phone that cannot clock anyone in.

import { sendEmail } from '../email';

export const STAFF_DEVICE_COOKIE = 'avgc_staff_device';
export function staffDeviceCookieOptions() {
  return {
    httpOnly: true,
    secure: import.meta.env?.PROD ?? true,
    sameSite: 'lax' as const,
    path: '/',
    maxAge: 60 * 60 * 24 * 365,
  };
}

export const CODE_MINUTES = 15;
const MAX_ATTEMPTS = 5;

export interface StaffMember {
  id: number;
  first_name: string;
  surname: string;
  email: string;
  role: string | null;
  calendar_token: string;
}

export type DeviceCheck =
  | { status: 'signed-in'; staff: StaffMember; deviceId: number }
  | { status: 'pending'; firstName: string }
  | { status: 'signed-out' };

export function randomToken(bytes = 32): string {
  const buffer = new Uint8Array(bytes);
  crypto.getRandomValues(buffer);
  return [...buffer].map(b => b.toString(16).padStart(2, '0')).join('');
}

export async function sha256(text: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map(b => b.toString(16).padStart(2, '0')).join('');
}

function sixDigits(): string {
  const buffer = new Uint32Array(1);
  crypto.getRandomValues(buffer);
  return String(buffer[0] % 1_000_000).padStart(6, '0');
}

/** "iPhone, Safari" from a user agent, for the manager's list of phones. */
export function deviceLabel(userAgent: string | null): string {
  const ua = userAgent || '';
  const device = /iPhone/.test(ua) ? 'iPhone' : /iPad/.test(ua) ? 'iPad' : /Android/.test(ua) ? 'Android phone'
    : /Macintosh/.test(ua) ? 'Mac' : /Windows/.test(ua) ? 'Windows PC' : 'Unknown device';
  const browser = /CriOS|Chrome/.test(ua) && !/Edg/.test(ua) ? 'Chrome' : /Edg/.test(ua) ? 'Edge'
    : /Firefox|FxiOS/.test(ua) ? 'Firefox' : /Safari/.test(ua) ? 'Safari' : '';
  return browser ? `${device}, ${browser}` : device;
}

const findStaff = (db: any, email: string) => db.prepare(
  `SELECT id, first_name, surname, email, role, calendar_token FROM staff WHERE email = ? AND active = 1`
).bind(email.trim().toLowerCase()).first() as Promise<StaffMember | null>;

export async function requestCode(
  db: any,
  env: any,
  email: string,
  deviceToken: string,
  now: Date = new Date()
): Promise<{ success: boolean; error?: string }> {
  const staff = await findStaff(db, email || '');
  if (!staff) {
    return { success: false, error: 'That email address is not on the staff list. Use the address the club has for you, or ask the manager.' };
  }

  // One email a minute per person
  const recent = await db.prepare(
    `SELECT id FROM staff_login_codes WHERE staff_id = ? AND created_at > ?`
  ).bind(staff.id, new Date(now.getTime() - 60_000).toISOString()).first();
  if (recent) return { success: true };

  const code = sixDigits();
  const inserted = await db.prepare(
    `INSERT INTO staff_login_codes (staff_id, code_hash, device_hash, expires_at, created_at) VALUES (?, ?, ?, ?, ?)`
  ).bind(
    staff.id, await sha256(`${staff.id}:${code}`), await sha256(deviceToken),
    new Date(now.getTime() + CODE_MINUTES * 60_000).toISOString(), now.toISOString()
  ).run();

  const result = await sendEmail({
    to: staff.email,
    subject: `${code} is your AVGC Staff sign-in code`,
    html: `<!DOCTYPE html>
<html lang="en"><head><meta charset="UTF-8"></head>
<body style="margin:0;padding:16px;font-family:Arial,Helvetica,sans-serif;font-size:15px;line-height:1.6;color:#222;">
<p>Hi ${staff.first_name},</p>
<p>Your sign-in code for the AVGC Staff app is:</p>
<p style="font-size:30px;font-weight:bold;letter-spacing:4px;margin:8px 0;">${code}</p>
<p>Type it into the app on the phone you asked from. It works for ${CODE_MINUTES} minutes, and only on that phone.</p>
<p>Please do not pass this code to anyone else. If you did not ask for it, you can ignore this email.</p>
<p>Alnmouth Village Golf Club</p>
</body></html>`,
  }, env);

  if (!result.success) {
    console.error('Failed to send staff sign-in code:', result.error);
    await db.prepare(`DELETE FROM staff_login_codes WHERE id = ?`).bind(inserted.meta.last_row_id).run();
    return { success: false, error: 'We could not send the email just now. Please try again in a few minutes.' };
  }
  return { success: true };
}

export async function verifyCode(
  db: any,
  email: string,
  code: string,
  deviceToken: string,
  userAgent: string | null,
  now: Date = new Date()
): Promise<{ success: true; status: 'signed-in' | 'pending' } | { success: false; error: string }> {
  const wrong = { success: false as const, error: 'That code is not right, or it has expired. Check it, or ask for a new one.' };
  const staff = await findStaff(db, email || '');
  if (!staff) return wrong;

  const deviceHash = await sha256(deviceToken);
  const pending = await db.prepare(
    `SELECT id, code_hash, attempts FROM staff_login_codes
     WHERE staff_id = ? AND device_hash = ? AND used = 0 AND expires_at > ?
     ORDER BY id DESC LIMIT 1`
  ).bind(staff.id, deviceHash, now.toISOString()).first() as { id: number; code_hash: string; attempts: number } | null;
  if (!pending) return wrong;
  if (pending.attempts >= MAX_ATTEMPTS) {
    return { success: false, error: 'Too many wrong codes. Ask for a new code and try again.' };
  }
  if (pending.code_hash !== await sha256(`${staff.id}:${String(code || '').replace(/\D/g, '')}`)) {
    await db.prepare(`UPDATE staff_login_codes SET attempts = attempts + 1 WHERE id = ?`).bind(pending.id).run();
    return wrong;
  }
  await db.prepare(`UPDATE staff_login_codes SET used = 1 WHERE id = ?`).bind(pending.id).run();

  const existing = await db.prepare(
    `SELECT id, staff_id, status, decided_by FROM staff_devices WHERE token_hash = ?`
  ).bind(deviceHash).first() as { id: number; staff_id: number; status: string; decided_by: string | null } | null;
  const own = existing && existing.staff_id === staff.id ? existing : null;
  if (own?.status === 'active') return { success: true, status: 'signed-in' };

  const others = await db.prepare(
    `SELECT COUNT(*) AS n, SUM(status = 'active') AS active FROM staff_devices WHERE staff_id = ? AND token_hash <> ?`
  ).bind(staff.id, deviceHash).first() as { n: number; active: number | null };
  // Accepted without a manager only if it is this person's first phone, or their
  // own phone coming back after they signed out of it themselves. Signing out and
  // then signing in on a colleague's phone therefore still needs approval.
  const returning = own?.status === 'revoked' && own.decided_by === 'self' && !others.active;
  const status = !existing && others.n === 0 || returning ? 'active' : 'pending';

  if (existing) {
    await db.prepare(
      `UPDATE staff_devices SET staff_id = ?, status = ?, label = ?, created_at = ?, decided_at = NULL, decided_by = NULL WHERE id = ?`
    ).bind(staff.id, status, deviceLabel(userAgent), now.toISOString(), existing.id).run();
  } else {
    await db.prepare(
      `INSERT INTO staff_devices (staff_id, token_hash, label, status, created_at) VALUES (?, ?, ?, ?, ?)`
    ).bind(staff.id, deviceHash, deviceLabel(userAgent), status, now.toISOString()).run();
  }
  return { success: true, status: status === 'active' ? 'signed-in' : 'pending' };
}

/** Who, if anyone, the phone holding this cookie is signed in as. */
export async function checkDevice(db: any, deviceToken: string | undefined, now: Date = new Date()): Promise<DeviceCheck> {
  if (!deviceToken) return { status: 'signed-out' };
  const row = await db.prepare(
    `SELECT d.id AS device_id, d.status, d.last_used_at,
            s.id, s.first_name, s.surname, s.email, s.role, s.calendar_token
     FROM staff_devices d JOIN staff s ON s.id = d.staff_id
     WHERE d.token_hash = ? AND s.active = 1`
  ).bind(await sha256(deviceToken)).first() as any;
  if (!row || row.status === 'revoked') return { status: 'signed-out' };
  if (row.status === 'pending') return { status: 'pending', firstName: row.first_name };

  // Note that the phone is in use, at most once an hour
  if (!row.last_used_at || now.getTime() - new Date(row.last_used_at).getTime() > 3_600_000) {
    await db.prepare(`UPDATE staff_devices SET last_used_at = ? WHERE id = ?`).bind(now.toISOString(), row.device_id).run();
  }
  const { device_id, status, last_used_at, ...staff } = row;
  return { status: 'signed-in', staff: staff as StaffMember, deviceId: device_id };
}

/** Manager's decision on a phone waiting for approval. Approving retires the person's other phones. */
export async function decideDevice(db: any, deviceId: number, approve: boolean, by: string, now: Date = new Date()): Promise<void> {
  const device = await db.prepare(`SELECT id, staff_id FROM staff_devices WHERE id = ?`).bind(deviceId).first() as { id: number; staff_id: number } | null;
  if (!device) return;
  const stamp = now.toISOString();
  if (approve) {
    await db.batch([
      db.prepare(`UPDATE staff_devices SET status = 'revoked', decided_at = ?, decided_by = ? WHERE staff_id = ? AND id <> ? AND status = 'active'`)
        .bind(stamp, by, device.staff_id, device.id),
      db.prepare(`UPDATE staff_devices SET status = 'active', decided_at = ?, decided_by = ? WHERE id = ?`).bind(stamp, by, device.id),
    ]);
  } else {
    await db.prepare(`UPDATE staff_devices SET status = 'revoked', decided_at = ?, decided_by = ? WHERE id = ?`).bind(stamp, by, device.id).run();
  }
}

export async function signOutDevice(db: any, deviceToken: string | undefined): Promise<void> {
  if (!deviceToken) return;
  await db.prepare(`UPDATE staff_devices SET status = 'revoked', decided_at = ?, decided_by = 'self' WHERE token_hash = ?`)
    .bind(new Date().toISOString(), await sha256(deviceToken)).run();
}
