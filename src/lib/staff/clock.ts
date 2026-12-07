// Clocking in and out, and what the staff app shows.

import { addDays, hoursBetween, ukParts, ukToUtc, weekStart } from './time';

export type LocationVerdict = 'ok' | 'out-of-range' | 'no-location' | 'unchecked';
export type OutMethod = 'now' | 'on-time' | 'earlier' | 'later' | 'manager';

export interface Position { lat: number; lng: number; accuracy: number }
export interface Site { id: number; name: string; lat: number; lng: number; radius_m: number }

export interface LocationCheck {
  verdict: LocationVerdict;
  distance: number | null;
  accuracy: number | null;
}

export interface Shift {
  id: number;
  starts_at: string;
  ends_at: string;
  kind: 'shift' | 'holiday';
  note: string | null;
}

export interface Clocking {
  id: number;
  shift_id: number | null;
  clock_in_at: string;
  clock_out_at: string | null;
  in_location: LocationVerdict | null;
  out_location: LocationVerdict | null;
  out_method: OutMethod | null;
  staying_later_at: string | null;
}

export interface StaffState {
  now: string;
  firstName: string;
  /** The clocking still open, with its rota shift if it has one. */
  open: (Clocking & { shift: Shift | null }) | null;
  /** Rota'd shifts from the start of this week onwards. */
  shifts: Shift[];
  /** This week's finished clockings, newest first. */
  recent: Clocking[];
  hoursThisWeek: number;
  calendarToken: string;
}

export class ClockError extends Error {}

/** A phone's reading is accepted this far beyond the radius, to allow for poor indoor accuracy. */
const MAX_ACCURACY_ALLOWANCE_M = 100;
/** A clock-in is tied to a rota shift that starts within this long. */
const EARLY_START_HOURS = 2;
/** Clocks on phones and servers disagree a little. */
const CLOCK_TOLERANCE_MS = 60_000;

/** Metres between two points on the earth. */
export function distanceMetres(a: { lat: number; lng: number }, b: { lat: number; lng: number }): number {
  const radians = (degrees: number) => (degrees * Math.PI) / 180;
  const dLat = radians(b.lat - a.lat);
  const dLng = radians(b.lng - a.lng);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(radians(a.lat)) * Math.cos(radians(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * 6_371_000 * Math.asin(Math.sqrt(h));
}

export function parsePosition(value: any): Position | null {
  const lat = Number(value?.lat), lng = Number(value?.lng), accuracy = Number(value?.accuracy);
  if (value == null || !Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) return null;
  return { lat, lng, accuracy: Number.isFinite(accuracy) && accuracy >= 0 ? accuracy : 0 };
}

/** Is the phone at the club? Nothing is refused on this; it is recorded for the manager. */
export function checkLocation(sites: Site[], position: Position | null): LocationCheck {
  if (sites.length === 0) return { verdict: 'unchecked', distance: null, accuracy: position ? Math.round(position.accuracy) : null };
  if (!position) return { verdict: 'no-location', distance: null, accuracy: null };
  let best: { distance: number; within: boolean } | null = null;
  for (const site of sites) {
    const distance = distanceMetres(position, site);
    const within = distance <= site.radius_m + Math.min(position.accuracy, MAX_ACCURACY_ALLOWANCE_M);
    if (!best || (within && !best.within) || (within === best.within && distance < best.distance)) best = { distance, within };
  }
  return { verdict: best!.within ? 'ok' : 'out-of-range', distance: Math.round(best!.distance), accuracy: Math.round(position.accuracy) };
}

/**
 * Signing a phone in is only allowed in the region of the club: within a
 * kilometre of one of its locations (or that location's own distance, if
 * larger). Unlike clocking, this is refused, not just flagged. As at clocking,
 * nothing of the position is kept. With no club location set, nothing is checked.
 */
export const SIGN_IN_RADIUS_M = 1000;
export async function signInPlace(db: any, position: Position | null): Promise<{ ok: true } | { ok: false; error: string }> {
  const list = await sites(db);
  if (!list.length) return { ok: true };
  if (!position) {
    return { ok: false, error: 'To sign in, this phone has to share its location, so we know you are at the club. Allow location for this app in your phone\'s settings, then try again.' };
  }
  const check = checkLocation(list.map(site => ({ ...site, radius_m: Math.max(site.radius_m, SIGN_IN_RADIUS_M) })), position);
  if (check.verdict === 'ok') return { ok: true };
  const miles = Math.max(1, Math.round((check.distance ?? 0) / 1609));
  return { ok: false, error: `You can only sign in at the golf club. This phone shows you about ${miles} ${miles === 1 ? 'mile' : 'miles'} away. Try again when you are at the club.` };
}

async function sites(db: any): Promise<Site[]> {
  return ((await db.prepare(`SELECT id, name, lat, lng, radius_m FROM staff_sites`).all()).results || []) as Site[];
}

async function openClocking(db: any, staffId: number): Promise<Clocking | null> {
  return await db.prepare(
    `SELECT id, shift_id, clock_in_at, clock_out_at, in_location, out_location, out_method, staying_later_at
     FROM staff_clockings WHERE staff_id = ? AND clock_out_at IS NULL ORDER BY id DESC LIMIT 1`
  ).bind(staffId).first() as Clocking | null;
}

export async function clockIn(db: any, staffId: number, position: Position | null, now: Date = new Date()): Promise<void> {
  if (await openClocking(db, staffId)) throw new ClockError('You are already clocked in.');
  const location = checkLocation(await sites(db), position);

  // Tie it to today's rota shift, if they are on the rota about now
  const stamp = now.toISOString();
  const shift = await db.prepare(
    `SELECT id FROM staff_shifts
     WHERE staff_id = ? AND kind = 'shift' AND starts_at <= ? AND ends_at > ?
       AND id NOT IN (SELECT shift_id FROM staff_clockings WHERE staff_id = ? AND shift_id IS NOT NULL)
     ORDER BY starts_at LIMIT 1`
  ).bind(staffId, new Date(now.getTime() + EARLY_START_HOURS * 3_600_000).toISOString(), stamp, staffId).first() as { id: number } | null;

  await db.prepare(
    `INSERT INTO staff_clockings (staff_id, shift_id, clock_in_at, in_location, in_distance_m, in_accuracy_m, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`
  ).bind(staffId, shift?.id ?? null, stamp, location.verdict, location.distance, location.accuracy, stamp).run();
}

/**
 * Clock out. `at` is for someone who finished before pressing the button: on
 * time at the end of their shift, earlier, or later. It can never be before
 * they clocked in, nor in the future.
 */
export async function clockOut(
  db: any,
  staffId: number,
  options: { at?: string | null; method?: string | null; position: Position | null },
  now: Date = new Date()
): Promise<void> {
  const open = await openClocking(db, staffId);
  if (!open) throw new ClockError('You are not clocked in.');

  const clockedIn = new Date(open.clock_in_at).getTime();
  let finished = now;
  let method: OutMethod = 'now';
  if (options.at) {
    finished = new Date(options.at);
    if (Number.isNaN(finished.getTime())) throw new ClockError('That is not a time.');
    if (finished.getTime() <= clockedIn) throw new ClockError('You cannot clock out before you clocked in.');
    if (finished.getTime() > now.getTime() + CLOCK_TOLERANCE_MS) throw new ClockError('You cannot clock out at a time that has not come yet.');
    if (finished.getTime() > now.getTime()) finished = now;
    method = options.method === 'on-time' || options.method === 'later' ? options.method : 'earlier';
  }

  const location = checkLocation(await sites(db), options.position);
  await db.prepare(
    `UPDATE staff_clockings SET clock_out_at = ?, out_method = ?, out_location = ?, out_distance_m = ?, out_accuracy_m = ?
     WHERE id = ? AND clock_out_at IS NULL`
  ).bind(finished.toISOString(), method, location.verdict, location.distance, location.accuracy, open.id).run();
}

/** "I'm still working" at the end-of-shift reminder. */
export async function stayingLater(db: any, staffId: number, now: Date = new Date()): Promise<void> {
  const open = await openClocking(db, staffId);
  if (!open) throw new ClockError('You are not clocked in.');
  await db.prepare(`UPDATE staff_clockings SET staying_later_at = ? WHERE id = ?`).bind(now.toISOString(), open.id).run();
}

export async function staffState(
  db: any,
  staff: { id: number; first_name: string; calendar_token: string },
  now: Date = new Date()
): Promise<StaffState> {
  const monday = weekStart(ukParts(now).date);
  const weekBegins = ukToUtc(monday, '00:00').toISOString();
  const weekEnds = ukToUtc(addDays(monday, 7), '00:00').toISOString();

  const [open, shiftRows, recentRows] = await Promise.all([
    openClocking(db, staff.id),
    db.prepare(
      `SELECT id, starts_at, ends_at, kind, note FROM staff_shifts WHERE staff_id = ? AND ends_at >= ? ORDER BY starts_at LIMIT 200`
    ).bind(staff.id, weekBegins).all(),
    db.prepare(
      `SELECT id, shift_id, clock_in_at, clock_out_at, in_location, out_location, out_method, staying_later_at
       FROM staff_clockings WHERE staff_id = ? AND clock_out_at IS NOT NULL AND clock_in_at >= ? AND clock_in_at < ?
       ORDER BY clock_in_at DESC`
    ).bind(staff.id, weekBegins, weekEnds).all(),
  ]);
  const shifts = (shiftRows.results || []) as Shift[];
  const recent = (recentRows.results || []) as Clocking[];

  let shift: Shift | null = null;
  if (open?.shift_id) {
    shift = shifts.find(s => s.id === open.shift_id) || await db.prepare(
      `SELECT id, starts_at, ends_at, kind, note FROM staff_shifts WHERE id = ?`
    ).bind(open.shift_id).first() as Shift | null;
  }

  return {
    now: now.toISOString(),
    firstName: staff.first_name,
    open: open ? { ...open, shift } : null,
    shifts,
    recent,
    hoursThisWeek: recent.reduce((sum, c) => sum + hoursBetween(c.clock_in_at, c.clock_out_at!), 0),
    calendarToken: staff.calendar_token,
  };
}
