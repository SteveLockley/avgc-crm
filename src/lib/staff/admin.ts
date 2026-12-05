// The CRM side of staff time: staff records and pay rates, the weekly rota,
// the record of hours worked, and the hours sheet for the payroll bureau.

import { normaliseMobile, randomToken } from './auth';
import { addDays, hoursBetween, isDate, isTime, ukParts, ukToUtc, weekStart } from './time';

export const DEPARTMENTS = ['Bar', 'Kitchen', 'Greens', 'Cleaning', 'Office'] as const;
export const EMPLOYMENT = { payroll: 'On the payroll', 'self-employed': 'Self-employed (invoices the club)' } as const;

export class StaffAdminError extends Error {}

export interface StaffRecord {
  id: number;
  first_name: string;
  surname: string;
  email: string | null;
  mobile: string | null;
  bank_names: string | null;
  department: string | null;
  role: string | null;
  employment: keyof typeof EMPLOYMENT;
  payroll_ref: string | null;
  contracted_hours: number | null;
  holiday_days: number | null;
  start_date: string | null;
  leave_date: string | null;
  notes: string | null;
  active: number;
}

export interface PayRate {
  staff_id: number;
  effective_from: string;
  pay_basis: 'hourly' | 'salaried';
  hourly_rate: number | null;
  annual_salary: number | null;
}

const STAFF_COLUMNS =
  'id, first_name, surname, email, mobile, bank_names, department, role, employment, payroll_ref, contracted_hours, holiday_days, start_date, leave_date, notes, active';

const text = (value: unknown) => {
  const trimmed = String(value ?? '').trim();
  return trimmed === '' ? null : trimmed;
};
const amount = (value: unknown, label: string): number | null => {
  const raw = text(value);
  if (raw === null) return null;
  const number = Number(raw.replace(/[£,]/g, ''));
  if (!Number.isFinite(number) || number < 0) throw new StaffAdminError(`${label} must be a number.`);
  return number;
};
const dateOrNull = (value: unknown, label: string): string | null => {
  const raw = text(value);
  if (raw === null) return null;
  if (!isDate(raw)) throw new StaffAdminError(`${label} must be a date.`);
  return raw;
};

// ---- Staff records ----

export async function listStaff(db: any, options: { includeInactive?: boolean } = {}): Promise<StaffRecord[]> {
  const result = await db.prepare(
    `SELECT ${STAFF_COLUMNS} FROM staff ${options.includeInactive ? '' : 'WHERE active = 1'}
     ORDER BY active DESC, department IS NULL, department, first_name, surname`
  ).all();
  return (result.results || []) as StaffRecord[];
}

export async function saveStaff(db: any, input: Record<string, unknown>, id?: number | null): Promise<number> {
  const firstName = text(input.first_name);
  if (!firstName) throw new StaffAdminError('A first name is needed.');
  const email = text(input.email)?.toLowerCase() ?? null;
  if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new StaffAdminError('That email address does not look right.');
  const department = text(input.department);
  if (department && !DEPARTMENTS.includes(department as any)) throw new StaffAdminError('Choose a department from the list.');
  const employment = text(input.employment) === 'self-employed' ? 'self-employed' : 'payroll';

  const mobileText = text(input.mobile);
  const mobile = mobileText ? normaliseMobile(mobileText) : null;
  if (mobileText && !mobile) throw new StaffAdminError('That mobile number does not look right. Enter it as 07… or with the country code, such as +44 7….');

  if (email) {
    const clash = await db.prepare(`SELECT id FROM staff WHERE email = ? AND id <> ?`).bind(email, id || 0).first();
    if (clash) throw new StaffAdminError('Someone else on the staff list already has that email address.');
  }
  if (mobile) {
    const clash = await db.prepare(`SELECT id FROM staff WHERE mobile = ? AND id <> ?`).bind(mobile, id || 0).first();
    if (clash) throw new StaffAdminError('Someone else on the staff list already has that mobile number.');
  }

  const values = [
    firstName, text(input.surname) || '', email, mobile, text(input.bank_names), department, text(input.role), employment, text(input.payroll_ref),
    amount(input.contracted_hours, 'Contracted hours'), amount(input.holiday_days, 'Holiday entitlement'),
    dateOrNull(input.start_date, 'Start date'), dateOrNull(input.leave_date, 'Leaving date'), text(input.notes),
    input.active === false || input.active === '0' || input.active === 0 ? 0 : 1,
  ];
  if (id) {
    await db.prepare(
      `UPDATE staff SET first_name = ?, surname = ?, email = ?, mobile = ?, bank_names = ?, department = ?, role = ?, employment = ?, payroll_ref = ?,
         contracted_hours = ?, holiday_days = ?, start_date = ?, leave_date = ?, notes = ?, active = ? WHERE id = ?`
    ).bind(...values, id).run();
    return id;
  }
  const created = await db.prepare(
    `INSERT INTO staff (first_name, surname, email, mobile, bank_names, department, role, employment, payroll_ref, contracted_hours, holiday_days,
       start_date, leave_date, notes, active, calendar_token) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).bind(...values, randomToken(24)).run();
  return created.meta.last_row_id;
}

// ---- Pay rates (Payroll group only: callers check the capability) ----

/** Each person's rate in force on a date. */
export async function ratesOn(db: any, date: string): Promise<Map<number, PayRate>> {
  const result = await db.prepare(
    `SELECT r.staff_id, r.effective_from, r.pay_basis, r.hourly_rate, r.annual_salary
     FROM staff_pay_rates r
     WHERE r.effective_from = (SELECT MAX(effective_from) FROM staff_pay_rates WHERE staff_id = r.staff_id AND effective_from <= ?)`
  ).bind(date).all();
  return new Map(((result.results || []) as PayRate[]).map(rate => [rate.staff_id, rate]));
}

export async function setRate(db: any, staffId: number, input: Record<string, unknown>, by: string): Promise<void> {
  const from = dateOrNull(input.effective_from, 'The date the rate starts');
  if (!from) throw new StaffAdminError('Say when the rate starts.');
  const basis = text(input.pay_basis) === 'salaried' ? 'salaried' : 'hourly';
  const hourly = amount(input.hourly_rate, 'Hourly rate');
  const salary = amount(input.annual_salary, 'Annual salary');
  if (basis === 'hourly' && hourly === null) throw new StaffAdminError('Enter the hourly rate.');
  if (basis === 'salaried' && salary === null) throw new StaffAdminError('Enter the annual salary.');
  await db.prepare(
    `INSERT INTO staff_pay_rates (staff_id, effective_from, pay_basis, hourly_rate, annual_salary, set_by) VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(staff_id, effective_from) DO UPDATE SET pay_basis = excluded.pay_basis, hourly_rate = excluded.hourly_rate,
       annual_salary = excluded.annual_salary, set_by = excluded.set_by, set_at = datetime('now')`
  ).bind(staffId, from, basis, basis === 'hourly' ? hourly : null, basis === 'salaried' ? salary : null, by).run();
}

// ---- Phones ----

export interface DeviceRow {
  id: number; staff_id: number; first_name: string; surname: string; label: string | null;
  status: 'pending' | 'active' | 'revoked'; created_at: string; last_used_at: string | null;
}

export async function listDevices(db: any): Promise<DeviceRow[]> {
  const result = await db.prepare(
    `SELECT d.id, d.staff_id, s.first_name, s.surname, d.label, d.status, d.created_at, d.last_used_at
     FROM staff_devices d JOIN staff s ON s.id = d.staff_id
     WHERE d.status IN ('pending', 'active') ORDER BY d.status = 'pending' DESC, s.first_name`
  ).all();
  return (result.results || []) as DeviceRow[];
}

/** Forget every phone a person has used, so the next one they sign in on is accepted as their first. */
export async function resetDevices(db: any, staffId: number): Promise<void> {
  await db.prepare(`DELETE FROM staff_devices WHERE staff_id = ?`).bind(staffId).run();
}

// ---- The rota: one week, a row per person, a cell per day ----

export interface RotaCell { shiftId: number; kind: 'shift' | 'holiday'; start: string; end: string; hours: number }
export interface RotaRow { staff: StaffRecord; cells: (RotaCell | null)[]; hours: number }
export interface RotaWeek { monday: string; days: string[]; rows: RotaRow[]; hoursByDay: number[]; totalHours: number }

const weekBounds = (monday: string) => ({
  from: ukToUtc(monday, '00:00').toISOString(),
  to: ukToUtc(addDays(monday, 7), '00:00').toISOString(),
});

export async function weekRota(db: any, anyDateInWeek: string): Promise<RotaWeek> {
  const monday = weekStart(anyDateInWeek);
  const days = Array.from({ length: 7 }, (_, i) => addDays(monday, i));
  const { from, to } = weekBounds(monday);
  const staff = await listStaff(db);
  const shifts = ((await db.prepare(
    `SELECT id, staff_id, starts_at, ends_at, kind FROM staff_shifts WHERE starts_at >= ? AND starts_at < ? ORDER BY starts_at`
  ).bind(from, to).all()).results || []) as { id: number; staff_id: number; starts_at: string; ends_at: string; kind: 'shift' | 'holiday' }[];

  const rows: RotaRow[] = staff.map(person => ({ staff: person, cells: days.map(() => null), hours: 0 }));
  const rowFor = new Map(rows.map(row => [row.staff.id, row]));
  const hoursByDay = days.map(() => 0);
  for (const shift of shifts) {
    const row = rowFor.get(shift.staff_id);
    const day = days.indexOf(ukParts(shift.starts_at).date);
    if (!row || day < 0 || row.cells[day]) continue;   // the grid shows one entry a day
    const hours = shift.kind === 'shift' ? hoursBetween(shift.starts_at, shift.ends_at) : 0;
    row.cells[day] = { shiftId: shift.id, kind: shift.kind, start: ukParts(shift.starts_at).time, end: ukParts(shift.ends_at).time, hours };
    row.hours += hours;
    hoursByDay[day] += hours;
  }
  return { monday, days, rows, hoursByDay, totalHours: hoursByDay.reduce((a, b) => a + b, 0) };
}

export interface RotaEntry { staffId: number; date: string; start?: string | null; end?: string | null; holiday?: boolean }

/**
 * Save a week of the grid. Each entry is one person on one day: a start and
 * finish, a holiday, or nothing (which clears the day). An existing shift is
 * changed in place, so calendar entries and clockings tied to it follow.
 */
export async function saveWeekRota(db: any, anyDateInWeek: string, entries: RotaEntry[], by: string): Promise<{ saved: number; cleared: number }> {
  const monday = weekStart(anyDateInWeek);
  const days = Array.from({ length: 7 }, (_, i) => addDays(monday, i));
  const { from, to } = weekBounds(monday);
  const existing = ((await db.prepare(
    `SELECT id, staff_id, starts_at, ends_at, kind FROM staff_shifts WHERE starts_at >= ? AND starts_at < ? ORDER BY starts_at`
  ).bind(from, to).all()).results || []) as { id: number; staff_id: number; starts_at: string; ends_at: string; kind: string }[];
  const key = (staffId: number, date: string) => `${staffId}|${date}`;
  const current = new Map<string, typeof existing>();
  for (const shift of existing) {
    const k = key(shift.staff_id, ukParts(shift.starts_at).date);
    if (!current.has(k)) current.set(k, []);
    current.get(k)!.push(shift);
  }

  const statements: any[] = [];
  let saved = 0, cleared = 0;
  for (const entry of entries) {
    if (!days.includes(entry.date)) throw new StaffAdminError(`${entry.date} is not in the week being saved.`);
    const had = current.get(key(entry.staffId, entry.date)) || [];
    const start = text(entry.start), end = text(entry.end);

    let wanted: { starts: string; ends: string; kind: string } | null = null;
    if (entry.holiday) {
      wanted = { starts: ukToUtc(entry.date, '00:00').toISOString(), ends: ukToUtc(addDays(entry.date, 1), '00:00').toISOString(), kind: 'holiday' };
    } else if (start || end) {
      if (!isTime(start) || !isTime(end)) throw new StaffAdminError(`A shift on ${entry.date} needs both a start and a finish time.`);
      if (start === end) throw new StaffAdminError(`A shift on ${entry.date} starts and finishes at the same time.`);
      // A finish at or before the start means the shift runs past midnight
      wanted = { starts: ukToUtc(entry.date, start).toISOString(), ends: ukToUtc(end > start ? entry.date : addDays(entry.date, 1), end).toISOString(), kind: 'shift' };
    }

    if (!wanted) {
      for (const shift of had) { statements.push(db.prepare(`DELETE FROM staff_shifts WHERE id = ?`).bind(shift.id)); cleared++; }
      continue;
    }
    const [keep, ...extra] = had;
    for (const shift of extra) statements.push(db.prepare(`DELETE FROM staff_shifts WHERE id = ?`).bind(shift.id));
    if (!keep) {
      statements.push(db.prepare(`INSERT INTO staff_shifts (staff_id, starts_at, ends_at, kind, created_by) VALUES (?, ?, ?, ?, ?)`)
        .bind(entry.staffId, wanted.starts, wanted.ends, wanted.kind, by));
      saved++;
    } else if (keep.starts_at !== wanted.starts || keep.ends_at !== wanted.ends || keep.kind !== wanted.kind) {
      statements.push(db.prepare(`UPDATE staff_shifts SET starts_at = ?, ends_at = ?, kind = ? WHERE id = ?`)
        .bind(wanted.starts, wanted.ends, wanted.kind, keep.id));
      saved++;
    }
  }
  for (let i = 0; i < statements.length; i += 50) await db.batch(statements.slice(i, i + 50));
  return { saved, cleared };
}

/** Fill the empty days of a week from the same days of another week. Days already filled are left alone. */
export async function copyWeek(db: any, fromWeek: string, toWeek: string, by: string): Promise<number> {
  const source = await weekRota(db, fromWeek);
  const target = await weekRota(db, toWeek);
  const targetRow = new Map(target.rows.map(row => [row.staff.id, row]));
  const entries: RotaEntry[] = [];
  for (const row of source.rows) {
    row.cells.forEach((cell, day) => {
      if (!cell || cell.kind !== 'shift' || targetRow.get(row.staff.id)?.cells[day]) return;
      entries.push({ staffId: row.staff.id, date: target.days[day], start: cell.start, end: cell.end });
    });
  }
  return (await saveWeekRota(db, target.monday, entries, by)).saved;
}

// ---- Hours worked ----

export interface TimeEntry {
  id: number;
  staff_id: number;
  date: string;              // UK date clocked in
  clock_in_at: string;
  clock_out_at: string | null;
  hours: number;
  in_location: string | null;
  out_location: string | null;
  in_distance_m: number | null;
  out_method: string | null;
  note: string | null;
  edited_by: string | null;
  shift_starts_at: string | null;
  shift_ends_at: string | null;
  /** Things for the manager to look at before the hours go to payroll. */
  flags: string[];
}

export interface TimeRow {
  staff: StaffRecord;
  entries: TimeEntry[];
  workedHours: number;
  rotaHours: number;
  holidayDays: number;
  flagged: number;
}

function flagsFor(entry: Omit<TimeEntry, 'flags'>): string[] {
  const flags: string[] = [];
  if (!entry.clock_out_at) flags.push('Not clocked out');
  if (entry.in_location === 'out-of-range') flags.push(`Clocked in away from the club${entry.in_distance_m != null ? ` (${entry.in_distance_m.toLocaleString('en-GB')} m)` : ''}`);
  if (entry.in_location === 'no-location') flags.push('Clocked in with no location');
  if (entry.out_location === 'out-of-range') flags.push('Clocked out away from the club');
  if (entry.out_method === 'earlier' || entry.out_method === 'later' || entry.out_method === 'on-time') flags.push('Finish time entered afterwards');
  if (entry.clock_out_at && entry.hours > 12) flags.push('More than 12 hours');
  return flags;
}

/** Everyone's clockings, rota hours and holidays between two UK dates, inclusive. */
export async function timesheet(db: any, fromDate: string, toDate: string): Promise<TimeRow[]> {
  const from = ukToUtc(fromDate, '00:00').toISOString();
  const to = ukToUtc(addDays(toDate, 1), '00:00').toISOString();
  const [staff, clockings, shifts] = await Promise.all([
    listStaff(db, { includeInactive: true }),
    db.prepare(
      `SELECT c.id, c.staff_id, c.clock_in_at, c.clock_out_at, c.in_location, c.out_location, c.in_distance_m, c.out_method,
              c.note, c.edited_by, s.starts_at AS shift_starts_at, s.ends_at AS shift_ends_at
       FROM staff_clockings c LEFT JOIN staff_shifts s ON s.id = c.shift_id
       WHERE c.clock_in_at >= ? AND c.clock_in_at < ? ORDER BY c.clock_in_at`
    ).bind(from, to).all(),
    db.prepare(`SELECT staff_id, starts_at, ends_at, kind FROM staff_shifts WHERE starts_at >= ? AND starts_at < ?`).bind(from, to).all(),
  ]);

  const rows = new Map<number, TimeRow>();
  for (const person of staff) rows.set(person.id, { staff: person, entries: [], workedHours: 0, rotaHours: 0, holidayDays: 0, flagged: 0 });
  for (const c of (clockings.results || []) as any[]) {
    const row = rows.get(c.staff_id);
    if (!row) continue;
    const base = { ...c, date: ukParts(c.clock_in_at).date, hours: c.clock_out_at ? hoursBetween(c.clock_in_at, c.clock_out_at) : 0 };
    const entry: TimeEntry = { ...base, flags: flagsFor(base) };
    row.entries.push(entry);
    row.workedHours += entry.hours;
    if (entry.flags.length) row.flagged++;
  }
  for (const shift of (shifts.results || []) as any[]) {
    const row = rows.get(shift.staff_id);
    if (!row) continue;
    if (shift.kind === 'holiday') row.holidayDays++;
    else row.rotaHours += hoursBetween(shift.starts_at, shift.ends_at);
  }
  // People with nothing in the period are left out, unless they are current staff
  return [...rows.values()].filter(row => row.staff.active || row.entries.length || row.rotaHours || row.holidayDays);
}

export async function currentlyIn(db: any): Promise<{ first_name: string; surname: string; clock_in_at: string; in_location: string | null }[]> {
  const result = await db.prepare(
    `SELECT s.first_name, s.surname, c.clock_in_at, c.in_location
     FROM staff_clockings c JOIN staff s ON s.id = c.staff_id WHERE c.clock_out_at IS NULL ORDER BY c.clock_in_at`
  ).all();
  return (result.results || []) as any[];
}

// ---- Pay periods ----

export interface PayPeriod { id: number; from_date: string; to_date: string; sent_at: string; sent_by: string; total_hours: number | null }

export async function listPeriods(db: any): Promise<PayPeriod[]> {
  const result = await db.prepare(
    `SELECT id, from_date, to_date, sent_at, sent_by, total_hours FROM staff_pay_periods ORDER BY from_date DESC LIMIT 36`
  ).all();
  return (result.results || []) as PayPeriod[];
}

/** The pay period, if any, that already covers a date. Its hours are closed to changes. */
export async function periodCovering(db: any, fromDate: string, toDate: string = fromDate): Promise<PayPeriod | null> {
  return await db.prepare(
    `SELECT id, from_date, to_date, sent_at, sent_by, total_hours FROM staff_pay_periods WHERE from_date <= ? AND to_date >= ? LIMIT 1`
  ).bind(toDate, fromDate).first() as PayPeriod | null;
}

/** A manager's correction to a clocking. Refused once the period has gone to payroll. */
export async function editClocking(
  db: any,
  id: number,
  input: { date?: unknown; in?: unknown; out?: unknown; note?: unknown },
  by: string
): Promise<void> {
  const clocking = await db.prepare(`SELECT id, clock_in_at FROM staff_clockings WHERE id = ?`).bind(id).first() as { id: number; clock_in_at: string } | null;
  if (!clocking) throw new StaffAdminError('That clocking no longer exists.');
  const date = isDate(input.date) ? input.date : ukParts(clocking.clock_in_at).date;
  if (!isTime(input.in)) throw new StaffAdminError('Enter the time they started.');
  const outTime = text(input.out);
  if (outTime !== null && !isTime(outTime)) throw new StaffAdminError('The finish time is not a time.');

  for (const day of new Set([date, ukParts(clocking.clock_in_at).date])) {
    const locked = await periodCovering(db, day);
    if (locked) throw new StaffAdminError(`The hours for ${locked.from_date} to ${locked.to_date} have gone to payroll and can no longer be changed.`);
  }

  const startsAt = ukToUtc(date, input.in);
  // A finish at or before the start is the next day (a late shift)
  const endsAt = outTime === null ? null : ukToUtc(outTime > input.in ? date : addDays(date, 1), outTime);
  await db.prepare(
    `UPDATE staff_clockings SET clock_in_at = ?, clock_out_at = ?, out_method = CASE WHEN ? IS NULL THEN out_method ELSE 'manager' END,
       note = ?, edited_by = ?, edited_at = ? WHERE id = ?`
  ).bind(startsAt.toISOString(), endsAt?.toISOString() ?? null, endsAt?.toISOString() ?? null, text(input.note), by, new Date().toISOString(), id).run();
}

/** Add a clocking for someone who did not use the app. */
export async function addClocking(db: any, input: { staffId: unknown; date: unknown; in: unknown; out: unknown; note?: unknown }, by: string): Promise<void> {
  const staffId = Number(input.staffId);
  if (!Number.isInteger(staffId) || staffId <= 0) throw new StaffAdminError('Choose who the hours are for.');
  if (!isDate(input.date) || !isTime(input.in) || !isTime(input.out)) throw new StaffAdminError('Enter the date, start time and finish time.');
  const locked = await periodCovering(db, input.date);
  if (locked) throw new StaffAdminError(`The hours for ${locked.from_date} to ${locked.to_date} have gone to payroll and can no longer be changed.`);
  const startsAt = ukToUtc(input.date, input.in);
  const endsAt = ukToUtc(input.out > input.in ? input.date : addDays(input.date, 1), input.out);
  const now = new Date().toISOString();
  await db.prepare(
    `INSERT INTO staff_clockings (staff_id, clock_in_at, clock_out_at, out_method, note, edited_by, edited_at, created_at)
     VALUES (?, ?, ?, 'manager', ?, ?, ?, ?)`
  ).bind(staffId, startsAt.toISOString(), endsAt.toISOString(), text(input.note) || 'Entered by the manager', by, now, now).run();
}

// ---- The hours sheet for the payroll bureau ----

export interface SheetLine {
  payrollRef: string;
  name: string;
  department: string;
  hours: number;
  holidayDays: number;
  /** Only filled when the reader may see pay. */
  rate: number | null;
  basis: string | null;
  notes: string;
}

export interface Sheet { from: string; to: string; lines: SheetLine[]; totalHours: number; problems: string[] }

/** Hours and holidays per person on the payroll for a period. Self-employed people are not on it. */
export async function payrollSheet(db: any, fromDate: string, toDate: string, options: { withPay: boolean }): Promise<Sheet> {
  if (!isDate(fromDate) || !isDate(toDate) || toDate < fromDate) throw new StaffAdminError('Choose the first and last day of the pay period.');
  const rows = await timesheet(db, fromDate, toDate);
  const rates = options.withPay ? await ratesOn(db, toDate) : new Map<number, PayRate>();
  const problems: string[] = [];
  const lines: SheetLine[] = [];
  for (const row of rows) {
    if (row.staff.employment !== 'payroll') continue;
    const name = `${row.staff.first_name} ${row.staff.surname}`.trim();
    const open = row.entries.filter(e => !e.clock_out_at).length;
    if (open) problems.push(`${name} has ${open} clocking${open > 1 ? 's' : ''} with no finish time.`);
    if (!row.entries.length && !row.holidayDays) continue;
    const rate = rates.get(row.staff.id);
    lines.push({
      payrollRef: row.staff.payroll_ref || '',
      name,
      department: row.staff.department || '',
      hours: Math.round(row.workedHours * 100) / 100,
      holidayDays: row.holidayDays,
      rate: rate ? (rate.pay_basis === 'hourly' ? rate.hourly_rate : rate.annual_salary) : null,
      basis: rate ? rate.pay_basis : null,
      notes: row.flagged ? `${row.flagged} entr${row.flagged > 1 ? 'ies' : 'y'} flagged` : '',
    });
  }
  lines.sort((a, b) => a.department.localeCompare(b.department) || a.name.localeCompare(b.name));
  return { from: fromDate, to: toDate, lines, totalHours: Math.round(lines.reduce((sum, l) => sum + l.hours, 0) * 100) / 100, problems };
}

const csvCell = (value: unknown) => {
  const s = String(value ?? '');
  // A leading =, +, - or @ would be run as a formula by a spreadsheet
  const safe = /^[=+\-@]/.test(s) && Number.isNaN(Number(s)) ? `'${s}` : s;
  return /[",\r\n]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
};

export function sheetCsv(sheet: Sheet, options: { withPay: boolean }): string {
  const head = ['Payroll ref', 'Name', 'Department', 'Hours worked', 'Holiday days', ...(options.withPay ? ['Pay basis', 'Rate'] : []), 'Notes'];
  const lines = sheet.lines.map(l => [
    l.payrollRef, l.name, l.department, l.hours.toFixed(2), l.holidayDays,
    ...(options.withPay ? [l.basis || '', l.rate ?? ''] : []), l.notes,
  ]);
  return [
    [`Alnmouth Village Golf Club: hours for ${sheet.from} to ${sheet.to}`],
    head,
    ...lines,
    ['', 'Total', '', sheet.totalHours.toFixed(2)],
  ].map(row => row.map(csvCell).join(',')).join('\r\n') + '\r\n';
}

/**
 * Record that a period's hours have gone to payroll. From then on its clockings
 * are closed, and neither this period nor one overlapping it can be sent again.
 */
export async function closePeriod(db: any, fromDate: string, toDate: string, by: string, now: Date = new Date()): Promise<PayPeriod> {
  const sheet = await payrollSheet(db, fromDate, toDate, { withPay: false });
  if (sheet.problems.length) throw new StaffAdminError(`Sort these out first: ${sheet.problems.join(' ')}`);
  const overlap = await periodCovering(db, fromDate, toDate);
  if (overlap) throw new StaffAdminError(`Hours for ${overlap.from_date} to ${overlap.to_date} have already gone to payroll. A period cannot be sent twice.`);
  if (toDate >= ukParts(now).date) throw new StaffAdminError('A pay period can only be closed once its last day is over.');
  await db.prepare(
    `INSERT INTO staff_pay_periods (from_date, to_date, sent_at, sent_by, total_hours, sheet) VALUES (?, ?, ?, ?, ?, ?)`
  ).bind(fromDate, toDate, now.toISOString(), by, sheet.totalHours, sheetCsv(sheet, { withPay: false })).run();
  return (await periodCovering(db, fromDate, toDate))!;
}

// ---- Where "at the club" is ----

export async function listSites(db: any) {
  return ((await db.prepare(`SELECT id, name, lat, lng, radius_m FROM staff_sites ORDER BY id`).all()).results || []) as
    { id: number; name: string; lat: number; lng: number; radius_m: number }[];
}

export async function saveSite(db: any, input: Record<string, unknown>, id?: number | null): Promise<void> {
  const name = text(input.name);
  const lat = Number(input.lat), lng = Number(input.lng), radius = Number(input.radius_m || 150);
  if (!name) throw new StaffAdminError('Give the place a name, such as Clubhouse.');
  if (!Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180 || (lat === 0 && lng === 0)) {
    throw new StaffAdminError('The location is not valid. Use the button to take it from this device while standing at the club.');
  }
  if (!Number.isFinite(radius) || radius < 30 || radius > 2000) throw new StaffAdminError('The distance must be between 30 and 2,000 metres.');
  if (id) await db.prepare(`UPDATE staff_sites SET name = ?, lat = ?, lng = ?, radius_m = ? WHERE id = ?`).bind(name, lat, lng, Math.round(radius), id).run();
  else await db.prepare(`INSERT INTO staff_sites (name, lat, lng, radius_m) VALUES (?, ?, ?, ?)`).bind(name, lat, lng, Math.round(radius)).run();
}

export async function removeSite(db: any, id: number): Promise<void> {
  await db.prepare(`DELETE FROM staff_sites WHERE id = ?`).bind(id).run();
}
