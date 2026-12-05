// The CRM side of staff time: records, pay rates, rota, hours and the payroll sheet.
import { describe, it, expect, beforeEach } from 'vitest';
import Database from 'better-sqlite3';
import { fakeD1 } from './helpers/fake-d1';
import { staffDatabase } from './helpers/staff-db';
import {
  StaffAdminError, addClocking, closePeriod, copyWeek, currentPayMonth, currentlyIn, editClocking, holidayPay, listPeriods, listStaff, payMonth,
  payrollSheet, ratesOn, resetDevices, saveHolidayPay, saveSite, saveStaff, saveWeekRota, setRate, sheetCsv, sheetHtml, timesheet, weekRota,
} from '../src/lib/staff/admin';
import { payCutoff } from '../src/lib/staff/time';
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

  it('builds the wages information sheet: everyone on the payroll, with pay only for those allowed to see it', async () => {
    await setRate(db, jess, { effective_from: '2026-04-01', pay_basis: 'hourly', hourly_rate: '12.21' }, BY);
    await addClocking(db, { staffId: cleaner, date: '2026-12-01', in: '06:00', out: '08:00' }, BY);
    const idle = await saveStaff(db, { first_name: 'Zed', surname: 'Zero', department: 'Bar' });
    await saveStaff(db, { first_name: 'Gone', surname: 'Away', department: 'Bar', active: '0' });
    await setRate(db, idle, { effective_from: '2026-04-01', pay_basis: 'hourly', hourly_rate: '10' }, BY);

    // Someone who worked no hours is still on it; the self-employed cleaner and a leaver are not
    const plain = await payrollSheet(db, '2026-11-30', '2026-12-06', { withPay: false, month: '2026-12' });
    expect(plain.lines.map(l => l.name)).toEqual(['Jess Jones', 'Zed Zero', 'Sam Smith']);
    expect(plain.lines[0]).toMatchObject({ department: 'Bar', hours: 11.9, holidayDays: 1, flagged: 1, rate: null, basis: null, holidayPence: 0 });
    expect(plain.lines[1]).toMatchObject({ hours: 0 });
    expect(plain.problems).toEqual(['Sam Smith has 1 clocking with no finish time.']);
    expect(plain.totalHours).toBe(11.9);
    const plainCsv = sheetCsv(plain);
    expect(plainCsv.split('\r\n').slice(0, 3)).toEqual([
      'Alnmouth Village Golf Club,Wages information for December 2026',
      'Hours worked from Monday 30 November 2026 to Sunday 6 December 2026',
      'Name,Department,Hours worked',
    ]);
    expect(plainCsv).toContain('Jess Jones,Bar,11.9\r\n');
    expect(plainCsv).not.toContain('12.21');

    // With pay: the rate, the month's holiday pay, and the salaried after the hourly
    await saveHolidayPay(db, '2026-12', [{ staffId: jess, amount: '120' }, { staffId: idle, amount: '60.50' }], BY);
    const missing = await payrollSheet(db, '2026-11-30', '2026-12-06', { withPay: true, month: '2026-12' });
    expect(missing.problems).toContain('Sam Smith has no pay rate. Set one on the People page.');
    await setRate(db, sam, { effective_from: '2026-04-01', pay_basis: 'salaried', annual_salary: '30000' }, BY);
    const withPay = await payrollSheet(db, '2026-11-30', '2026-12-06', { withPay: true, month: '2026-12' });
    expect(withPay.lines.map(l => [l.name, l.basis, l.rate, l.holidayPence])).toEqual([
      ['Jess Jones', 'hourly', 12.21, 12000], ['Zed Zero', 'hourly', 10, 6050], ['Sam Smith', 'salaried', 30000, 0],
    ]);
    const csv = sheetCsv(withPay);
    expect(csv.split('\r\n')[2]).toBe('Name,Pay per hour,Hours worked,Holiday Pay');
    expect(csv).toContain('Jess Jones,12.21,11.9,Plus £120 of Holiday Pay\r\n');
    expect(csv).toContain('Zed Zero,10.00,0,Plus £60.50 of Holiday Pay\r\n');
    expect(csv).toContain('Sam Smith,"£30,000 per annum",Salary,\r\n');

    const html = sheetHtml(withPay);
    expect(html).toContain('<span>Alnmouth Village Golf Club</span><span>Wages information for December 2026</span>');
    expect(html).toContain('<tr><th scope="row">Jess Jones</th><td class="num">12.21</td><td class="num">11.9</td><td>Plus £120 of Holiday Pay</td></tr>');
    expect(html).toContain('<td class="num">Per annum</td>');
    expect(html).toContain('<tr><th scope="row">Sam Smith</th><td class="num">£30,000</td><td>Salary</td><td></td></tr>');
    await expect(payrollSheet(db, '2026-12-06', '2026-11-30', { withPay: false })).rejects.toThrow('first and last day');
  });

  it('splits a person\'s hours when their rate changes part way through the period', async () => {
    await setRate(db, jess, { effective_from: '2026-04-01', pay_basis: 'hourly', hourly_rate: '12.21' }, BY);
    await setRate(db, jess, { effective_from: '2026-12-02', pay_basis: 'hourly', hourly_rate: '12.71' }, BY);
    await saveHolidayPay(db, '2026-12', [{ staffId: jess, amount: '50' }], BY);
    const sheet = await payrollSheet(db, '2026-11-30', '2026-12-06', { withPay: true, month: '2026-12' });
    expect(sheet.lines.filter(l => l.staffId === jess).map(l => [l.span, l.rate, l.hours, l.holidayPence, l.holidayDays])).toEqual([
      ['to 1 Dec', 12.21, 6.4, 0, 0], ['from 2 Dec', 12.71, 5.5, 5000, 1],
    ]);
    expect(sheetCsv(sheet)).toContain('Jess Jones (to 1 Dec),12.21,6.4,\r\nJess Jones (from 2 Dec),12.71,5.5,Plus £50 of Holiday Pay\r\n');
  });

  it('will not let a name that looks like a formula run in a spreadsheet, or as markup on the printed sheet', async () => {
    await saveStaff(db, { first_name: '=HYPERLINK("http://x")', surname: '<b>Y</b>', department: 'Bar' });
    const id = (raw.prepare(`SELECT id FROM staff WHERE surname = '<b>Y</b>'`).get() as any).id;
    clock(id, '2026-11-30T10:00:00.000Z', '2026-11-30T11:00:00.000Z');
    const sheet = await payrollSheet(db, '2026-11-30', '2026-12-06', { withPay: false });
    expect(sheetCsv(sheet)).toContain(`"'=HYPERLINK(""http://x"") <b>Y</b>"`);
    expect(sheetHtml(sheet)).toContain('=HYPERLINK(&quot;http://x&quot;) &lt;b&gt;Y&lt;/b&gt;');
    expect(sheetHtml(sheet)).not.toContain('<b>Y</b>');
  });

  it('keeps holiday pay as an amount per person per month, for payroll staff only', async () => {
    await saveHolidayPay(db, '2026-12', [{ staffId: jess, amount: '£1,000' }, { staffId: sam, amount: '' }], BY);
    expect([...(await holidayPay(db, '2026-12'))]).toEqual([[jess, 100000]]);
    expect((await holidayPay(db, '2026-11')).size).toBe(0);
    await saveHolidayPay(db, '2026-12', [{ staffId: jess, amount: '250' }], BY);     // replaced, not added to
    expect([...(await holidayPay(db, '2026-12'))]).toEqual([[jess, 25000]]);
    await saveHolidayPay(db, '2026-12', [{ staffId: jess, amount: '0' }], BY);
    expect((await holidayPay(db, '2026-12')).size).toBe(0);
    await expect(saveHolidayPay(db, '2026-12', [{ staffId: jess, amount: 'lots' }], BY)).rejects.toThrow('Jess\'s holiday pay must be a number');
    await expect(saveHolidayPay(db, '2026-12', [{ staffId: cleaner, amount: '50' }], BY)).rejects.toThrow('on the payroll');
  });

  it('closes a pay month once, then holds its hours and holiday pay fixed', async () => {
    const now = new Date('2026-12-10T10:00:00Z');
    const close = (month: string, from: string, to: string, by = BY) => closePeriod(db, month, from, to, by, now);
    await setRate(db, jess, { effective_from: '2026-04-01', pay_basis: 'hourly', hourly_rate: '12.21' }, BY);
    await expect(close('2026-12', '2026-11-30', '2026-12-06')).rejects.toThrow('Sam Smith has 1 clocking with no finish time');
    const open = raw.prepare(`SELECT id FROM staff_clockings WHERE clock_out_at IS NULL`).get() as any;
    await editClocking(db, open.id, { in: '08:00', out: '16:30' }, BY);
    await expect(close('2026-12', '2026-11-30', '2026-12-06')).rejects.toThrow('Sam Smith has no pay rate');
    await setRate(db, sam, { effective_from: '2026-04-01', pay_basis: 'hourly', hourly_rate: '14' }, BY);
    await saveHolidayPay(db, '2026-12', [{ staffId: jess, amount: '120' }], BY);

    await expect(close('2026-12', '2026-11-30', '2026-12-10')).rejects.toThrow('once its last day is over');
    const period = await close('2026-12', '2026-11-30', '2026-12-06', 'treasurer@example.org');
    expect(period).toMatchObject({ pay_month: '2026-12', from_date: '2026-11-30', to_date: '2026-12-06', sent_by: 'treasurer@example.org', total_hours: 20.4 });
    // What was sent is kept, as sent
    const kept = (raw.prepare(`SELECT sheet FROM staff_pay_periods`).get() as any).sheet;
    expect(kept).toContain('Sam Smith,14.00,8.5,');
    expect(kept).toContain('Jess Jones,12.21,11.9,Plus £120 of Holiday Pay');
    expect(await listPeriods(db)).toHaveLength(1);

    // Not the same month twice, whatever the dates, and not an overlapping period under another month
    await expect(close('2026-12', '2026-11-30', '2026-12-06')).rejects.toThrow('December 2026 has already gone to payroll. A month cannot be sent twice.');
    await expect(close('2026-12', '2026-12-07', '2026-12-08')).rejects.toThrow('A month cannot be sent twice');
    await expect(close('2027-01', '2026-12-05', '2026-12-09')).rejects.toThrow('A period cannot be sent twice');
    // Its hours can no longer be changed or added to
    await expect(editClocking(db, open.id, { in: '08:00', out: '18:00' }, BY)).rejects.toThrow('gone to payroll');
    await expect(addClocking(db, { staffId: jess, date: '2026-12-01', in: '10:00', out: '12:00' }, BY)).rejects.toThrow('gone to payroll');
    // nor can a clocking be moved into it from outside, nor its holiday pay changed
    const later = clock(jess, '2026-12-08T10:00:00.000Z', '2026-12-08T12:00:00.000Z');
    await expect(editClocking(db, later, { date: '2026-12-01', in: '10:00', out: '12:00' }, BY)).rejects.toThrow('gone to payroll');
    await expect(saveHolidayPay(db, '2026-12', [{ staffId: jess, amount: '500' }], BY)).rejects.toThrow('Its holiday pay can no longer be changed');
  });
});

describe('pay months', () => {
  it('ends a month\'s hours on the Sunday that finishes its third working week', () => {
    expect(payCutoff('2027-02')).toBe('2027-02-21');   // the 1st is a Monday
    expect(payCutoff('2026-12')).toBe('2026-12-20');   // a Tuesday: the week of the 1st is the first
    expect(payCutoff('2026-10')).toBe('2026-10-18');   // a Thursday
    expect(payCutoff('2027-01')).toBe('2027-01-17');   // a Friday still counts
    expect(payCutoff('2026-08')).toBe('2026-08-23');   // a Saturday: the first working week starts on the 3rd
    expect(payCutoff('2026-11')).toBe('2026-11-22');   // a Sunday: it starts on the 2nd
  });

  it('runs each month from the day after the last one ended', async () => {
    expect(await payMonth(db, '2026-11')).toEqual({ month: '2026-11', from: '2026-10-19', to: '2026-11-22', closed: null });
    expect(await payMonth(db, '2026-12')).toEqual({ month: '2026-12', from: '2026-11-23', to: '2026-12-20', closed: null });
    await expect(payMonth(db, 'December')).rejects.toThrow('Choose the pay month');

    // November went to payroll two days early: it keeps those dates, and December picks up from them
    await setRate(db, jess, { effective_from: '2026-04-01', pay_basis: 'hourly', hourly_rate: '12.21' }, BY);
    await setRate(db, sam, { effective_from: '2026-04-01', pay_basis: 'hourly', hourly_rate: '14' }, BY);
    await closePeriod(db, '2026-11', '2026-10-19', '2026-11-20', BY, new Date('2026-11-23T09:00:00Z'));
    expect(await payMonth(db, '2026-11')).toMatchObject({ from: '2026-10-19', to: '2026-11-20', closed: { pay_month: '2026-11' } });
    expect(await payMonth(db, '2026-12')).toMatchObject({ from: '2026-11-21', to: '2026-12-20', closed: null });
  });

  it('knows which month is being worked now', () => {
    expect(currentPayMonth('2026-12-05')).toBe('2026-12');
    expect(currentPayMonth('2026-12-20')).toBe('2026-12');
    expect(currentPayMonth('2026-12-21')).toBe('2027-01');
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
