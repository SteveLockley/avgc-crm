// Wages in Sage: headings by department, matching bank payments to people,
// checking what Sage holds, and recording a month once only.
import { describe, it, expect, beforeEach } from 'vitest';
import Database from 'better-sqlite3';
import { fakeD1 } from './helpers/fake-d1';
import { staffDatabase } from './helpers/staff-db';
import { fakeSage, sagePayment } from './helpers/fake-sage';
import { StaffAdminError, listStaff, saveStaff } from '../src/lib/staff/admin';
import {
  addAdvance, checkMonthInSage, checkSagePayments, loadHeadings, loadMode, matchPayee, monthBounds, monthLabel, monthPlan,
  normaliseSagePayment, payReference, recordInSage, removeAdvance, saveFigures, saveMode, shiftMonth, splitProRata, toPence,
} from '../src/lib/staff/wages';

let raw: Database.Database;
let db: any;
let holly: number, dan: number, abby: number, jess: number, adam: number, karen: number;
const BY = 'manager@example.org';
const NOW = new Date('2026-11-27T10:00:00Z');

beforeEach(async () => {
  raw = staffDatabase();
  db = fakeD1(raw);
  holly = await saveStaff(db, { first_name: 'Holly', surname: 'Baker', department: 'Bar' });
  dan = await saveStaff(db, { first_name: 'Dan', surname: 'Walker', department: 'Kitchen', bank_names: 'D J WALKER' });
  abby = await saveStaff(db, { first_name: 'Anna', surname: 'Lane', department: 'Bar', bank_names: 'ANNA MACDONALD LANE' });
  jess = await saveStaff(db, { first_name: 'Jemima', surname: 'Lane', department: 'Bar', bank_names: 'Jemima llane, JEMIMA LANE' });
  adam = await saveStaff(db, { first_name: 'Alan', surname: 'Marsh', department: 'Greens' });
  karen = await saveStaff(db, { first_name: 'Karen', surname: 'Hart', department: 'Cleaning', employment: 'self-employed', bank_names: 'KM HART' });
});

const staff = () => listStaff(db, { includeInactive: true });
const figures = (rows: [number, string, string, string][], month = '2026-11') =>
  saveFigures(db, month, rows.map(([staffId, net, tax, pension]) => ({ staffId, net, tax, pension })), BY, NOW);
const november = () => figures([
  [holly, '1250.40', '410.20', '95.00'],
  [dan, '2400.75', '900.46', '210.35'],
  [adam, '2100.50', '800.10', '150.25'],
]);
const payments = () => raw.prepare(`SELECT * FROM staff_wage_payments ORDER BY id`).all() as any[];

describe('money and months', () => {
  it('reads amounts as pence and refuses anything that is not money', () => {
    expect(toPence('1,304.16')).toBe(130416);
    expect(toPence('£400')).toBe(40000);
    expect(toPence('0.5')).toBe(50);
    expect(toPence('')).toBe(0);
    for (const bad of ['-5', '12.345', 'lots', '1.2.3']) expect(() => toPence(bad, 'Net pay')).toThrow('Net pay must be an amount');
  });

  it('knows a month\'s first and last day and the months either side', () => {
    expect(monthBounds('2026-02')).toEqual({ from: '2026-02-01', to: '2026-02-28' });
    expect(monthBounds('2028-02').to).toBe('2028-02-29');
    expect(shiftMonth('2026-12', 1)).toBe('2027-01');
    expect(shiftMonth('2026-01', -1)).toBe('2025-12');
    expect(monthLabel('2026-11')).toBe('Nov 26');
    expect(monthLabel('2026-11', 'long')).toBe('November 2026');
  });

  it('shares an amount between headings to the penny', () => {
    const weights = [{ nominal_code: 7000, pence: 131066 }, { nominal_code: 7010, pence: 80010 }];
    const split = splitProRata(200000, weights);
    expect(split.reduce((sum, line) => sum + line.pence, 0)).toBe(200000);
    expect(split).toEqual([{ nominal_code: 7000, pence: 124188 }, { nominal_code: 7010, pence: 75812 }]);
    expect(splitProRata(100, [{ nominal_code: 1, pence: 1 }, { nominal_code: 2, pence: 1 }, { nominal_code: 3, pence: 1 }]).map(l => l.pence)).toEqual([34, 33, 33]);
    expect(splitProRata(100, [{ nominal_code: 1, pence: 0 }])).toEqual([]);
  });
});

describe('whose payment is it', () => {
  it('matches a bank narrative by the name on the person\'s record, or by surname and initial', async () => {
    const people = await staff();
    const who = (reference: string) => matchPayee(reference, people);
    expect(who('H BAKER AVGC Oct Wages')).toMatchObject({ staff: { id: holly }, how: 'name' });
    expect(who('MISS H BAKER Nov 26 Pay')).toMatchObject({ staff: { id: holly } });
    expect(who('Holly Baker wages')).toMatchObject({ staff: { id: holly } });
    expect(who('DJ WALKER ALNMOUTH VIL GO')).toMatchObject({ staff: { id: dan }, how: 'bank-name' });
    expect(who('D J WALKER Oct Wages Adva')).toMatchObject({ staff: { id: dan } });
    expect(who('ALAN MARSH Nov 26 Pay')).toMatchObject({ staff: { id: adam } });
    expect(who('KM HART INV31 AVGC Nov')).toMatchObject({ staff: { id: karen } });
  });

  it('keeps two people with the same surname apart', async () => {
    const people = await staff();
    expect(matchPayee('ANNA MACDONALD LANE Nov 26', people).staff?.id).toBe(abby);
    expect(matchPayee('Jemima llane AVGC Oct Pa', people).staff?.id).toBe(jess);
    expect(matchPayee('JEMIMA LANE Nov 26 Pay', people).staff?.id).toBe(jess);
    // An initial that fits nobody, a surname alone, and a supplier
    expect(matchPayee('T LANE wages', people)).toMatchObject({ staff: null, how: 'none' });
    expect(matchPayee('BAKER', people).staff).toBeNull();
    expect(matchPayee('MR B HOLLY', people).staff).toBeNull();
    expect(matchPayee('WASTECO Ltd AVGC Ltd', people).staff).toBeNull();
  });

  it('gives no match when two people fit', async () => {
    await saveStaff(db, { first_name: 'Harry', surname: 'Baker', department: 'Greens' });
    expect(matchPayee('H BAKER AVGC Oct Wages', await staff())).toMatchObject({ staff: null, how: 'ambiguous' });
    expect(matchPayee('HOLLY BAKER Oct Wages', await staff()).staff?.id).toBe(holly);
  });

  it('writes a reference no longer than a bank narrative', async () => {
    const people = await staff();
    const byId = (id: number) => people.find(p => p.id === id)!;
    expect(payReference(byId(holly), '2026-11', 'pay')).toBe('H BAKER Nov 26 Pay');
    expect(payReference(byId(dan), '2026-11', 'advance')).toBe('D J WALKER Pay Advance');
    // A bank name too long to fit gives way to initial and surname
    expect(payReference(byId(abby), '2026-11', 'pay')).toBe('A LANE Nov 26 Pay');
    for (const person of people) expect(payReference(person, '2026-11', 'pay').length).toBeLessThanOrEqual(25);
    // What we write is matched back to the same person
    for (const person of people) expect(matchPayee(payReference(person, '2026-11', 'pay'), people).staff?.id).toBe(person.id);
  });
});

describe('checking what Sage holds', () => {
  it('reads a Sage payment into pence and nominal codes', () => {
    expect(normaliseSagePayment(sagePayment('p1', '2026-11-06', 'HMRC PAYE/NIC 123PA00012345', [[7000, 1310.66], [7010, 800.10]]))).toEqual({
      id: 'p1', date: '2026-11-06', reference: 'HMRC PAYE/NIC 123PA00012345', pence: 211076, bankNominal: 1200, editable: true,
      lines: [{ nominal_code: 7000, ledger_name: 'Club house Wages', pence: 131066 }, { nominal_code: 7010, ledger_name: 'Course Wages', pence: 80010 }],
    });
  });

  it('says whether each wage payment is under the heading for the person\'s department', async () => {
    const held = [
      sagePayment('a', '2026-11-27', 'H BAKER Nov 26 Pay', [[7000, 1250.40]]),
      sagePayment('b', '2026-11-27', 'ALAN MARSH Nov 26 Pay', [[7010, 2100.50]]),
      sagePayment('c', '2026-11-27', 'D J WALKER Nov 26 Pay', [[7010, 2200.75]]),          // kitchen, keyed to the course
      sagePayment('d', '2026-11-27', 'KM HART INV31 AVGC Nov', [[7810, 700]]),
      sagePayment('e', '2026-11-20', 'S OTHER AVGC inv 19', [[7000, 300]]),              // not on the staff list
      sagePayment('f', '2026-11-12', 'H BAKER expenses', [[7500, 31.4]]),                  // one of the staff, not wages
      sagePayment('g', '2026-11-03', 'BT GROUP PLC', [[7502, 60]]),                        // nothing to do with wages
      sagePayment('h', '2026-11-19', 'HMRC VAT', [[2202, 5120]]),                          // HMRC, but not payroll
      sagePayment('i', '2026-11-06', 'NEST', [[7000, 305.35], [7010, 150.25]]),
      sagePayment('j', '2026-11-04', 'SPARKLE CLEAN AVGC', [[7810, 24]]),                  // a supplier under the cleaning heading
    ].map(normaliseSagePayment);
    const month = checkSagePayments(held, await staff(), await loadHeadings(db));
    const verdicts = Object.fromEntries(month.rows.map(row => [row.payment.id, row.verdict]));
    expect(verdicts).toEqual({ a: 'ok', b: 'ok', c: 'wrong-heading', d: 'ok', e: 'unknown-payee', f: 'not-wages', i: 'ok' });
    expect(month.rows.find(row => row.payment.id === 'c')).toMatchObject({ staff: { id: dan }, expected: 7000, note: 'Should be under Club house Wages' });
    expect(month.rows.find(row => row.payment.id === 'i')).toMatchObject({ kind: 'pension', note: 'No figures entered to check the split against' });
    expect(month.byHeading).toEqual([
      { nominal_code: 7000, ledger_name: 'Club house Wages', pence: 125040 + 30000 + 30535 },
      { nominal_code: 7010, ledger_name: 'Course Wages', pence: 210050 + 220075 + 15025 },
      { nominal_code: 7810, ledger_name: 'Cleaning', pence: 70000 },
    ]);
  });

  it('knows its own payments in Sage whatever the reference says', async () => {
    await november();
    const sage = fakeSage();
    await recordInSage(db, sage, '2026-11', 'pay', { date: '2026-11-27' }, BY, NOW);
    sage.held[0].reference = 'renamed in Sage';
    const month = await checkMonthInSage(db, sage.reader, '2026-11');
    expect(month.rows.map(row => [row.staff?.first_name, row.verdict]).sort()).toEqual([['Alan', 'ok'], ['Dan', 'ok'], ['Holly', 'ok']]);
  });

  it('checks the HMRC and pension split against the month before, which they settle', async () => {
    await november();
    const sage = fakeSage([
      sagePayment('h', '2026-12-07', 'HMRC PAYE/NIC 123PA00012345', [[7000, 1310.66], [7010, 800.10]]),
      sagePayment('n', '2026-12-09', 'NEST', [[7000, 455.60]]),   // the course's share put under the clubhouse
      sagePayment('x', '2026-11-30', 'H BAKER Nov 26 Pay', [[7000, 1250.40]]),
    ]);
    const december = await checkMonthInSage(db, sage.reader, '2026-12');
    expect(december.rows.map(row => [row.payment.id, row.verdict])).toEqual([['h', 'ok'], ['n', 'wrong-heading']]);
    expect(december.rows[1].note).toBe('Should be £305.35 Club house Wages and £150.25 Course Wages');
    expect(sage.posted).toHaveLength(0);
  });
});

describe('the month\'s figures', () => {
  it('lays the month out by heading and totals the HMRC and pension payments', async () => {
    await november();
    const plan = await monthPlan(db, '2026-11');
    // Everyone on the payroll is on the form; the self-employed cleaner is not
    expect(plan.rows.map(row => row.staff.first_name)).toEqual(['Anna', 'Dan', 'Holly', 'Jemima', 'Alan']);
    expect(plan.rows.find(row => row.staff.id === holly)).toMatchObject({ toPay: 125040, reference: 'H BAKER Nov 26 Pay', heading: { nominal_code: 7000 } });
    expect(plan.byHeading).toEqual([
      { nominal_code: 7000, ledger_name: 'Club house Wages', net: 365115, tax: 131066, pension: 30535 },
      { nominal_code: 7010, ledger_name: 'Course Wages', net: 210050, tax: 80010, pension: 15025 },
    ]);
    expect(plan.totals).toEqual({ net: 575165, advances: 0, toPay: 575165, tax: 211076, pension: 45560 });
    expect(plan.dues[0]).toMatchObject({ kind: 'hmrc', pence: 211076, reference: 'HMRC PAYE/NIC Nov 26', lines: [{ nominal_code: 7000, pence: 131066 }, { nominal_code: 7010, pence: 80010 }] });
    expect(plan.dues[1]).toMatchObject({ kind: 'pension', pence: 45560, reference: 'NEST Nov 26' });
    expect(plan.payDone).toBe(false);
  });

  it('corrects figures, clears a person, and needs a department for a heading', async () => {
    await november();
    await figures([[holly, '1400', '410.20', '95'], [dan, '', '', '']]);
    const plan = await monthPlan(db, '2026-11');
    expect(plan.rows.find(row => row.staff.id === holly)!.figure!.net_pence).toBe(140000);
    expect(plan.rows.find(row => row.staff.id === dan)!.figure).toBeNull();

    const temp = await saveStaff(db, { first_name: 'Temp' });
    await expect(figures([[temp, '100', '', '']])).rejects.toThrow('has no department');
    await expect(figures([[holly, 'abc', '', '']])).rejects.toThrow('Net pay for Holly Baker must be an amount');
    await expect(saveFigures(db, 'November', [], BY)).rejects.toThrow(StaffAdminError);
  });

  it('keeps the heading a month was entered under when someone changes department', async () => {
    await november();
    await saveStaff(db, { first_name: 'Holly', surname: 'Baker', department: 'Greens' }, holly);
    await figures([[holly, '1250.40', '410.20', '95.00']]);
    expect((await monthPlan(db, '2026-11')).rows.find(row => row.staff.id === holly)!.figure!.nominal_code).toBe(7000);
    await figures([[holly, '1500', '', '']], '2026-12');
    expect((await monthPlan(db, '2026-12')).rows.find(row => row.staff.id === holly)!.figure!.nominal_code).toBe(7010);
  });

  it('takes advances off the pay day transfer, and never lets them pass the net pay', async () => {
    await november();
    await addAdvance(db, '2026-11', { staffId: dan, date: '2026-11-20', amount: '200', note: 'Asked on the 19th' }, BY, NOW);
    let plan = await monthPlan(db, '2026-11');
    expect(plan.rows.find(row => row.staff.id === dan)).toMatchObject({ advancePence: 20000, toPay: 220075 });
    expect(plan.totals).toMatchObject({ net: 575165, advances: 20000, toPay: 555165 });

    await expect(addAdvance(db, '2026-11', { staffId: dan, date: '2026-11-22', amount: '2700' }, BY)).rejects.toThrow('more than the net pay');
    await expect(figures([[dan, '150', '', '']])).rejects.toThrow('more than the net pay entered');
    await expect(addAdvance(db, '2026-11', { staffId: 999, date: '2026-11-22', amount: '5' }, BY)).rejects.toThrow('Choose who');
    await expect(addAdvance(db, '2026-11', { staffId: dan, date: 'soon', amount: '5' }, BY)).rejects.toThrow('day the advance');

    await removeAdvance(db, payments()[0].id);
    plan = await monthPlan(db, '2026-11');
    expect(plan.totals.advances).toBe(0);
  });
});

describe('recording in Sage', () => {
  it('records each person\'s pay under their heading, as a payment from the current account', async () => {
    await november();
    const sage = fakeSage();
    const outcome = await recordInSage(db, sage, '2026-11', 'pay', { date: '2026-11-27' }, BY, NOW);
    expect(outcome.created.map(p => [p.reference, p.pence])).toEqual([
      ['D J WALKER Nov 26 Pay', 240075], ['H BAKER Nov 26 Pay', 125040], ['A MARSH Nov 26 Pay', 210050],
    ]);
    expect(outcome.failed).toEqual([]);

    expect(sage.posted.map(p => p.path)).toEqual(['/other_payments', '/other_payments', '/other_payments']);
    expect(sage.posted[2].body).toEqual({
      other_payment: {
        transaction_type_id: 'OTHER_PAYMENT', bank_account_id: 'bank-1200', payment_method_id: 'CREDIT_DEBIT',
        date: '2026-11-27', reference: 'A MARSH Nov 26 Pay', total_amount: '2100.50',
        payment_lines: [{ ledger_account_id: 'ledger-7010', details: 'November 2026 pay', tax_rate_id: 'GB_NO_TAX', net_amount: '2100.50', tax_amount: '0.00', total_amount: '2100.50' }],
      },
    });
    expect(sage.posted[0].body.other_payment.payment_lines[0].ledger_account_id).toBe('ledger-7000');

    const stored = payments();
    expect(stored).toHaveLength(3);
    expect(stored.every(p => p.sage_id && p.sage_role === 'live' && p.posted_by === BY && p.claimed_at === null && p.matched === 0)).toBe(true);
    expect(raw.prepare(`SELECT COUNT(*) AS n FROM audit_log WHERE action = 'wages_recorded_in_sage'`).get()).toEqual({ n: 3 });
    expect((await monthPlan(db, '2026-11')).payDone).toBe(true);
  });

  it('cannot be run twice', async () => {
    await november();
    const sage = fakeSage();
    await recordInSage(db, sage, '2026-11', 'pay', { date: '2026-11-27' }, BY, NOW);
    await expect(recordInSage(db, sage, '2026-11', 'pay', { date: '2026-11-27' }, BY, NOW)).rejects.toThrow('already in Sage. They cannot be recorded twice');
    await expect(recordInSage(db, sage, '2026-11', 'pay', { date: '2026-11-28' }, 'treasurer@example.org', NOW)).rejects.toThrow('cannot be recorded twice');
    expect(sage.posted).toHaveLength(3);

    // The database refuses a second pay row for the same person and month, whatever the code does
    expect(() => raw.prepare(
      `INSERT INTO staff_wage_payments (pay_month, kind, staff_id, pay_date, amount_pence, reference, lines, created_at) VALUES ('2026-11', 'pay', ?, '2026-11-28', 1, 'x', '[]', 'x')`
    ).run(holly)).toThrow(/UNIQUE/);
    expect(() => raw.prepare(
      `INSERT INTO staff_wage_payments (pay_month, kind, pay_date, amount_pence, reference, lines, created_at) VALUES ('2026-11', 'hmrc', '2026-12-07', 1, 'x', '[]', 'x'), ('2026-11', 'hmrc', '2026-12-08', 1, 'y', '[]', 'x')`
    ).run()).toThrow(/UNIQUE/);

    // Once in Sage the net pay is fixed
    await expect(figures([[holly, '1500', '410.20', '95.00']])).rejects.toThrow('can no longer be changed');
    await expect(addAdvance(db, '2026-11', { staffId: holly, date: '2026-11-28', amount: '50' }, BY)).rejects.toThrow('already in Sage');
  });

  it('links to a payment Sage already holds and does not enter it again', async () => {
    await november();
    // The bookkeeper has already keyed two of the three from the bank feed, a day later and with the bank's wording
    const sage = fakeSage([
      sagePayment('keyed-1', '2026-11-28', 'H BAKER AVGC Nov Wages', [[7000, 1250.40]]),
      sagePayment('keyed-2', '2026-11-28', 'ALAN MARSH AVGC Nov Wage', [[7010, 2100.50]]),
      sagePayment('other', '2026-11-28', 'D J WALKER Inv Day Bonus', [[7000, 75]]),          // same person, different amount
      sagePayment('old', '2026-10-28', 'H BAKER AVGC Oct Wages', [[7000, 1250.40]]),         // same amount, last month
    ]);
    const outcome = await recordInSage(db, sage, '2026-11', 'pay', { date: '2026-11-27' }, BY, NOW);
    expect(outcome.matched.map(p => p.sage_id).sort()).toEqual(['keyed-1', 'keyed-2']);
    expect(outcome.created.map(p => p.reference)).toEqual(['D J WALKER Nov 26 Pay']);
    expect(sage.posted).toHaveLength(1);
    expect(payments().filter(p => p.matched === 1).map(p => p.sage_id).sort()).toEqual(['keyed-1', 'keyed-2']);
    expect(raw.prepare(`SELECT COUNT(*) AS n FROM audit_log WHERE action = 'wages_matched_in_sage'`).get()).toEqual({ n: 2 });
  });

  it('does not link two of our payments to the same Sage entry', async () => {
    await figures([[holly, '500', '', ''], [dan, '500', '', '']]);
    await addAdvance(db, '2026-11', { staffId: holly, date: '2026-11-20', amount: '250' }, BY, NOW);
    // One £250 payment to Holly in Sage: it is the advance or the balance, not both
    const sage = fakeSage([sagePayment('one', '2026-11-21', 'H BAKER Pay Advance', [[7000, 250]])]);
    const outcome = await recordInSage(db, sage, '2026-11', 'pay', { date: '2026-11-27' }, BY, NOW);
    expect(outcome.matched).toHaveLength(1);
    expect(outcome.matched[0]).toMatchObject({ reference: 'H BAKER Pay Advance', sage_id: 'one' });
    expect(outcome.created.map(p => [p.reference, p.pence])).toEqual([['D J WALKER Nov 26 Pay', 50000], ['H BAKER Nov 26 Pay', 25000]]);
  });

  it('after a failure, sends only what did not go', async () => {
    await november();
    const sage = fakeSage();
    sage.failOn = body => body.other_payment.reference.startsWith('H BAKER');
    const first = await recordInSage(db, sage, '2026-11', 'pay', { date: '2026-11-27' }, BY, NOW);
    expect(first.created).toHaveLength(2);
    expect(first.failed).toEqual([{ reference: 'H BAKER Nov 26 Pay', pence: 125040, error: 'Sage POST /other_payments failed (500): boom' }]);
    expect(payments()).toHaveLength(2);
    // The figure for the one that failed can still be corrected
    await figures([[holly, '1250.40', '410.20', '95.00']]);

    sage.failOn = null;
    const second = await recordInSage(db, sage, '2026-11', 'pay', { date: '2026-11-27' }, BY, NOW);
    expect(second.created.map(p => p.reference)).toEqual(['H BAKER Nov 26 Pay']);
    expect(sage.posted).toHaveLength(3);
    expect(payments()).toHaveLength(3);
  });

  it('writes nothing to Sage when Sage cannot be read first', async () => {
    await november();
    const sage = fakeSage();
    sage.readFails = true;
    await expect(recordInSage(db, sage, '2026-11', 'pay', { date: '2026-11-27' }, BY, NOW)).rejects.toThrow('Sage API');
    expect(sage.posted).toHaveLength(0);
    expect(payments()).toHaveLength(0);
  });

  it('refuses a business without the bank account or a heading', async () => {
    await november();
    const sage = fakeSage([], { ledgers: [7000] });
    await expect(recordInSage(db, sage, '2026-11', 'pay', { date: '2026-11-27' }, BY, NOW)).rejects.toThrow('no ledger account 7010');
    expect(sage.posted).toHaveLength(0);
  });

  it('records advances with the pay, each under the person\'s heading, on the day they were paid', async () => {
    await november();
    await addAdvance(db, '2026-11', { staffId: dan, date: '2026-11-20', amount: '200' }, BY, NOW);
    const sage = fakeSage();
    const outcome = await recordInSage(db, sage, '2026-11', 'pay', { date: '2026-11-27' }, BY, NOW);
    expect(outcome.created.map(p => [p.reference, p.pence])).toEqual([
      ['D J WALKER Pay Advance', 20000], ['D J WALKER Nov 26 Pay', 220075], ['H BAKER Nov 26 Pay', 125040], ['A MARSH Nov 26 Pay', 210050],
    ]);
    expect(sage.posted[0].body.other_payment).toMatchObject({ date: '2026-11-20', total_amount: '200.00' });
    expect(sage.posted[0].body.other_payment.payment_lines[0]).toMatchObject({ ledger_account_id: 'ledger-7000', details: 'Advance on November 2026 pay' });
    await expect(removeAdvance(db, payments()[0].id)).rejects.toThrow('already in Sage');
  });

  it('splits the HMRC and pension payments between the headings, once each', async () => {
    await november();
    const sage = fakeSage();
    const hmrc = await recordInSage(db, sage, '2026-11', 'hmrc', { date: '2026-12-07' }, BY, NOW);
    expect(hmrc.created).toEqual([{ reference: 'HMRC PAYE/NIC Nov 26', pence: 211076, sage_id: expect.any(String) }]);
    expect(sage.posted[0].body.other_payment).toMatchObject({ date: '2026-12-07', reference: 'HMRC PAYE/NIC Nov 26', total_amount: '2110.76' });
    expect(sage.posted[0].body.other_payment.payment_lines.map((l: any) => [l.ledger_account_id, l.total_amount])).toEqual([['ledger-7000', '1310.66'], ['ledger-7010', '800.10']]);
    await expect(recordInSage(db, sage, '2026-11', 'hmrc', { date: '2026-12-07' }, BY, NOW)).rejects.toThrow('HMRC payment for November 2026 is already in Sage');
    await expect(figures([[holly, '1250.40', '400', '95.00']])).rejects.toThrow('tax and NI figures can no longer be changed');

    // The pension payment that left the bank was a little less than the figures: shared in the same proportions
    const pension = await recordInSage(db, sage, '2026-11', 'pension', { date: '2026-12-09', amount: '450.00' }, BY, NOW);
    expect(pension.created[0].pence).toBe(45000);
    const lines = sage.posted[1].body.other_payment.payment_lines.map((l: any) => Number(l.total_amount));
    expect(lines).toEqual([301.6, 148.4]);
    expect(Math.round((lines[0] + lines[1]) * 100)).toBe(45000);
    expect(sage.posted).toHaveLength(2);

    await expect(recordInSage(db, sage, '2026-12', 'hmrc', { date: '2027-01-07' }, BY, NOW)).rejects.toThrow('no tax and NI figures');
    await expect(recordInSage(db, sage, '2026-12', 'pay', { date: '2026-12-28' }, BY, NOW)).rejects.toThrow('no pay entered');
    await expect(recordInSage(db, sage, '2026-11', 'pay', { date: 'payday' }, BY, NOW)).rejects.toThrow('day the money left the bank');
  });

  it('links to an HMRC payment the bookkeeper has already keyed', async () => {
    await november();
    const sage = fakeSage([sagePayment('hm', '2026-12-06', 'HMRC PAYE/NIC 123PA00012345', [[7000, 1310.66], [7010, 800.10]])]);
    const outcome = await recordInSage(db, sage, '2026-11', 'hmrc', { date: '2026-12-07' }, BY, NOW);
    expect(outcome.matched).toEqual([{ reference: 'HMRC PAYE/NIC Nov 26', pence: 211076, sage_id: 'hm' }]);
    expect(sage.posted).toHaveLength(0);
  });

  it('takes over a payment left half-sent by a run that died, but not one in progress', async () => {
    await november();
    raw.prepare(
      `INSERT INTO staff_wage_payments (pay_month, kind, staff_id, pay_date, amount_pence, reference, lines, created_at, claimed_at)
       VALUES ('2026-11', 'pay', ?, '2026-11-27', 125040, 'H BAKER Nov 26 Pay', '[{"nominal_code":7000,"pence":125040}]', ?, ?)`
    ).run(holly, NOW.toISOString(), new Date(NOW.getTime() - 60_000).toISOString());
    const sage = fakeSage();
    const during = await recordInSage(db, sage, '2026-11', 'pay', { date: '2026-11-27' }, BY, NOW);
    expect(during.skipped).toEqual([{ reference: 'H BAKER Nov 26 Pay', why: 'Being recorded by someone else just now' }]);
    expect(during.created).toHaveLength(2);

    const later = await recordInSage(db, sage, '2026-11', 'pay', { date: '2026-11-27' }, BY, new Date(NOW.getTime() + 11 * 60_000));
    expect(later.created.map(p => p.reference)).toEqual(['H BAKER Nov 26 Pay']);
    expect(payments().every(p => p.sage_id)).toBe(true);
  });
});

describe('the switch', () => {
  it('is off until someone turns it on', async () => {
    expect(await loadMode(db)).toBe('dry_run');
    await saveMode(db, 'live');
    expect(await loadMode(db)).toBe('live');
    await expect(saveMode(db, 'yes')).rejects.toThrow(StaffAdminError);
  });
});
