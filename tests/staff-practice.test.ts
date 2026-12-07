// Practice: staff made from a wages statement, made-up shifts, the month sent,
// the statement the bureau would send back (as a real PDF, read back by the
// real reader), and the payments recorded in the pretend Sage. Everyone here
// is made up.
import { describe, it, expect, beforeEach } from 'vitest';
import { fakeD1 } from './helpers/fake-d1';
import { practiceDatabase, staffDatabase } from './helpers/staff-db';
import { ALAN, HOLLY, JEMIMA, statementItems } from './helpers/fake-statement';
import { closePeriod, listStaff, payMonth, payrollSheet, saveStaff } from '../src/lib/staff/admin';
import {
  assertPractice, createPracticeStaff, lastFriday, parsePracticePeople, periodWeeks, practiceCounts, practiceSage, practiceStaffFrom,
  pretendDeductions, pretendStatement, pretendStatementPdf, resetPractice, simulateShifts, staffDatabases, taxPeriod,
} from '../src/lib/staff/practice';
import { importStatement, parseWagesStatement, readPdfItems, reviewStatement, suggestStaff } from '../src/lib/staff/statement';
import { checkMonthInSage, loadFigures, recordInSage } from '../src/lib/staff/wages';

const BY = 'manager@example.org';
const NOW = new Date('2026-12-07T10:00:00Z');
const NOVEMBER = { from: '2026-10-19', to: '2026-11-22' };
let db: any;

beforeEach(() => { db = fakeD1(practiceDatabase()); });

const statement = () => parseWagesStatement(statementItems({ people: [JEMIMA, HOLLY, ALAN] }));
const setUp = async () => createPracticeStaff(db, practiceStaffFrom(statement()), ['Bar', 'Kitchen', 'Greens'], BY, '2026');

describe('the switch', () => {
  const cookies = (value?: string) => ({ get: (name: string) => (name === 'avgc_staff_practice' && value ? { value } : undefined) });
  it('uses the practice database only when practice is on and the database is there', () => {
    const env = { DB: 'real', PRACTICE_DB: 'practice' };
    expect(staffDatabases({ runtime: { env } }, cookies('1'))).toMatchObject({ db: 'practice', main: 'real', practice: true });
    expect(staffDatabases({ runtime: { env } }, cookies())).toMatchObject({ db: 'real', practice: false });
    expect(staffDatabases({ runtime: { env: { DB: 'real' } } }, cookies('1'))).toMatchObject({ db: 'real', practice: false, available: false });
  });

  it('refuses practice-only work on the real database', async () => {
    const real = fakeD1(staffDatabase());
    await expect(assertPractice(real)).rejects.toThrow('only be done in the practice');
    await expect(resetPractice(real)).rejects.toThrow('only be done in the practice');
    await expect(simulateShifts(real, '2026-11-02', '2026-11-08', BY, NOW)).rejects.toThrow('only be done in the practice');
  });
});

describe('staff from a wages statement', () => {
  it('takes names, numbers, rates and usual hours a week from the statement', () => {
    expect(periodWeeks('2026-11')).toBe(5);   // 19 October to 22 November
    expect(practiceStaffFrom(statement())).toEqual([
      { number: '09990001', printed: 'MISS JEMIMA ROSE LANE', first_name: 'Jemima', surname: 'Lane', basis: 'hourly', rate: 12.5, salary: null, weeklyHours: 20 },
      { number: '09990002', printed: 'MISS HOLLY BAKER', first_name: 'Holly', surname: 'Baker', basis: 'hourly', rate: 12, salary: null, weeklyHours: 8 },
      { number: '09990003', printed: 'MR ALAN JOHN MARSH', first_name: 'Alan', surname: 'Marsh', basis: 'salaried', rate: null, salary: 30000, weeklyHours: null },
    ]);
  });

  it('puts them on the practice staff list once, with a department each', async () => {
    await expect(createPracticeStaff(db, practiceStaffFrom(statement()), ['Bar', '', 'Greens'], BY, '2026')).rejects.toThrow('Choose a department for Holly Baker');
    expect(await setUp()).toEqual({ added: 3, already: 0 });
    expect(await setUp()).toEqual({ added: 0, already: 3 });
    const staff = await listStaff(db);
    expect(staff.map(s => [s.first_name, s.department, s.payroll_ref, s.contracted_hours])).toEqual([
      ['Jemima', 'Bar', '09990001', 20], ['Alan', 'Greens', '09990003', null], ['Holly', 'Kitchen', '09990002', 8],
    ]);
  });

  it('checks the list that comes back from the page', () => {
    const people = practiceStaffFrom(statement());
    expect(parsePracticePeople(JSON.stringify(people))).toEqual(people);
    expect(() => parsePracticePeople('[{"number":"1"}]')).toThrow('read again');
    expect(() => parsePracticePeople('nonsense')).toThrow('read again');
  });
});

describe('made-up shifts', () => {
  it('gives the hourly staff their usual hours on their department\'s days, clocked in at the club', async () => {
    await setUp();
    const made = await simulateShifts(db, NOVEMBER.from, NOVEMBER.to, BY, NOW);
    expect(made).toMatchObject({ people: 2, skipped: [] });
    // Five weeks of 20 and 8 hours, give or take a few minutes a shift
    expect(Math.abs(made.hours - 140)).toBeLessThan(made.shifts * 0.25);
    const sheet = await payrollSheet(db, NOVEMBER.from, NOVEMBER.to, { withPay: true, month: '2026-11' });
    expect(sheet.problems).toEqual([]);
    expect(sheet.lines.find(l => l.name === 'Jemima Lane')!.hours).toBeCloseTo(100, -1);
    const flags = await db.prepare(`SELECT COUNT(*) AS n FROM staff_clockings WHERE in_location <> 'ok' OR shift_id IS NULL`).first();
    expect(flags.n).toBe(0);
  });

  it('leaves alone anyone with clock-ins of their own in those days, so pressing twice changes nothing', async () => {
    await setUp();
    const first = await simulateShifts(db, '2026-11-02', '2026-11-08', BY, NOW);
    const again = await simulateShifts(db, '2026-11-02', '2026-11-08', BY, NOW);
    expect(again).toEqual({ people: 0, shifts: 0, hours: 0, skipped: ['Jemima Lane', 'Holly Baker'] });
    expect((await practiceCounts(db)).clockings).toBe(first.shifts);
  });

  it('only makes up days that are over, and not in a month that has gone to payroll', async () => {
    await setUp();
    await expect(simulateShifts(db, '2026-12-01', '2026-12-07', BY, NOW)).rejects.toThrow('up to yesterday');
    await simulateShifts(db, NOVEMBER.from, NOVEMBER.to, BY, NOW);
    await closePeriod(db, '2026-11', NOVEMBER.from, NOVEMBER.to, BY, NOW);
    await expect(simulateShifts(db, '2026-11-16', '2026-11-29', BY, NOW)).rejects.toThrow('gone to payroll');
  });
});

describe('the statement the bureau would send back', () => {
  it('works out rough deductions for a month', () => {
    expect(pretendDeductions(135000)).toEqual({ tax: 6040, employeeNi: 2416, employerNi: 13995, employeePension: 4150, employerPension: 2490, net: 122394 });
    expect(pretendDeductions(50000)).toEqual({ tax: 0, employeeNi: 0, employerNi: 1245, employeePension: 0, employerPension: 0, net: 50000 });
    expect(lastFriday('2026-11')).toBe('2026-11-27');
    expect([taxPeriod('2026-04'), taxPeriod('2026-11'), taxPeriod('2027-03')]).toEqual([1, 8, 12]);
  });

  it('is only made once the month has gone to payroll', async () => {
    await setUp();
    await expect(pretendStatement(db, '2026-11')).rejects.toThrow('not gone to payroll');
  });

  it('goes all the way round: sheet sent, statement back as a PDF, read, taken in, recorded in the pretend Sage once', async () => {
    await setUp();
    await simulateShifts(db, NOVEMBER.from, NOVEMBER.to, BY, NOW);
    await closePeriod(db, '2026-11', NOVEMBER.from, NOVEMBER.to, BY, NOW);

    const pretend = await pretendStatement(db, '2026-11');
    expect(pretend).toMatchObject({ month: '2026-11', payDate: '2026-11-27', period: 8 });
    expect(pretend.people.map(p => p.number)).toEqual(['09990001', '09990002', '09990003']);
    expect(pretend.people[2].lines).toEqual([{ label: 'Salary', rate: null, hours: null, pence: 250000 }]);

    // Written as a PDF and read back by the same reader the bureau's statements go through
    const bytes = await pretendStatementPdf(pretend, 'EXAMPLE GOLF CLUB LTD');
    const read = parseWagesStatement(await readPdfItems(bytes));
    expect(read.payDate).toBe('2026-11-27');
    expect(read.people.map(p => [p.number, p.gross, p.net, p.notes])).toEqual(pretend.people.map(p => [p.number, p.gross, p.net, []]));
    expect(read.people[0].lines[0]).toMatchObject({ label: 'Hours Rate 1', rate: 1250 });

    // Matched by the bureau's numbers; the comparison with the sheet finds nothing
    const review = await reviewStatement(db, read);
    expect(review.notes).toEqual([]);
    const { suggested } = await suggestStaff(db, review.rows);
    expect(suggested.every(Boolean)).toBe(true);
    await importStatement(db, review, suggested.map(String), BY);
    expect((await loadFigures(db, '2026-11')).size).toBe(3);

    // Recorded in the pretend Sage, once only, and read back under the right headings
    const sage = practiceSage(db);
    const paid = await recordInSage(db, sage, '2026-11', 'pay', { date: '2026-11-27' }, BY, NOW);
    expect(paid.created).toHaveLength(3);
    expect(paid.failed).toEqual([]);
    await expect(recordInSage(db, sage, '2026-11', 'pay', { date: '2026-11-27' }, BY, NOW)).rejects.toThrow('cannot be recorded twice');
    const hmrc = await recordInSage(db, sage, '2026-11', 'hmrc', { date: '2026-12-19' }, BY, NOW);
    expect(hmrc.created).toHaveLength(1);
    const held = await checkMonthInSage(db, sage.reader, '2026-11');
    expect(held.rows.map(r => r.verdict)).toEqual(['ok', 'ok', 'ok']);
    expect(held.byHeading.reduce((sum, h) => sum + h.pence, 0)).toBe(read.totals.net);
  });
});

describe('starting again', () => {
  it('clears the people, hours, figures and pretend Sage, and keeps the headings and the club location', async () => {
    await setUp();
    await db.prepare(`INSERT INTO staff_sites (name, lat, lng, radius_m) VALUES ('Here', 55.4, -1.6, 150)`).run();
    await simulateShifts(db, '2026-11-02', '2026-11-08', BY, NOW);
    await resetPractice(db);
    expect(await practiceCounts(db)).toEqual({ staff: 0, clockings: 0, periods: 0, figures: 0, sagePayments: 0 });
    expect((await db.prepare(`SELECT COUNT(*) AS n FROM staff_sites`).first()).n).toBe(1);
    expect((await db.prepare(`SELECT COUNT(*) AS n FROM staff_wage_headings`).first()).n).toBe(5);
    expect(await saveStaff(db, { first_name: 'New' })).toBeGreaterThan(0);
    expect((await payMonth(db, '2026-11')).closed).toBeNull();
  });
});
