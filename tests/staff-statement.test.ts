// The payroll bureau's wages statement: read by position, checked against its
// own totals, matched to the staff list and taken in as the month's figures.
import { describe, it, expect, beforeEach } from 'vitest';
import Database from 'better-sqlite3';
import { fakeD1 } from './helpers/fake-d1';
import { staffDatabase } from './helpers/staff-db';
import { fakeSage } from './helpers/fake-sage';
import { ALAN, HOLLY, JEMIMA, statementItems, type FakePerson } from './helpers/fake-statement';
import { addClocking, closePeriod, saveHolidayPay, saveStaff, setRate } from '../src/lib/staff/admin';
import { importStatement, matchStatementName, parseReview, parseWagesStatement, reviewStatement, suggestStaff } from '../src/lib/staff/statement';
import { loadFigures, monthPlan, recordInSage, saveFigures, saveMode, toPence } from '../src/lib/staff/wages';

let raw: Database.Database;
let db: any;
let jemima: number, holly: number, alan: number, karen: number;
const BY = 'manager@example.org';
const NOW = new Date('2026-11-26T10:00:00Z');

beforeEach(async () => {
  raw = staffDatabase();
  db = fakeD1(raw);
  jemima = await saveStaff(db, { first_name: 'Jem', surname: 'Lane', department: 'Bar' });
  holly = await saveStaff(db, { first_name: 'Holly', surname: 'Baker', department: 'Bar' });
  alan = await saveStaff(db, { first_name: 'Alan', surname: 'Marsh', department: 'Greens' });
  karen = await saveStaff(db, { first_name: 'Karen', surname: 'Hart', department: 'Cleaning', employment: 'self-employed' });
});

const november = (people: FakePerson[] = [JEMIMA, HOLLY, ALAN]) => parseWagesStatement(statementItems({ people }));
const review = async (people?: FakePerson[]) => reviewStatement(db, november(people));

describe('reading the statement', () => {
  it('reads each person\'s figures from the columns, over more than one page', () => {
    const statement = parseWagesStatement(statementItems({ people: [JEMIMA, HOLLY, ALAN], perPage: 2 }));
    expect(statement.payDate).toBe('2026-11-27');
    expect(statement.month).toBe('2026-11');
    expect(statement.people.map(p => [p.number, p.name])).toEqual([
      ['09990001', 'MISS JEMIMA ROSE LANE'], ['09990002', 'MISS HOLLY BAKER'], ['09990003', 'MR ALAN JOHN MARSH'],
    ]);
    // Net pay; tax and both lots of National Insurance; both lots of pension
    expect(statement.people[0]).toMatchObject({ gross: 135000, net: 116000, hmrc: 25000, pension: 5250, notes: [] });
    expect(statement.people[0].lines).toEqual([
      { label: 'Hours Rate 1', rate: 1250, units: 100, gross: 125000, adjust: 0 },
      { label: 'Holiday Pay', rate: null, units: 100, gross: 10000, adjust: 0 },
    ]);
    expect(statement.totals).toEqual({ gross: 433000, net: 360000, hmrc: 99000, pension: 22750 });
    // What the three payments come to is the gross pay and the employer's contributions
    for (const p of statement.people) expect(p.net + p.hmrc + p.pension).toBe(p.gross + p.employerNi + p.employerPension);
  });

  it('copes with an empty cell and a tax refund, and counts a student loan as paid to HMRC', () => {
    const [, refund, loan] = november().people;
    expect(refund).toMatchObject({ net: 54000, tax: -6000, hmrc: -4000, pension: 0, notes: [] });
    expect(loan).toMatchObject({ net: 190000, loans: 5000, hmrc: 78000, pension: 17500, notes: [] });
    expect(loan.lines[1]).toEqual({ label: 'Student Loan', rate: null, units: 50, gross: 0, adjust: 5000 });
  });

  it('says when something came off the pay that is not in the figures', () => {
    const [person] = november([{ ...ALAN, lines: [...ALAN.lines, ['Attachment Order', 80, 'adjust']], net: 1820 }]).people;
    expect(person.hmrc).toBe(78000);
    expect(person.notes).toEqual(['£80.00 was taken off the pay that is not tax, National Insurance, pension or a student loan (Attachment Order). It is not in these figures.']);
  });

  it('takes nothing from a statement that does not add up or is not one', () => {
    expect(() => parseWagesStatement(statementItems({ people: [JEMIMA, HOLLY], overall: { net: 1800 } })))
      .toThrow('the people on it add up to £1,700.00 of net pay but its own total is £1,800.00');
    expect(() => november([{ ...JEMIMA, totalNi: 150 }])).toThrow('the National Insurance for MISS JEMIMA ROSE LANE does not add up');
    expect(() => parseWagesStatement(statementItems({ people: [JEMIMA], overall: null }))).toThrow('Overall Totals row was not found');
    expect(() => parseWagesStatement([{ page: 1, x: 20, right: 90, y: 700, text: 'Invoice 1234' }, { page: 1, x: 300, right: 330, y: 650, text: '120.00' }]))
      .toThrow('That is not a Company Wages Statement');
    expect(() => parseWagesStatement([])).toThrow('That is not a Company Wages Statement');
  });
});

describe('whose row it is', () => {
  const P = (id: number, first_name: string, surname: string) => ({ id, first_name, surname });

  it('matches the printed name to the staff list', () => {
    const staff = [P(1, 'Jem', 'Lane'), P(2, 'Anna', 'Lane'), P(3, 'Dan', 'Walker'), P(4, 'Rose', 'Macdonald-Lane'), P(5, 'B', 'Hill')];
    expect(matchStatementName('MISS JEMIMA ROSE LANE', staff)?.id).toBe(1);      // a longer form of the first name
    expect(matchStatementName('MR DANIEL JAMES WALKER', staff)?.id).toBe(3);
    expect(matchStatementName('MS ROSE MACDONALD- LANE', staff)?.id).toBe(4);     // not Anna or Jem Lane
    expect(matchStatementName('MRS BETH HILL', staff)?.id).toBe(5);               // an initial on the staff list
    expect(matchStatementName('MR JAMES WALKER', staff)).toBeNull();              // James is not Dan
    expect(matchStatementName('MISS ZOE STONE', staff)).toBeNull();
  });

  it('prefers the first name in full, and gives no answer when two people fit', () => {
    expect(matchStatementName('MR SAMUEL LEE HART', [P(1, 'Sam', 'Hart'), P(2, 'Lee', 'Hart')])?.id).toBe(2);   // known by a middle name
    expect(matchStatementName('MISS JEMIMA LANE', [P(1, 'Jem', 'Lane'), P(2, 'Jemima', 'Lane')])?.id).toBe(2);
    expect(matchStatementName('MISS JEMIMA LANE', [P(1, 'Jem', 'Lane'), P(2, 'Jemi', 'Lane')])).toBeNull();
  });

  it('suggests people on the payroll by name, and by the bureau\'s number once it is known', async () => {
    const first = await suggestStaff(db, (await review()).rows);
    expect(first.suggested).toEqual([jemima, holly, alan]);
    expect(first.staff.map(s => s.id)).not.toContain(karen);   // self-employed: never on the statement

    // Jem is now Mrs Stone on the statement; the number still finds her
    await importStatement(db, await review(), [jemima, holly, alan], BY, NOW);
    const married = await suggestStaff(db, (await review([{ ...JEMIMA, name: 'MRS JEMIMA ROSE STONE' }, HOLLY, ALAN])).rows);
    expect(married.suggested).toEqual([jemima, holly, alan]);
    // A new starter with no match is left for the reader to place
    const starter = await suggestStaff(db, (await review([JEMIMA, { ...HOLLY, number: '09990009', name: 'MR ZED ZERO' }])).rows);
    expect(starter.suggested).toEqual([jemima, null]);
  });
});

describe('taking the figures in', () => {
  it('makes the statement the month\'s figures, under each person\'s heading', async () => {
    await importStatement(db, await review(), [jemima, holly, alan], BY, NOW);
    const figures = await loadFigures(db, '2026-11');
    expect(figures.get(jemima)).toMatchObject({ net_pence: 116000, tax_pence: 25000, pension_pence: 5250, nominal_code: 7000 });
    expect(figures.get(holly)).toMatchObject({ net_pence: 54000, tax_pence: -4000, pension_pence: 0, nominal_code: 7000 });
    expect(figures.get(alan)).toMatchObject({ net_pence: 190000, tax_pence: 78000, pension_pence: 17500, nominal_code: 7010 });

    const plan = await monthPlan(db, '2026-11');
    expect(plan.totals).toMatchObject({ net: 360000, tax: 99000, pension: 22750 });
    expect(plan.dues[0].lines).toEqual([{ nominal_code: 7000, pence: 21000 }, { nominal_code: 7010, pence: 78000 }]);
    expect(raw.prepare(`SELECT payroll_number, staff_id FROM staff_payroll_numbers ORDER BY payroll_number`).all())
      .toEqual([{ payroll_number: '09990001', staff_id: jemima }, { payroll_number: '09990002', staff_id: holly }, { payroll_number: '09990003', staff_id: alan }]);
    const log = raw.prepare(`SELECT user_email, action, details FROM audit_log`).get() as any;
    expect(log).toMatchObject({ user_email: BY, action: 'wages_statement_taken_in' });
    expect(JSON.parse(log.details)).toEqual({ month: '2026-11', pay_date: '2026-11-27', people: 3, net: 360000, hmrc: 99000, pension: 22750 });
  });

  it('needs everyone on the statement placed, each as a different person on the payroll', async () => {
    const read = await review();
    await expect(importStatement(db, read, [jemima, '', alan], BY, NOW)).rejects.toThrow('Choose who MISS HOLLY BAKER is on the staff list');
    await expect(importStatement(db, read, [jemima, karen, alan], BY, NOW)).rejects.toThrow('Choose who MISS HOLLY BAKER is');
    await expect(importStatement(db, read, [jemima, jemima, alan], BY, NOW)).rejects.toThrow('Jem Lane is chosen for both MISS JEMIMA ROSE LANE and MISS HOLLY BAKER');
    expect((await loadFigures(db, '2026-11')).size).toBe(0);
  });

  it('clears figures typed for someone who is not on the statement, and can be taken in again', async () => {
    await saveFigures(db, '2026-11', [{ staffId: holly, net: '500', tax: '10', pension: '0' }, { staffId: alan, net: '1', tax: '1', pension: '1' }], BY, NOW);
    await importStatement(db, await review([JEMIMA, ALAN]), [jemima, alan], BY, NOW);
    await importStatement(db, await review([JEMIMA, ALAN]), [jemima, alan], BY, NOW);
    const figures = await loadFigures(db, '2026-11');
    expect([...figures.keys()].sort()).toEqual([jemima, alan].sort());
    expect(figures.get(alan)!.net_pence).toBe(190000);
  });

  it('changes nothing that is already recorded in Sage', async () => {
    await importStatement(db, await review(), [jemima, holly, alan], BY, NOW);
    await saveMode(db, 'live');
    await recordInSage(db, fakeSage(), '2026-11', 'pay', { date: '2026-11-27' }, BY, NOW);
    const corrected = await review([{ ...JEMIMA, net: 1150, tax: 130 }, HOLLY, ALAN]);
    await expect(importStatement(db, corrected, [jemima, holly, alan], BY, NOW)).rejects.toThrow('already in Sage, so the net pay can no longer be changed');
    expect((await loadFigures(db, '2026-11')).get(jemima)!.net_pence).toBe(116000);
  });

  it('takes the statement back from the page only if it is whole', async () => {
    const read = await review();
    expect(parseReview(JSON.stringify(read))).toEqual(read);
    for (const bad of ['', 'not json', '{}', JSON.stringify({ ...read, month: 'November' }), JSON.stringify({ ...read, rows: [] }),
      JSON.stringify({ ...read, rows: [{ ...read.rows[0], net: '1160.00' }] }), JSON.stringify({ ...read, rows: [{ ...read.rows[0], net: -5 }] })]) {
      expect(() => parseReview(bad)).toThrow('has to be read again');
    }
  });

  it('shares the HMRC payment among the other headings when one heading is owed tax back', async () => {
    // Holly is the only one under Club house Wages, and is due a refund
    await importStatement(db, await review([HOLLY, ALAN]), [holly, alan], BY, NOW);
    const hmrc = (await monthPlan(db, '2026-11')).dues[0];
    expect(hmrc.pence).toBe(74000);
    expect(hmrc.lines).toEqual([{ nominal_code: 7010, pence: 74000 }]);
  });

  it('takes a minus only where it is asked for', () => {
    expect(toPence('-63.15', 'Tax', true)).toBe(-6315);
    expect(toPence('1,304.16', 'Tax', true)).toBe(130416);
    expect(() => toPence('-63.15', 'Net pay')).toThrow('Net pay must be an amount');
  });
});

describe('against the sheet that was sent to payroll', () => {
  it('describes what was paid, and says nothing more when the month did not go from here', async () => {
    const read = await review();
    expect(read.rows.map(row => row.paid)).toEqual(['100 hours at £12.50, Holiday Pay £100.00', '40 hours at £12.00', 'Salary £2,500.00, Student Loan £50.00']);
    expect(read.rows.flatMap(row => row.notes)).toEqual([]);
    expect(read.notes).toEqual([]);
  });

  it('points out hours, rates and holiday pay that differ from what was sent', async () => {
    const zed = await saveStaff(db, { first_name: 'Zed', surname: 'Zero', department: 'Kitchen' });
    await setRate(db, jemima, { effective_from: '2026-04-01', pay_basis: 'hourly', hourly_rate: '12.50' }, BY);
    await setRate(db, holly, { effective_from: '2026-04-01', pay_basis: 'hourly', hourly_rate: '11.50' }, BY);
    await setRate(db, alan, { effective_from: '2026-04-01', pay_basis: 'salaried', annual_salary: '30000' }, BY);
    await setRate(db, zed, { effective_from: '2026-04-01', pay_basis: 'hourly', hourly_rate: '12' }, BY);
    // Sent: Jem 10 hours with £100 holiday pay, Holly 8 hours, Zed 5 hours
    await addClocking(db, { staffId: jemima, date: '2026-11-02', in: '08:00', out: '18:00' }, BY);
    await addClocking(db, { staffId: holly, date: '2026-11-03', in: '09:00', out: '17:00' }, BY);
    await addClocking(db, { staffId: zed, date: '2026-11-04', in: '09:00', out: '14:00' }, BY);
    await saveHolidayPay(db, '2026-11', [{ staffId: jemima, amount: '100' }, { staffId: holly, amount: '40' }], BY);
    await closePeriod(db, '2026-11', '2026-10-19', '2026-11-22', BY, new Date('2026-11-23T09:00:00Z'));

    const same = { ...JEMIMA, lines: [['Hours Rate 1', 12.5, 10, 125], ['Holiday Pay', 100]] as FakePerson['lines'], gross: 225, tax: 0, employeeNi: 0, employerNi: 0, employeePension: 0, employerPension: 0, net: 225 };
    const read = await review([same, HOLLY, ALAN]);
    expect(read.rows[0].notes).toEqual([]);
    expect(read.rows[1].notes).toEqual([
      'Paid for 40 hours; the sheet sent to payroll said 8.',
      'Paid at £12.00 an hour; the sheet said £11.50.',
      'Holiday pay of £0.00; the sheet said £40.00.',
    ]);
    expect(read.rows[2].notes).toEqual([]);   // salaried: no hours to compare
    expect(read.notes).toEqual(['Zed Zero is on the sheet sent to payroll (5 hours) but not on the statement.']);
  });
});
