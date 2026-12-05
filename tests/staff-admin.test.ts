// The CRM side of staff time: records, pay rates, rota, hours and the payroll sheet.
import { describe, it, expect, beforeEach } from 'vitest';
import Database from 'better-sqlite3';
import { fakeD1 } from './helpers/fake-d1';
import { staffDatabase } from './helpers/staff-db';
import {
  StaffAdminError, addClocking, closePeriod, copyWeek, currentlyIn, editClocking, listPeriods, listStaff, payrollSheet,
  ratesOn, resetDevices, saveSite, saveStaff, saveWeekRota, setRate, sheetCsv, timesheet, weekRota,
} from '../src/lib/staff/admin';
import { adminHasCapability, CAPABILITIES } from '../src/lib/permissions';

let raw: Database.Database;
let db: any;
let jess: number, sam: number, cleaner: number;
const BY = 'manager@example.org';

beforeEach(async () => {
  raw = staffDatabase();
  db = fakeD1(raw);
  jess = await saveStaff(db, { first_name: 'Jess', surname: 'Jones', email: 'Jess@Example.org', department: 'Bar', role: 'Bar Staff', payroll_ref: 'E014', contracted_hours: '16', holiday_days: '12.5' });
  sam = await saveStaff(db, { first_name: 'Sam', surname: 'Smith', department: 'Kitchen', role: 'Chef', payroll_ref: 'E009' });
  cleaner = await saveStaff(db, { first_name: 'Chris', surname: 'Clean', department: 'Cleaning', employment: 'self-employed' });
});

const clock = (staffId: number, inAt: string, outAt: string | null, extra: Record<string, unknown> = {}) => {
  const row = { staff_id: staffId, clock_in_at: inAt, clock_out_at: outAt, in_location: 'ok', out_location: outAt ? 'ok' : null, out_method: outAt ? 'now' : null, ...extra };
  return Number(raw.prepare(`INSERT INTO staff_clockings (${Object.keys(row).join(', ')}) VALUES (${Object.keys(row).map(() => '?').join(', ')})`).run(...Object.values(row)).lastInsertRowid);
};

describe('staff records', () => {
  it('stores a person, lower-cases the email and gives them a calendar token', async () => {
    const [first] = await listStaff(db);
    expect(first).toMatchObject({ first_name: 'Jess', email: 'jess@example.org', department: 'Bar', employment: 'payroll', contracted_hours: 16, holiday_days: 12.5, active: 1 });
    expect((raw.prepare(`SELECT calendar_token FROM staff WHERE id = ?`).get(jess) as any).calendar_token).toMatch(/^[0-9a-f]{48}$/);
  });

  it('allows people with no email, but not two people with the same one', async () => {
    expect((await listStaff(db)).filter(s => s.email === null)).toHaveLength(2);
    await expect(saveStaff(db, { first_name: 'Other', email: 'jess@example.org' })).rejects.toThrow('already has that email');
    await expect(saveStaff(db, { first_name: '', email: 'x@example.org' })).rejects.toThrow(StaffAdminError);
    await expect(saveStaff(db, { first_name: 'X', department: 'Marketing' })).rejects.toThrow('department');
    await expect(saveStaff(db, { first_name: 'X', holiday_days: 'lots' })).rejects.toThrow('Holiday entitlement must be a number');
  });

  it('updates a person and hides leavers from the working lists', async () => {
    await saveStaff(db, { first_name: 'Jess', surname: 'Jones-Brown', email: 'jess@example.org', department: 'Bar', active: '0', leave_date: '2026-12-31' }, jess);
    expect((await listStaff(db)).map(s => s.first_name)).toEqual(['Chris', 'Sam']);
    expect((await listStaff(db, { includeInactive: true })).find(s => s.id === jess)).toMatchObject({ surname: 'Jones-Brown', active: 0, leave_date: '2026-12-31' });
  });

  it('forgets a person\'s phones on request', async () => {
    raw.prepare(`INSERT INTO staff_devices (staff_id, token_hash, status, created_at) VALUES (?, 'h1', 'active', 'x'), (?, 'h2', 'pending', 'x')`).run(jess, jess);
    await resetDevices(db, jess);
    expect(raw.prepare(`SELECT COUNT(*) AS n FROM staff_devices`).get()).toEqual({ n: 0 });
  });
});

describe('pay rates', () => {
  it('keeps a dated history and returns the rate in force on a day', async () => {
    await setRate(db, jess, { effective_from: '2026-04-01', pay_basis: 'hourly', hourly_rate: '12.21' }, BY);
    await setRate(db, jess, { effective_from: '2027-04-01', pay_basis: 'hourly', hourly_rate: '£12.80' }, BY);
    await setRate(db, sam, { effective_from: '2026-01-01', pay_basis: 'salaried', annual_salary: '30,000' }, BY);

    expect((await ratesOn(db, '2026-12-05')).get(jess)).toMatchObject({ hourly_rate: 12.21, pay_basis: 'hourly' });
    expect((await ratesOn(db, '2027-04-01')).get(jess)).toMatchObject({ hourly_rate: 12.8 });
    expect((await ratesOn(db, '2026-03-31')).get(jess)).toBeUndefined();
    expect((await ratesOn(db, '2026-12-05')).get(sam)).toMatchObject({ annual_salary: 30000, hourly_rate: null });

    // Correcting a rate entered for the same date replaces it
    await setRate(db, jess, { effective_from: '2026-04-01', pay_basis: 'hourly', hourly_rate: '12.30' }, BY);
    expect((await ratesOn(db, '2026-12-05')).get(jess)?.hourly_rate).toBe(12.3);
    await expect(setRate(db, jess, { effective_from: '2026-04-01', pay_basis: 'hourly' }, BY)).rejects.toThrow('hourly rate');
    await expect(setRate(db, jess, { pay_basis: 'hourly', hourly_rate: 12 }, BY)).rejects.toThrow('when the rate starts');
  });

  it('is behind a capability held by the manager, secretary and treasurer only', async () => {
    for (const email of ['manager@alnmouthvillage.golf', 'Secretary@AlnmouthVillage.golf', 'treasurer@alnmouthvillage.golf']) {
      expect(await adminHasCapability(db, email, CAPABILITIES.STAFF_PAY)).toBe(true);
    }
    expect(await adminHasCapability(db, 'steve.lockley@alnmouthvillage.golf', CAPABILITIES.STAFF_PAY)).toBe(false);
    expect(await adminHasCapability(db, undefined as any, CAPABILITIES.STAFF_PAY)).toBe(false);
  });
});

describe('the rota', () => {
  const WEEK = '2026-12-07';

  it('saves a week of shifts and holidays and reads it back as a grid', async () => {
    const result = await saveWeekRota(db, WEEK, [
      { staffId: jess, date: '2026-12-07', start: '09:45', end: '16:00' },
      { staffId: jess, date: '2026-12-09', start: '16:00', end: '21:00' },
      { staffId: jess, date: '2026-12-11', holiday: true },
      { staffId: sam, date: '2026-12-12', start: '18:00', end: '01:00' },      // runs past midnight
    ], BY);
    expect(result).toEqual({ saved: 4, cleared: 0 });

    const week = await weekRota(db, '2026-12-10');
    expect(week.monday).toBe(WEEK);
    expect(week.days).toEqual(['2026-12-07', '2026-12-08', '2026-12-09', '2026-12-10', '2026-12-11', '2026-12-12', '2026-12-13']);
    const row = (id: number) => week.rows.find(r => r.staff.id === id)!;
    expect(row(jess).cells.map(c => c && (c.kind === 'holiday' ? 'H' : `${c.start}-${c.end}`))).toEqual(['09:45-16:00', null, '16:00-21:00', null, 'H', null, null]);
    expect(row(jess).hours).toBe(11.25);
    expect(row(sam).cells[5]).toMatchObject({ start: '18:00', end: '01:00', hours: 7 });
    expect(week.hoursByDay).toEqual([6.25, 0, 5, 0, 0, 7, 0]);
    expect(week.totalHours).toBe(18.25);
    expect(raw.prepare(`SELECT ends_at FROM staff_shifts WHERE staff_id = ?`).get(sam)).toEqual({ ends_at: '2026-12-13T01:00:00.000Z' });
  });

  it('stores UK times correctly in summer', async () => {
    await saveWeekRota(db, '2026-07-13', [{ staffId: jess, date: '2026-07-14', start: '09:45', end: '16:00' }], BY);
    expect(raw.prepare(`SELECT starts_at, ends_at FROM staff_shifts`).get()).toEqual({ starts_at: '2026-07-14T08:45:00.000Z', ends_at: '2026-07-14T15:00:00.000Z' });
    expect((await weekRota(db, '2026-07-13')).rows.find(r => r.staff.id === jess)!.cells[1]).toMatchObject({ start: '09:45', end: '16:00' });
  });

  it('changes a shift in place, so the calendar entry and any clocking follow it', async () => {
    await saveWeekRota(db, WEEK, [{ staffId: jess, date: '2026-12-07', start: '09:45', end: '16:00' }], BY);
    const before = raw.prepare(`SELECT id FROM staff_shifts`).get() as any;
    const changed = await saveWeekRota(db, WEEK, [
      { staffId: jess, date: '2026-12-07', start: '11:00', end: '17:00' },
      { staffId: jess, date: '2026-12-08', start: '', end: '' },
    ], BY);
    expect(changed).toEqual({ saved: 1, cleared: 0 });
    expect(raw.prepare(`SELECT id, starts_at FROM staff_shifts`).all()).toEqual([{ id: before.id, starts_at: '2026-12-07T11:00:00.000Z' }]);
    // Saving the same thing again writes nothing
    expect(await saveWeekRota(db, WEEK, [{ staffId: jess, date: '2026-12-07', start: '11:00', end: '17:00' }], BY)).toEqual({ saved: 0, cleared: 0 });
    // Emptying the cell removes the shift
    expect(await saveWeekRota(db, WEEK, [{ staffId: jess, date: '2026-12-07' }], BY)).toEqual({ saved: 0, cleared: 1 });
    expect(raw.prepare(`SELECT COUNT(*) AS n FROM staff_shifts`).get()).toEqual({ n: 0 });
  });

  it('refuses half a shift, or a day outside the week', async () => {
    await expect(saveWeekRota(db, WEEK, [{ staffId: jess, date: '2026-12-07', start: '09:45' }], BY)).rejects.toThrow('both a start and a finish');
    await expect(saveWeekRota(db, WEEK, [{ staffId: jess, date: '2026-12-07', start: '09:45', end: '09:45' }], BY)).rejects.toThrow('same time');
    await expect(saveWeekRota(db, WEEK, [{ staffId: jess, date: '2026-12-14', start: '09:45', end: '16:00' }], BY)).rejects.toThrow('not in the week');
  });

  it('copies last week into the empty days of this one', async () => {
    await saveWeekRota(db, '2026-11-30', [
      { staffId: jess, date: '2026-11-30', start: '09:45', end: '16:00' },
      { staffId: jess, date: '2026-12-02', start: '16:00', end: '21:00' },
      { staffId: jess, date: '2026-12-04', holiday: true },
      { staffId: sam, date: '2026-12-01', start: '08:00', end: '16:30' },
    ], BY);
    await saveWeekRota(db, WEEK, [{ staffId: jess, date: '2026-12-07', start: '12:00', end: '18:00' }], BY);

    expect(await copyWeek(db, '2026-11-30', WEEK, BY)).toBe(2);   // Monday is already filled; the holiday is not copied
    const week = await weekRota(db, WEEK);
    const cells = (id: number) => week.rows.find(r => r.staff.id === id)!.cells.map(c => c && `${c.start}-${c.end}`);
    expect(cells(jess)).toEqual(['12:00-18:00', null, '16:00-21:00', null, null, null, null]);
    expect(cells(sam)).toEqual([null, '08:00-16:30', null, null, null, null, null]);
  });
});

describe('hours worked', () => {
  beforeEach(async () => {
    await saveWeekRota(db, '2026-11-30', [
      { staffId: jess, date: '2026-11-30', start: '09:45', end: '16:00' },
      { staffId: jess, date: '2026-12-02', start: '16:00', end: '21:00' },
      { staffId: jess, date: '2026-12-04', holiday: true },
    ], BY);
    const shift = raw.prepare(`SELECT id FROM staff_shifts ORDER BY starts_at LIMIT 1`).get() as any;
    clock(jess, '2026-11-30T09:41:00.000Z', '2026-11-30T16:05:00.000Z', { shift_id: shift.id });
    clock(jess, '2026-12-02T16:00:00.000Z', '2026-12-02T21:30:00.000Z', { in_location: 'out-of-range', in_distance_m: 4200, out_method: 'later' });
    clock(sam, '2026-12-03T08:00:00.000Z', null);
  });

  it('lists each person\'s clockings against the rota, with what needs a look', async () => {
    const rows = await timesheet(db, '2026-11-30', '2026-12-06');
    const row = (id: number) => rows.find(r => r.staff.id === id)!;
    expect(row(jess)).toMatchObject({ rotaHours: 11.25, holidayDays: 1, flagged: 1 });
    expect(row(jess).workedHours).toBeCloseTo(6.4 + 5.5, 5);
    expect(row(jess).entries[0]).toMatchObject({ date: '2026-11-30', flags: [], shift_ends_at: '2026-11-30T16:00:00.000Z' });
    expect(row(jess).entries[1].flags).toEqual(['Clocked in away from the club (4,200 m)', 'Finish time entered afterwards']);
    expect(row(sam).entries[0].flags).toEqual(['Not clocked out']);
    expect(row(cleaner)).toMatchObject({ entries: [], workedHours: 0 });
    expect(await currentlyIn(db)).toEqual([{ first_name: 'Sam', surname: 'Smith', clock_in_at: '2026-12-03T08:00:00.000Z', in_location: 'ok' }]);
  });

  it('lets the manager correct a clocking, and add one for someone who did not use the app', async () => {
    const open = raw.prepare(`SELECT id FROM staff_clockings WHERE clock_out_at IS NULL`).get() as any;
    await editClocking(db, open.id, { in: '08:00', out: '16:30', note: 'Forgot to clock out' }, BY);
    expect(raw.prepare(`SELECT clock_in_at, clock_out_at, out_method, note, edited_by FROM staff_clockings WHERE id = ?`).get(open.id))
      .toEqual({ clock_in_at: '2026-12-03T08:00:00.000Z', clock_out_at: '2026-12-03T16:30:00.000Z', out_method: 'manager', note: 'Forgot to clock out', edited_by: BY });
    await expect(editClocking(db, open.id, { in: 'early', out: '16:30' }, BY)).rejects.toThrow('time they started');

    await addClocking(db, { staffId: cleaner, date: '2026-12-05', in: '22:00', out: '00:30' }, BY);
    const added = raw.prepare(`SELECT clock_in_at, clock_out_at, out_method FROM staff_clockings WHERE staff_id = ?`).get(cleaner);
    expect(added).toEqual({ clock_in_at: '2026-12-05T22:00:00.000Z', clock_out_at: '2026-12-06T00:30:00.000Z', out_method: 'manager' });
  });

  it('builds the payroll sheet: payroll staff only, with pay only for those allowed to see it', async () => {
    await setRate(db, jess, { effective_from: '2026-04-01', pay_basis: 'hourly', hourly_rate: '12.21' }, BY);
    await addClocking(db, { staffId: cleaner, date: '2026-12-01', in: '06:00', out: '08:00' }, BY);

    const plain = await payrollSheet(db, '2026-11-30', '2026-12-06', { withPay: false });
    expect(plain.lines.map(l => l.name)).toEqual(['Jess Jones', 'Sam Smith']);      // the self-employed cleaner is not on it
    expect(plain.lines[0]).toMatchObject({ payrollRef: 'E014', department: 'Bar', hours: 11.9, holidayDays: 1, rate: null, notes: '1 entry flagged' });
    expect(plain.problems).toEqual(['Sam Smith has 1 clocking with no finish time.']);
    expect(plain.totalHours).toBe(11.9);

    const csv = sheetCsv(plain, { withPay: false });
    expect(csv.split('\r\n')[1]).toBe('Payroll ref,Name,Department,Hours worked,Holiday days,Notes');
    expect(csv).toContain('E014,Jess Jones,Bar,11.90,1,1 entry flagged\r\n');
    expect(csv).not.toContain('12.21');

    const withPay = await payrollSheet(db, '2026-11-30', '2026-12-06', { withPay: true });
    expect(withPay.lines[0]).toMatchObject({ rate: 12.21, basis: 'hourly' });
    expect(sheetCsv(withPay, { withPay: true })).toContain('E014,Jess Jones,Bar,11.90,1,hourly,12.21,1 entry flagged');
    await expect(payrollSheet(db, '2026-12-06', '2026-11-30', { withPay: false })).rejects.toThrow('first and last day');
  });

  it('will not let a name that looks like a formula run in a spreadsheet', async () => {
    await saveStaff(db, { first_name: '=HYPERLINK("http://x")', surname: 'Y', department: 'Bar' });
    const id = (raw.prepare(`SELECT id FROM staff WHERE surname = 'Y'`).get() as any).id;
    clock(id, '2026-11-30T10:00:00.000Z', '2026-11-30T11:00:00.000Z');
    const sheet = await payrollSheet(db, '2026-11-30', '2026-12-06', { withPay: false });
    expect(sheetCsv(sheet, { withPay: false })).toContain(`"'=HYPERLINK(""http://x"") Y"`);
  });

  it('closes a pay period once, then holds its hours fixed', async () => {
    const now = new Date('2026-12-10T10:00:00Z');
    await expect(closePeriod(db, '2026-11-30', '2026-12-06', BY, now)).rejects.toThrow('Sam Smith has 1 clocking with no finish time');
    const open = raw.prepare(`SELECT id FROM staff_clockings WHERE clock_out_at IS NULL`).get() as any;
    await editClocking(db, open.id, { in: '08:00', out: '16:30' }, BY);

    await expect(closePeriod(db, '2026-11-30', '2026-12-10', BY, now)).rejects.toThrow('once its last day is over');
    const period = await closePeriod(db, '2026-11-30', '2026-12-06', 'treasurer@example.org', now);
    expect(period).toMatchObject({ from_date: '2026-11-30', to_date: '2026-12-06', sent_by: 'treasurer@example.org', total_hours: 20.4 });
    expect((raw.prepare(`SELECT sheet FROM staff_pay_periods`).get() as any).sheet).toContain('Sam Smith,Kitchen,8.50');
    expect(await listPeriods(db)).toHaveLength(1);

    // Not twice, and not an overlapping period either
    await expect(closePeriod(db, '2026-11-30', '2026-12-06', BY, now)).rejects.toThrow('cannot be sent twice');
    await expect(closePeriod(db, '2026-12-05', '2026-12-09', BY, now)).rejects.toThrow('cannot be sent twice');
    // Its hours can no longer be changed or added to
    await expect(editClocking(db, open.id, { in: '08:00', out: '18:00' }, BY)).rejects.toThrow('gone to payroll');
    await expect(addClocking(db, { staffId: jess, date: '2026-12-01', in: '10:00', out: '12:00' }, BY)).rejects.toThrow('gone to payroll');
    // nor can a clocking be moved into it from outside
    const later = clock(jess, '2026-12-08T10:00:00.000Z', '2026-12-08T12:00:00.000Z');
    await expect(editClocking(db, later, { date: '2026-12-01', in: '10:00', out: '12:00' }, BY)).rejects.toThrow('gone to payroll');
  });
});

describe('where the club is', () => {
  it('saves a place and rejects nonsense', async () => {
    await saveSite(db, { name: 'Clubhouse', lat: '55.39', lng: '-1.61', radius_m: '150' });
    expect(raw.prepare(`SELECT name, lat, lng, radius_m FROM staff_sites`).get()).toEqual({ name: 'Clubhouse', lat: 55.39, lng: -1.61, radius_m: 150 });
    await expect(saveSite(db, { name: 'Nowhere', lat: '0', lng: '0' })).rejects.toThrow('not valid');
    await expect(saveSite(db, { name: 'Wide', lat: '55.39', lng: '-1.61', radius_m: '50000' })).rejects.toThrow('between 30 and 2,000');
    await expect(saveSite(db, { name: '', lat: '55.39', lng: '-1.61' })).rejects.toThrow('name');
  });
});
