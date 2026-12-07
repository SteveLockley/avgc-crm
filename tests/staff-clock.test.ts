// The staff clock-in app: sign-in, the one-phone rule, clocking rules, calendar files.
import { describe, it, expect, beforeEach, vi } from 'vitest';
import Database from 'better-sqlite3';

const sent: { to: string; subject: string; html: string }[] = [];
let emailWorks = true;
vi.mock('../src/lib/email', () => ({
  sendEmail: vi.fn(async (message: any) => {
    if (!emailWorks) return { success: false, error: 'mail down' };
    sent.push(message);
    return { success: true };
  }),
}));

import { fakeD1 } from './helpers/fake-d1';
import { staffDatabase } from './helpers/staff-db';
import {
  checkDevice, decideDevice, deviceLabel, issueManagerCode, normaliseMobile, requestCode, signOutDevice, verifyCode, whatsAppCodeLink,
  STAFF_DEVICE_COOKIE,
} from '../src/lib/staff/auth';
import { ClockError, checkLocation, clockIn, clockOut, distanceMetres, staffState, stayingLater } from '../src/lib/staff/clock';
import { shiftsCalendar } from '../src/lib/staff/ics';
import { addDays, hoursLabel, ukParts, ukToUtc, weekStart } from '../src/lib/staff/time';
import { POST } from '../src/pages/api/staff';
import { GET as calendarGet } from '../src/pages/api/staff/calendar/[token]';

let raw: Database.Database;
let db: any;
const CLUB = { lat: 55.39, lng: -1.61 };
const at = (iso: string) => new Date(iso);

beforeEach(() => {
  sent.length = 0;
  emailWorks = true;
  raw = staffDatabase();
  raw.exec(`
    INSERT INTO staff (first_name, surname, email, role, calendar_token) VALUES
      ('Jess', 'Jones', 'jess@example.org', 'Bar Staff', '${'a'.repeat(32)}'),
      ('Sam', 'Smith', 'sam@example.org', 'Chef', '${'b'.repeat(32)}');
    INSERT INTO staff (first_name, email, active, calendar_token) VALUES ('Old', 'old@example.org', 0, '${'c'.repeat(32)}');
    INSERT INTO staff_sites (name, lat, lng, radius_m) VALUES ('Clubhouse', ${CLUB.lat}, ${CLUB.lng}, 150);
  `);
  db = fakeD1(raw);
});

const codeFrom = (index = -1) => /^(\d{6}) is your/.exec(sent.at(index)!.subject)![1];
async function signIn(email: string, phone: string, when = new Date()) {
  await requestCode(db, {}, email, phone, when);
  return verifyCode(db, email, codeFrom(), phone, 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0) Safari/604.1', when);
}

describe('UK time', () => {
  it('converts UK clock times to UTC in winter and summer', () => {
    expect(ukToUtc('2026-12-07', '09:45').toISOString()).toBe('2026-12-07T09:45:00.000Z');
    expect(ukToUtc('2026-07-14', '09:45').toISOString()).toBe('2026-07-14T08:45:00.000Z');
    // Either side of the clocks going forward on 29 March 2026 and back on 25 October 2026
    expect(ukToUtc('2026-03-29', '00:30').toISOString()).toBe('2026-03-29T00:30:00.000Z');
    expect(ukToUtc('2026-03-29', '09:00').toISOString()).toBe('2026-03-29T08:00:00.000Z');
    expect(ukToUtc('2026-10-25', '09:00').toISOString()).toBe('2026-10-25T09:00:00.000Z');
    expect(ukParts('2026-07-14T23:30:00Z')).toEqual({ date: '2026-07-15', time: '00:30', weekday: 'Wed' });
  });

  it('finds the Monday of a week, and formats hours', () => {
    expect(weekStart('2026-12-05')).toBe('2026-11-30');   // a Saturday
    expect(weekStart('2026-12-07')).toBe('2026-12-07');   // a Monday
    expect(weekStart('2026-12-13')).toBe('2026-12-07');   // a Sunday
    expect(addDays('2026-12-28', 7)).toBe('2027-01-04');
    expect(hoursLabel(6.25)).toBe('6h 15m');
  });
});

describe('sign-in and the one-phone rule', () => {
  it('emails a six-digit code and signs the first phone in', async () => {
    expect(await requestCode(db, {}, ' Jess@Example.org ', 'phone-a')).toEqual({ success: true, channel: 'email' });
    expect(sent[0].to).toBe('jess@example.org');
    expect(sent[0].html).toContain('Hi Jess,');
    expect(sent[0].html).toContain(codeFrom());

    expect(await verifyCode(db, 'jess@example.org', codeFrom(), 'phone-a', 'Mozilla/5.0 (iPhone) Safari')).toEqual({ success: true, status: 'signed-in' });
    const who = await checkDevice(db, 'phone-a');
    expect(who).toMatchObject({ status: 'signed-in', staff: { first_name: 'Jess', role: 'Bar Staff' } });
    expect(raw.prepare(`SELECT label, status FROM staff_devices`).get()).toEqual({ label: 'iPhone, Safari', status: 'active' });
    // The cookie value itself is never stored
    expect(JSON.stringify(raw.prepare(`SELECT * FROM staff_devices`).all())).not.toContain('phone-a');
  });

  it('refuses people who are not on the staff list, or no longer on it', async () => {
    for (const email of ['nobody@example.org', 'old@example.org', '']) {
      const result = await requestCode(db, {}, email, 'phone-a');
      expect(result.success).toBe(false);
      expect(result.error).toContain('not on the staff list');
    }
    expect(sent).toHaveLength(0);
  });

  it('a code only works on the phone that asked for it', async () => {
    await requestCode(db, {}, 'jess@example.org', 'phone-a');
    // Jess reads the code out to a colleague, who types it into their own phone
    expect((await verifyCode(db, 'jess@example.org', codeFrom(), 'phone-b', null)).success).toBe(false);
    expect((await checkDevice(db, 'phone-b')).status).toBe('signed-out');
  });

  it('a second phone waits for the manager, even with access to the email account', async () => {
    await signIn('jess@example.org', 'phone-a');
    const later = new Date(Date.now() + 5 * 60_000);
    // A colleague with Jess's email asks for a code on their own phone and enters it
    expect(await signIn('jess@example.org', 'phone-b', later)).toEqual({ success: true, status: 'pending' });
    expect(await checkDevice(db, 'phone-b')).toEqual({ status: 'pending', firstName: 'Jess' });
    expect((await checkDevice(db, 'phone-a')).status).toBe('signed-in');

    // The manager approves it (Jess has a new phone): the old one stops working
    const pending = raw.prepare(`SELECT id FROM staff_devices WHERE status = 'pending'`).get() as any;
    await decideDevice(db, pending.id, true, 'manager@example.org');
    expect((await checkDevice(db, 'phone-b')).status).toBe('signed-in');
    expect((await checkDevice(db, 'phone-a')).status).toBe('signed-out');
  });

  it('a phone the manager turns down stays out', async () => {
    await signIn('jess@example.org', 'phone-a');
    await signIn('jess@example.org', 'phone-b', new Date(Date.now() + 5 * 60_000));
    const pending = raw.prepare(`SELECT id FROM staff_devices WHERE status = 'pending'`).get() as any;
    await decideDevice(db, pending.id, false, 'manager@example.org');
    expect((await checkDevice(db, 'phone-b')).status).toBe('signed-out');
    // Trying again puts it back in the queue; it is never let in without a decision
    expect(await signIn('jess@example.org', 'phone-b', new Date(Date.now() + 10 * 60_000))).toEqual({ success: true, status: 'pending' });
  });

  it('signing out and signing in on someone else\'s phone still needs the manager', async () => {
    await signIn('jess@example.org', 'phone-a');
    await signOutDevice(db, 'phone-a');
    expect((await checkDevice(db, 'phone-a')).status).toBe('signed-out');
    expect(await signIn('jess@example.org', 'phone-b', new Date(Date.now() + 5 * 60_000))).toEqual({ success: true, status: 'pending' });
    // Her own phone comes straight back
    expect(await signIn('jess@example.org', 'phone-a', new Date(Date.now() + 10 * 60_000))).toEqual({ success: true, status: 'signed-in' });
  });

  it('one phone cannot be signed in as two people', async () => {
    await signIn('jess@example.org', 'phone-a');
    expect(await signIn('sam@example.org', 'phone-a', new Date(Date.now() + 5 * 60_000))).toEqual({ success: true, status: 'pending' });
    expect(raw.prepare(`SELECT COUNT(*) AS n FROM staff_devices`).get()).toEqual({ n: 1 });
  });

  it('expires codes, limits wrong guesses, and sends at most one email a minute', async () => {
    const t0 = at('2026-12-07T09:00:00Z');
    await requestCode(db, {}, 'jess@example.org', 'phone-a', t0);
    await requestCode(db, {}, 'jess@example.org', 'phone-a', at('2026-12-07T09:00:30Z'));
    expect(sent).toHaveLength(1);
    const code = codeFrom();
    expect((await verifyCode(db, 'jess@example.org', code, 'phone-a', null, at('2026-12-07T09:16:00Z'))).success).toBe(false);

    await requestCode(db, {}, 'jess@example.org', 'phone-a', at('2026-12-07T09:20:00Z'));
    const wrong = codeFrom() === '000000' ? '000001' : '000000';
    for (let i = 0; i < 5; i++) await verifyCode(db, 'jess@example.org', wrong, 'phone-a', null, at('2026-12-07T09:21:00Z'));
    const locked = await verifyCode(db, 'jess@example.org', codeFrom(), 'phone-a', null, at('2026-12-07T09:22:00Z'));
    expect(locked).toEqual({ success: false, error: expect.stringContaining('Too many wrong codes') });
  });

  it('reports a failed email and lets them try again at once', async () => {
    emailWorks = false;
    expect((await requestCode(db, {}, 'jess@example.org', 'phone-a')).error).toContain('could not send');
    emailWorks = true;
    expect((await requestCode(db, {}, 'jess@example.org', 'phone-a')).success).toBe(true);
    expect(sent).toHaveLength(1);
  });

  it('reads mobile numbers however they are typed', () => {
    expect(normaliseMobile('07700 900123')).toBe('447700900123');
    expect(normaliseMobile('+44 7700 900123')).toBe('447700900123');
    expect(normaliseMobile('0044 7700-900123')).toBe('447700900123');
    expect(normaliseMobile('447700900123')).toBe('447700900123');
    expect(normaliseMobile('+353 87 123 4567')).toBe('353871234567');
    for (const bad of ['', '12345', '01665 830231', '07700 90012', 'jess']) expect(normaliseMobile(bad)).toBeNull();
  });

  it('signs in by mobile number with a code the manager sent by WhatsApp, and sends no email', async () => {
    raw.prepare(`INSERT INTO staff (first_name, surname, mobile, calendar_token) VALUES ('Evie', 'Young', '447700900123', ?)`).run('d'.repeat(32));
    const evie = Number((raw.prepare(`SELECT id FROM staff WHERE first_name = 'Evie'`).get() as any).id);

    // Nothing to sign in with until the manager sends a code
    expect(await requestCode(db, {}, '07700 900123', 'phone-e')).toEqual({ success: true, channel: 'manager' });
    expect(sent).toHaveLength(0);
    expect((await verifyCode(db, '07700 900123', '123456', 'phone-e', null)).success).toBe(false);

    const { code, staff } = await issueManagerCode(db, evie, at('2026-12-07T09:00:00Z'));
    expect(code).toMatch(/^\d{6}$/);
    const link = whatsAppCodeLink(staff, code);
    expect(link.startsWith('https://wa.me/447700900123?text=')).toBe(true);
    expect(decodeURIComponent(link)).toContain(`this code: ${code}`);
    // The code is stored hashed, never as typed
    expect(JSON.stringify(raw.prepare(`SELECT * FROM staff_login_codes`).all())).not.toContain(code);

    // It works a day later, on whichever phone it is typed into first, and once only
    const next = at('2026-12-08T08:00:00Z');
    expect(await verifyCode(db, '+44 7700 900123', code, 'phone-e', 'Mozilla/5.0 (Linux; Android 15) Chrome/130', next)).toEqual({ success: true, status: 'signed-in' });
    expect(await checkDevice(db, 'phone-e')).toMatchObject({ status: 'signed-in', staff: { first_name: 'Evie', email: null } });
    expect((await verifyCode(db, '07700900123', code, 'phone-f', null, next)).success).toBe(false);
  });

  it('a manager\'s code expires after two days, a new one replaces the old, and a second phone still waits', async () => {
    raw.prepare(`INSERT INTO staff (first_name, mobile, calendar_token) VALUES ('Evie', '447700900123', ?)`).run('d'.repeat(32));
    const evie = Number((raw.prepare(`SELECT id FROM staff WHERE first_name = 'Evie'`).get() as any).id);
    const first = await issueManagerCode(db, evie, at('2026-12-07T09:00:00Z'));
    expect((await verifyCode(db, '07700900123', first.code, 'phone-e', null, at('2026-12-09T09:01:00Z'))).success).toBe(false);

    const second = await issueManagerCode(db, evie, at('2026-12-10T09:00:00Z'));
    const third = await issueManagerCode(db, evie, at('2026-12-10T09:05:00Z'));
    const soon = at('2026-12-10T09:10:00Z');
    if (second.code !== third.code) expect((await verifyCode(db, '07700900123', second.code, 'phone-e', null, soon)).success).toBe(false);
    expect(await verifyCode(db, '07700900123', third.code, 'phone-e', null, soon)).toEqual({ success: true, status: 'signed-in' });

    // A code passed on to a friend gets the friend's phone nowhere without the manager
    const fourth = await issueManagerCode(db, evie, at('2026-12-11T09:00:00Z'));
    expect(await verifyCode(db, '07700900123', fourth.code, 'phone-friend', null, at('2026-12-11T09:05:00Z'))).toEqual({ success: true, status: 'pending' });
    expect((await checkDevice(db, 'phone-friend')).status).toBe('pending');

    // Five wrong guesses and the code is dead
    const fifth = await issueManagerCode(db, evie, at('2026-12-12T09:00:00Z'));
    const wrong = fifth.code === '000000' ? '111111' : '000000';
    for (let i = 0; i < 5; i++) await verifyCode(db, '07700900123', wrong, 'phone-x', null, at('2026-12-12T09:01:00Z'));
    expect((await verifyCode(db, '07700900123', fifth.code, 'phone-x', null, at('2026-12-12T09:02:00Z'))).error).toContain('Too many');
    await expect(issueManagerCode(db, Number((raw.prepare(`SELECT id FROM staff WHERE first_name = 'Jess'`).get() as any).id))).rejects.toThrow('no mobile number');
  });

  it('names the kind of phone for the manager', () => {
    expect(deviceLabel('Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 Chrome/131.0 Mobile Safari/537.36')).toBe('Android phone, Chrome');
    expect(deviceLabel(null)).toBe('Unknown device');
  });
});

describe('location', () => {
  const sites = [{ id: 1, name: 'Clubhouse', ...CLUB, radius_m: 150 }];
  const north = (metres: number) => ({ lat: CLUB.lat + metres / 111_195, lng: CLUB.lng });

  it('measures distance', () => {
    expect(Math.round(distanceMetres(CLUB, north(500)))).toBe(500);
  });

  it('accepts a phone at the club, allowing for a poor indoor fix', () => {
    expect(checkLocation(sites, { ...north(60), accuracy: 15 })).toEqual({ verdict: 'ok', distance: 60, accuracy: 15 });
    expect(checkLocation(sites, { ...north(220), accuracy: 90 }).verdict).toBe('ok');           // 220 m with a 90 m fix
    expect(checkLocation(sites, { ...north(220), accuracy: 20 }).verdict).toBe('out-of-range');
    expect(checkLocation(sites, { ...north(3000), accuracy: 5000 }).verdict).toBe('out-of-range');   // a hopeless fix earns no more than 100 m
  });

  it('records when there is no location, or nowhere to compare it with', () => {
    expect(checkLocation(sites, null)).toEqual({ verdict: 'no-location', distance: null, accuracy: null });
    expect(checkLocation([], { ...CLUB, accuracy: 10 }).verdict).toBe('unchecked');
  });

  it('uses the nearest of several sites', () => {
    const shed = { id: 2, name: 'Shed', ...north(900), radius_m: 100 };
    expect(checkLocation([...sites, shed], { ...north(870), accuracy: 10 })).toMatchObject({ verdict: 'ok', distance: 30 });
  });
});

describe('clocking in and out', () => {
  const JESS = 1;
  const here = { ...CLUB, accuracy: 12 };
  const shift = (start: string, end: string, staffId = JESS) =>
    Number(raw.prepare(`INSERT INTO staff_shifts (staff_id, starts_at, ends_at) VALUES (?, ?, ?)`).run(staffId, start, end).lastInsertRowid);
  const clocking = () => raw.prepare(`SELECT * FROM staff_clockings ORDER BY id DESC LIMIT 1`).get() as any;
  const state = (now: string) => staffState(db, { id: JESS, first_name: 'Jess', calendar_token: 'a'.repeat(32) }, at(now));

  it('clocks in against the rota shift and records the location verdict, not the place', async () => {
    const id = shift('2026-12-07T09:45:00.000Z', '2026-12-07T16:00:00.000Z');
    await clockIn(db, JESS, here, at('2026-12-07T09:41:00Z'));
    expect(clocking()).toMatchObject({ shift_id: id, clock_in_at: '2026-12-07T09:41:00.000Z', clock_out_at: null, in_location: 'ok', in_distance_m: 0, in_accuracy_m: 12 });
    expect(Object.keys(clocking()).some(k => /(^|_)(lat|lng|latitude|longitude)($|_)/.test(k))).toBe(false);

    const s = await state('2026-12-07T12:00:00Z');
    expect(s.open).toMatchObject({ clock_in_at: '2026-12-07T09:41:00.000Z', shift: { id, ends_at: '2026-12-07T16:00:00.000Z' } });
    await expect(clockIn(db, JESS, here, at('2026-12-07T12:00:00Z'))).rejects.toThrow('already clocked in');
  });

  it('accepts a clock-in from elsewhere or without a location, and flags it', async () => {
    await clockIn(db, JESS, { lat: 54.97, lng: -1.61, accuracy: 20 }, at('2026-12-07T09:41:00Z'));
    expect(clocking()).toMatchObject({ in_location: 'out-of-range', shift_id: null });
    expect(clocking().in_distance_m).toBeGreaterThan(40_000);
    await clockOut(db, JESS, { position: null }, at('2026-12-07T10:00:00Z'));
    expect(clocking()).toMatchObject({ out_location: 'no-location', out_method: 'now', clock_out_at: '2026-12-07T10:00:00.000Z' });
  });

  it('clocks out early, but never before clocking in or in the future', async () => {
    shift('2026-12-07T09:45:00.000Z', '2026-12-07T16:00:00.000Z');
    await clockIn(db, JESS, here, at('2026-12-07T09:45:00Z'));
    const now = at('2026-12-07T15:00:00Z');
    await expect(clockOut(db, JESS, { at: '2026-12-07T09:45:00.000Z', position: here }, now)).rejects.toThrow('before you clocked in');
    await expect(clockOut(db, JESS, { at: '2026-12-07T08:00:00.000Z', position: here }, now)).rejects.toThrow(ClockError);
    await expect(clockOut(db, JESS, { at: '2026-12-07T15:30:00.000Z', position: here }, now)).rejects.toThrow('not come yet');
    await expect(clockOut(db, JESS, { at: 'lunchtime', position: here }, now)).rejects.toThrow('not a time');
    expect(clocking().clock_out_at).toBeNull();

    // Left at two, remembered at three
    await clockOut(db, JESS, { at: '2026-12-07T14:00:00.000Z', method: 'earlier', position: here }, now);
    expect(clocking()).toMatchObject({ clock_out_at: '2026-12-07T14:00:00.000Z', out_method: 'earlier' });
    await expect(clockOut(db, JESS, { position: here }, now)).rejects.toThrow('not clocked in');
  });

  it('at the end-of-shift reminder: finished on time, worked later, or still working', async () => {
    shift('2026-12-07T09:45:00.000Z', '2026-12-07T16:00:00.000Z');
    await clockIn(db, JESS, here, at('2026-12-07T09:45:00Z'));

    // Still working at ten past four
    await stayingLater(db, JESS, at('2026-12-07T16:10:00Z'));
    expect((await state('2026-12-07T16:11:00Z')).open?.staying_later_at).toBe('2026-12-07T16:10:00.000Z');

    // At six: "I worked later, until half past five"
    await clockOut(db, JESS, { at: '2026-12-07T17:30:00.000Z', method: 'later', position: here }, at('2026-12-07T18:00:00Z'));
    expect(clocking()).toMatchObject({ clock_out_at: '2026-12-07T17:30:00.000Z', out_method: 'later' });

    // Next day: forgot to clock out, opens the app in the evening and says "I finished on time"
    shift('2026-12-08T09:45:00.000Z', '2026-12-08T16:00:00.000Z');
    await clockIn(db, JESS, here, at('2026-12-08T09:50:00Z'));
    await clockOut(db, JESS, { at: '2026-12-08T16:00:00.000Z', method: 'on-time', position: null }, at('2026-12-08T20:00:00Z'));
    expect(clocking()).toMatchObject({ clock_out_at: '2026-12-08T16:00:00.000Z', out_method: 'on-time', out_location: 'no-location' });

    const s = await state('2026-12-08T20:01:00Z');
    expect(s.open).toBeNull();
    expect(s.recent).toHaveLength(2);
    expect(s.hoursThisWeek).toBeCloseTo(7.75 + 6 + 10 / 60, 5);
  });

  it('shows shifts from the start of this week on, and only that person\'s', async () => {
    shift('2026-11-29T10:00:00.000Z', '2026-11-29T16:00:00.000Z');   // last week (Sunday)
    const monday = shift('2026-11-30T10:00:00.000Z', '2026-11-30T16:00:00.000Z');
    const next = shift('2026-12-09T16:00:00.000Z', '2026-12-09T21:00:00.000Z');
    shift('2026-12-02T10:00:00.000Z', '2026-12-02T16:00:00.000Z', 2);
    const s = await state('2026-12-05T12:00:00Z');   // Saturday of the week starting 30 November
    expect(s.shifts.map(x => x.id)).toEqual([monday, next]);
    expect(s).toMatchObject({ firstName: 'Jess', open: null, calendarToken: 'a'.repeat(32) });
  });

  it('does not tie a second clock-in to a shift already worked', async () => {
    const id = shift('2026-12-07T09:45:00.000Z', '2026-12-07T16:00:00.000Z');
    await clockIn(db, JESS, here, at('2026-12-07T09:45:00Z'));
    await clockOut(db, JESS, { position: here }, at('2026-12-07T12:00:00Z'));
    await clockIn(db, JESS, here, at('2026-12-07T12:30:00Z'));
    expect(raw.prepare(`SELECT shift_id FROM staff_clockings ORDER BY id`).all()).toEqual([{ shift_id: id }, { shift_id: null }]);
  });
});

describe('calendar file', () => {
  const shifts = [
    { id: 7, starts_at: '2026-07-14T08:45:00.000Z', ends_at: '2026-07-14T15:00:00.000Z', kind: 'shift' as const, note: 'Open up; bar, then kitchen' },
    { id: 8, starts_at: '2026-07-15T00:00:00.000Z', ends_at: '2026-07-16T00:00:00.000Z', kind: 'holiday' as const, note: null },
  ];

  it('writes one event per shift, in UTC, with a stable id', () => {
    const ics = shiftsCalendar(shifts, { role: 'Bar Staff', now: at('2026-07-01T10:00:00Z') });
    expect(ics.startsWith('BEGIN:VCALENDAR\r\n')).toBe(true);
    expect(ics.match(/BEGIN:VEVENT/g)).toHaveLength(1);
    expect(ics).toContain('UID:shift-7@alnmouthvillage.golf\r\n');
    expect(ics).toContain('DTSTART:20260714T084500Z\r\n');
    expect(ics).toContain('DTEND:20260714T150000Z\r\n');
    expect(ics).toContain('SUMMARY:AVGC shift (Bar Staff)\r\n');
    expect(ics).toContain('DESCRIPTION:Open up\; bar\\, then kitchen\r\n');
    expect(ics.endsWith('END:VCALENDAR\r\n')).toBe(true);
  });

  it('serves a week of shifts to the holder of the calendar token only', async () => {
    raw.prepare(`INSERT INTO staff_shifts (staff_id, starts_at, ends_at) VALUES (1, '2026-12-07T09:45:00.000Z', '2026-12-07T16:00:00.000Z'), (1, '2026-12-15T09:45:00.000Z', '2026-12-15T16:00:00.000Z'), (2, '2026-12-08T09:00:00.000Z', '2026-12-08T17:00:00.000Z')`).run();
    const get = (token: string, query = '') => calendarGet({
      params: { token }, url: new URL(`https://example.org/api/staff/calendar/${token}${query}`), locals: { runtime: { env: { DB: db } } },
    } as any) as Promise<Response>;

    const week = await get('a'.repeat(32), '?week=2026-12-09');
    expect(week.status).toBe(200);
    expect(week.headers.get('Content-Type')).toContain('text/calendar');
    expect(week.headers.get('Content-Disposition')).toContain('avgc-shifts-2026-12-07.ics');
    const text = await week.text();
    expect(text.match(/BEGIN:VEVENT/g)).toHaveLength(1);
    expect(text).toContain('DTSTART:20261207T094500Z');

    expect((await get('d'.repeat(32))).status).toBe(404);
    expect((await get('c'.repeat(32))).status).toBe(404);     // no longer on the staff list
    expect((await get('../etc')).status).toBe(404);
  });
});

describe('staff API', () => {
  function jar(initial: Record<string, string> = {}) {
    const values: Record<string, string> = { ...initial };
    const options: Record<string, any> = {};
    return {
      values, options,
      get: (name: string) => (values[name] ? { value: values[name] } : undefined),
      set: (name: string, value: string, o: any) => { values[name] = value; options[name] = o; },
      delete: (name: string) => { delete values[name]; },
    } as any;
  }
  // Signing in is done at the club, unless a test says where the phone is
  const AT_CLUB = { ...CLUB, accuracy: 15 };
  const post = async (body: any, cookies: any) => {
    if (/^(request|verify)-code$/.test(body?.action) && !('position' in body)) body = { ...body, position: AT_CLUB };
    const response = await (POST({
      request: new Request('https://example.org/api/staff', { method: 'POST', body: JSON.stringify(body), headers: { 'User-Agent': 'Mozilla/5.0 (iPhone) Safari' } }),
      locals: { runtime: { env: { DB: db } } },
      cookies,
    } as any) as Promise<Response>);
    return { status: response.status, data: await response.json() };
  };

  it('takes a new phone from sign-in to clocked in and out', async () => {
    const phone = jar();
    expect((await post({ action: 'state' }, phone)).data).toEqual({ status: 'signed-out' });

    expect((await post({ action: 'request-code', email: 'jess@example.org' }, phone)).status).toBe(200);
    expect(phone.values[STAFF_DEVICE_COOKIE]).toMatch(/^[0-9a-f]{64}$/);
    expect(phone.options[STAFF_DEVICE_COOKIE]).toMatchObject({ httpOnly: true, sameSite: 'lax', path: '/' });

    expect((await post({ action: 'verify-code', email: 'jess@example.org', code: '12' }, phone)).status).toBe(400);
    expect((await post({ action: 'verify-code', email: 'jess@example.org', code: codeFrom() }, phone)).data).toEqual({ success: true, status: 'signed-in' });

    const idle = await post({ action: 'state' }, phone);
    expect(idle.data).toMatchObject({ status: 'signed-in', state: { firstName: 'Jess', open: null } });

    const clockedIn = await post({ action: 'clock-in', position: { ...CLUB, accuracy: 10 } }, phone);
    expect(clockedIn.data.state.open).toMatchObject({ in_location: 'ok', clock_out_at: null });
    expect((await post({ action: 'clock-in', position: null }, phone))).toMatchObject({ status: 409, data: { error: 'You are already clocked in.' } });

    const tooEarly = await post({ action: 'clock-out', at: '2020-01-01T00:00:00Z', position: null }, phone);
    expect(tooEarly).toMatchObject({ status: 409, data: { error: 'You cannot clock out before you clocked in.' } });
    const out = await post({ action: 'clock-out', position: null }, phone);
    expect(out.data.state).toMatchObject({ open: null, recent: [{ out_method: 'now', out_location: 'no-location' }] });

    expect((await post({ action: 'sign-out' }, phone)).data).toEqual({ success: true });
    expect(phone.values[STAFF_DEVICE_COOKIE]).toBeUndefined();
  });

  it('gives a phone that is not signed in nothing', async () => {
    for (const action of ['clock-in', 'clock-out', 'staying-later']) {
      expect((await post({ action, position: CLUB }, jar())).status).toBe(401);
      expect((await post({ action, position: CLUB }, jar({ [STAFF_DEVICE_COOKIE]: 'f'.repeat(64) }))).status).toBe(401);
    }
    expect(raw.prepare(`SELECT COUNT(*) AS n FROM staff_clockings`).get()).toEqual({ n: 0 });
  });

  it('only signs a phone in at the club', async () => {
    // Alnwick, about four miles away
    const away = { lat: 55.4136, lng: -1.7065, accuracy: 20 };
    const phone = jar();
    const refused = await post({ action: 'request-code', email: 'jess@example.org', position: away }, phone);
    expect(refused).toMatchObject({ status: 403, data: { success: false, error: 'You can only sign in at the golf club. This phone shows you about 4 miles away. Try again when you are at the club.' } });
    expect(sent).toHaveLength(0);
    const noLocation = await post({ action: 'request-code', email: 'jess@example.org', position: null }, phone);
    expect(noLocation.status).toBe(403);
    expect(noLocation.data.error).toContain('has to share its location');

    // In the car park, or on the far side of the course, is near enough
    const nearby = { lat: CLUB.lat + 0.006, lng: CLUB.lng, accuracy: 30 };   // about 670 m
    expect((await post({ action: 'request-code', email: 'jess@example.org', position: nearby }, phone)).status).toBe(200);
    // The code is checked at the club too: having it is not enough
    const code = codeFrom();
    expect((await post({ action: 'verify-code', email: 'jess@example.org', code, position: away }, phone)).status).toBe(403);
    expect((await post({ action: 'verify-code', email: 'jess@example.org', code, position: nearby }, phone)).data).toEqual({ success: true, status: 'signed-in' });

    // Once signed in, the phone works anywhere (clocking away is flagged for the manager, not refused)
    const clocked = await post({ action: 'clock-in', position: away }, phone);
    expect(clocked.data.state.open).toMatchObject({ in_location: 'out-of-range' });
  });

  it('does not check where the phone is when the club has no location set', async () => {
    raw.exec(`DELETE FROM staff_sites`);
    const phone = jar();
    expect((await post({ action: 'request-code', email: 'jess@example.org', position: null }, phone)).status).toBe(200);
    expect((await post({ action: 'verify-code', email: 'jess@example.org', code: codeFrom(), position: null }, phone)).data).toEqual({ success: true, status: 'signed-in' });
  });

  it('holds a second phone at "waiting for the manager"', async () => {
    const first = jar();
    await post({ action: 'request-code', email: 'jess@example.org' }, first);
    await post({ action: 'verify-code', email: 'jess@example.org', code: codeFrom() }, first);

    raw.prepare(`UPDATE staff_login_codes SET created_at = '2020-01-01T00:00:00.000Z'`).run();   // past the one-a-minute limit
    const second = jar();
    await post({ action: 'request-code', email: 'jess@example.org' }, second);
    expect((await post({ action: 'verify-code', email: 'jess@example.org', code: codeFrom() }, second)).data).toEqual({ success: true, status: 'pending' });
    expect((await post({ action: 'state' }, second)).data).toEqual({ status: 'pending', firstName: 'Jess' });
    expect((await post({ action: 'clock-in', position: CLUB }, second)).status).toBe(403);
  });
});
