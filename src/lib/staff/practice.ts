// Practice: a whole pay month tried out end to end, with nothing real touched.
//
// The staff pages and the staff app can be switched to a separate database
// (PRACTICE_DB, alnmouth-golf-practice) that holds a copy of the staff and
// wages tables. In it:
//   - the staff can be made from one of the payroll bureau's wages statements
//     (names, the bureau's numbers, rates, and the hours they usually work);
//   - a week or more of shifts can be made up for everyone, clock-ins included;
//   - the month goes to payroll as usual, from the Hours & payroll page;
//   - the statement the bureau would send back can be made up from the sheet
//     sent, as a PDF in the bureau's layout, and read back on Wages in Sage;
//   - the payments are recorded in a pretend Sage kept in the practice
//     database, so the once-only recording and the check of what Sage holds
//     can be seen working without a Sage test business.
//
// Who may use the practice is decided by the real database (the Payroll
// group): callers check that with the real database, never the practice one.
//
// The tax, National Insurance and pension on a made-up statement are a rough
// month-by-month reckoning, not the bureau's sums: good enough to see the flow,
// not to check anyone's pay.

import { PDFDocument, StandardFonts, rgb } from 'pdf-lib';
import { DEPARTMENTS, StaffAdminError, listStaff, payMonth, payrollSheet, periodCovering, ratesOn, saveStaff, setRate } from './admin';
import { randomToken } from './auth';
import type { Statement } from './statement';
import { addDays, isDate, isMonth, monthBounds, payCutoff, shiftMonth, ukParts, ukToUtc } from './time';
import { TITLES, loadHeadings, sagePence, words, type SageLike } from './wages';

export const PRACTICE_COOKIE = 'avgc_staff_practice';
/** The staff app's sign-in cookie while practising, so a phone's real sign-in is left alone. */
export const PRACTICE_DEVICE_COOKIE = 'avgc_staff_device_practice';
export const PRACTICE_APP_URL = 'https://www.alnmouthvillage.golf/staff?practice';

export function practiceCookieOptions() {
  return { httpOnly: true, secure: true, sameSite: 'lax' as const, path: '/', maxAge: 60 * 60 * 24 * 30 };
}

/**
 * The database the staff pages work on: the practice one while practice is
 * switched on (and the practice database is there), otherwise the real one.
 * `main` is always the real one: permissions are checked against it.
 */
export function staffDatabases(locals: any, cookies: { get(name: string): { value: string } | undefined } | undefined) {
  const env = locals?.runtime?.env ?? {};
  const available = !!env.PRACTICE_DB;
  const practice = available && cookies?.get(PRACTICE_COOKIE)?.value === '1';
  return { env, main: env.DB, db: practice ? env.PRACTICE_DB : env.DB, practice, available };
}

/** Refuse to go on unless this is the practice database: the real one has no pretend Sage. */
export async function assertPractice(db: any): Promise<void> {
  const marker = await db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'practice_sage_payments'`).first();
  if (!marker) throw new StaffAdminError('This can only be done in the practice. Nothing was changed.');
}

// ---- Starting again ----

/** Children before parents. The Sage headings, settings and the club location are kept. */
const PRACTICE_TABLES = [
  'practice_sage_payments', 'staff_wage_payments', 'staff_wage_figures', 'staff_payroll_numbers', 'staff_holiday_pay', 'staff_pay_periods',
  'staff_clockings', 'staff_shifts', 'staff_login_codes', 'staff_devices', 'staff_pay_rates', 'staff', 'audit_log',
];

export async function resetPractice(db: any): Promise<void> {
  await assertPractice(db);
  await db.batch(PRACTICE_TABLES.map(table => db.prepare(`DELETE FROM ${table}`)));
}

export interface PracticeCounts { staff: number; clockings: number; periods: number; figures: number; sagePayments: number }

export async function practiceCounts(db: any): Promise<PracticeCounts> {
  const row = await db.prepare(
    `SELECT (SELECT COUNT(*) FROM staff) AS staff, (SELECT COUNT(*) FROM staff_clockings) AS clockings,
            (SELECT COUNT(*) FROM staff_pay_periods) AS periods, (SELECT COUNT(*) FROM staff_wage_figures) AS figures,
            (SELECT COUNT(*) FROM practice_sage_payments) AS sagePayments`
  ).first();
  return row as PracticeCounts;
}

// ---- The pretend Sage ----

const BANK = { id: 'practice-bank-1200', nominal_code: 1200, displayed_as: 'Current Account (1200)' };
const ledgerId = (nominal: number) => `practice-ledger-${nominal}`;

/**
 * Sage as far as Wages in Sage uses it: the bank account, the wages ledger
 * accounts, and Other Payments, which are kept in the practice database and
 * read back in the shape Sage sends them.
 */
export function practiceSage(db: any): { reader: SageLike; writer: SageLike } {
  const ledgers = async () => {
    const seen = new Map<number, string>();
    for (const heading of await loadHeadings(db)) if (!seen.has(heading.nominal_code)) seen.set(heading.nominal_code, heading.ledger_name);
    return [...seen].map(([nominal, name]) => ({ id: ledgerId(nominal), nominal_code: nominal, displayed_as: `${name} (${nominal})` }));
  };
  const sage: SageLike = {
    role: 'test',
    async getAll(path, params = {}) {
      if (path === '/bank_accounts') return [BANK];
      if (path === '/ledger_accounts') return ledgers();
      if (path === '/other_payments') {
        const rows = ((await db.prepare(`SELECT body FROM practice_sage_payments WHERE date >= ? AND date <= ? ORDER BY date, created_at`)
          .bind(params.from_date || '0000-00-00', params.to_date || '9999-12-31').all()).results || []) as { body: string }[];
        return rows.map(row => JSON.parse(row.body));
      }
      throw new Error(`The pretend Sage does not hold ${path}`);
    },
    async post(path, body: any) {
      if (path !== '/other_payments') throw new Error(`The pretend Sage cannot take ${path}`);
      const payment = body?.other_payment;
      if (!payment || payment.bank_account_id !== BANK.id || !isDate(payment.date)) throw new Error('The pretend Sage was sent a payment it does not understand');
      const names = new Map((await ledgers()).map(ledger => [ledger.id, ledger.displayed_as]));
      const lines = (payment.payment_lines || []).map((line: any) => {
        if (!names.has(line.ledger_account_id)) throw new Error(`The pretend Sage has no ledger account ${line.ledger_account_id}`);
        return { ledger_account: { displayed_as: names.get(line.ledger_account_id) }, details: line.details, total_amount: line.total_amount };
      });
      const total = lines.reduce((sum: number, line: any) => sum + sagePence(line.total_amount), 0);
      if (total !== sagePence(payment.total_amount)) throw new Error('The lines of the payment do not add up to its total');
      const stored = {
        id: `practice-${randomToken(8)}`, date: payment.date, reference: payment.reference, total_amount: payment.total_amount,
        editable: true, bank_account: { displayed_as: BANK.displayed_as }, payment_lines: lines,
      };
      await db.prepare(`INSERT INTO practice_sage_payments (id, date, body, created_at) VALUES (?, ?, ?, ?)`)
        .bind(stored.id, stored.date, JSON.stringify(stored), new Date().toISOString()).run();
      return stored;
    },
  };
  return { reader: sage, writer: sage };
}

// ---- Staff made from a wages statement ----

export interface PracticePerson {
  number: string;
  printed: string;              // the name as the statement prints it
  first_name: string;
  surname: string;
  basis: 'hourly' | 'salaried';
  rate: number | null;          // pounds an hour
  salary: number | null;        // pounds a year
  weeklyHours: number | null;   // the hours a week they work, from the month's hours
}

/** "O'BRIEN-SMITH" → "O'Brien-Smith" */
const proper = (word: string) => word.toLowerCase().replace(/(^|[-' ])([a-z])/g, (_, mark, letter) => mark + letter.toUpperCase());

/** The weeks in a month's pay period, by the cut-off rule. */
export function periodWeeks(month: string): number {
  const from = addDays(payCutoff(shiftMonth(month, -1)), 1);
  const days = (Date.parse(payCutoff(month) + 'T12:00:00Z') - Date.parse(from + 'T12:00:00Z')) / 86_400_000 + 1;
  return days / 7;
}

const quarter = (hours: number) => Math.round(hours * 4) / 4;

/** Who is on a statement, as practice staff: name, number, how they are paid, and their usual hours. */
export function practiceStaffFrom(statement: Statement): PracticePerson[] {
  const weeks = periodWeeks(statement.month);
  return statement.people.map(person => {
    // Keep the printed spelling (hyphens, apostrophes); drop the title
    const tokens = person.name.split(/\s+/).filter(token => token && !TITLES.has(words(token).join('')));
    const surname = proper(tokens.length > 1 ? tokens[tokens.length - 1] : '');
    const first_name = proper(tokens[0] || person.name);
    const hourly = person.lines.filter(line => line.rate !== null && line.units !== null);
    const salary = person.lines.find(line => /salary/i.test(line.label));
    if (hourly.length) {
      const hours = hourly.reduce((sum, line) => sum + (line.units || 0), 0);
      const main = [...hourly].sort((a, b) => (b.units || 0) - (a.units || 0))[0];
      return { number: person.number, printed: person.name, first_name, surname, basis: 'hourly' as const, rate: main.rate! / 100, salary: null, weeklyHours: quarter(hours / weeks) };
    }
    const monthly = salary ? salary.gross : person.gross;
    return { number: person.number, printed: person.name, first_name, surname, basis: 'salaried' as const, rate: null, salary: Math.round(monthly * 12) / 100, weeklyHours: null };
  });
}

/** Check a list of practice people sent back from the page. */
export function parsePracticePeople(json: unknown): PracticePerson[] {
  let list: any;
  try { list = JSON.parse(String(json ?? '')); } catch { list = null; }
  const again = new StaffAdminError('The statement has to be read again: choose the file and press Read the statement.');
  if (!Array.isArray(list) || !list.length || list.length > 200) throw again;
  return list.map((p: any) => {
    const ok = p && typeof p.number === 'string' && typeof p.printed === 'string' && typeof p.first_name === 'string' && typeof p.surname === 'string'
      && (p.basis === 'hourly' ? Number.isFinite(p.rate) && p.rate > 0 : p.basis === 'salaried' && Number.isFinite(p.salary) && p.salary > 0)
      && (p.weeklyHours === null || (Number.isFinite(p.weeklyHours) && p.weeklyHours >= 0 && p.weeklyHours <= 80));
    if (!ok) throw again;
    return { number: p.number, printed: p.printed, first_name: p.first_name, surname: p.surname, basis: p.basis, rate: p.basis === 'hourly' ? p.rate : null, salary: p.basis === 'salaried' ? p.salary : null, weeklyHours: p.weeklyHours };
  });
}

/**
 * Put the people from a statement on the practice staff list, with their rate
 * from the start of the year and the bureau's number remembered. Anyone whose
 * number is already there is left as they are.
 */
export async function createPracticeStaff(
  db: any, people: PracticePerson[], departments: string[], by: string, year: string,
): Promise<{ added: number; already: number }> {
  await assertPractice(db);
  people.forEach((person, i) => {
    if (!DEPARTMENTS.includes(departments[i] as any)) throw new StaffAdminError(`Choose a department for ${person.first_name} ${person.surname}.`);
  });
  const known = new Set(((await db.prepare(`SELECT payroll_number FROM staff_payroll_numbers`).all()).results || []).map((row: any) => row.payroll_number));
  let added = 0, already = 0;
  for (const [i, person] of people.entries()) {
    if (person.number && known.has(person.number)) { already++; continue; }
    const id = await saveStaff(db, {
      first_name: person.first_name, surname: person.surname, department: departments[i], employment: 'payroll',
      payroll_ref: person.number, contracted_hours: person.weeklyHours ?? '', notes: 'Practice: made from a wages statement',
    });
    await setRate(db, id, { effective_from: `${year}-01-01`, pay_basis: person.basis, hourly_rate: person.rate ?? '', annual_salary: person.salary ?? '' }, by);
    if (person.number) {
      await db.prepare(`INSERT INTO staff_payroll_numbers (payroll_number, staff_id, set_by, set_at) VALUES (?, ?, ?, ?)`)
        .bind(person.number, id, by, new Date().toISOString()).run();
      known.add(person.number);
    }
    added++;
  }
  return { added, already };
}

// ---- Made-up shifts and clock-ins ----

/** When each department usually starts, and the days it works (0 = Monday). */
const PATTERNS: Record<string, { start: string; days: number[] }> = {
  Greens: { start: '07:00', days: [0, 1, 2, 3, 4, 5] },
  Kitchen: { start: '11:00', days: [2, 3, 4, 5, 6, 0] },
  Bar: { start: '12:00', days: [3, 4, 5, 6, 0, 1, 2] },
  Cleaning: { start: '08:00', days: [0, 2, 4, 5, 1] },
  Office: { start: '09:00', days: [0, 1, 2, 3, 4] },
};
const ANY = { start: '09:00', days: [0, 1, 2, 3, 4] };

/** A number from 0 to 1 that is always the same for the same text, so a made-up week can be made again identically. */
function steady(text: string): number {
  let h = 2166136261;
  for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 16777619);
  return ((h >>> 0) % 10_000) / 10_000;
}
const minutes = (date: Date, by: number) => new Date(date.getTime() + by * 60_000);

export interface Simulated { people: number; shifts: number; hours: number; skipped: string[] }

/**
 * Make up rota shifts and clock-ins between two dates for everyone on the
 * practice payroll who is paid by the hour: their usual hours a week (16 if
 * none is set), on their department's usual days, a few minutes either side.
 * Anyone with clock-ins of their own in those days is left alone, so pressing
 * twice does not double anyone's hours and real practice clock-ins stay.
 */
export async function simulateShifts(db: any, from: unknown, to: unknown, by: string, now: Date = new Date()): Promise<Simulated> {
  await assertPractice(db);
  if (!isDate(from) || !isDate(to) || to < from) throw new StaffAdminError('Choose the first and last day.');
  const today = ukParts(now).date;
  if (to >= today) throw new StaffAdminError('Shifts can be made up to yesterday. Today and later are for clocking in on the phone.');
  if ((Date.parse(to) - Date.parse(from)) / 86_400_000 > 62) throw new StaffAdminError('Make up no more than two months at a time.');
  const locked = await periodCovering(db, from, to);
  if (locked) throw new StaffAdminError(`The hours for ${locked.from_date} to ${locked.to_date} have gone to payroll, so no shifts can be added there.`);

  const [staff, rates, busy] = await Promise.all([
    listStaff(db), ratesOn(db, to),
    db.prepare(`SELECT DISTINCT staff_id FROM staff_clockings WHERE clock_in_at >= ? AND clock_in_at < ?`)
      .bind(ukToUtc(from, '00:00').toISOString(), ukToUtc(addDays(to, 1), '00:00').toISOString()).all(),
  ]);
  const hasOwn = new Set(((busy.results || []) as { staff_id: number }[]).map(row => row.staff_id));
  const statements: any[] = [];
  const result: Simulated = { people: 0, shifts: 0, hours: 0, skipped: [] };
  const stamp = now.toISOString();

  for (const person of staff) {
    if (person.employment !== 'payroll' || rates.get(person.id)?.pay_basis !== 'hourly') continue;
    const name = `${person.first_name} ${person.surname}`.trim();
    if (hasOwn.has(person.id)) { result.skipped.push(name); continue; }
    const weekly = person.contracted_hours ?? 16;
    if (weekly <= 0) continue;
    const pattern = PATTERNS[person.department || ''] ?? ANY;
    const count = Math.min(pattern.days.length, Math.max(1, Math.ceil(weekly / 8)));
    // Not everyone in a department on the same days
    const offset = Math.floor(steady(`days|${person.id}`) * pattern.days.length);
    const days = new Set(Array.from({ length: count }, (_, i) => pattern.days[(offset + i) % pattern.days.length]));
    const length = Math.min(11, quarter(weekly / count));
    let made = 0;

    for (let date = from; date <= to; date = addDays(date, 1)) {
      if (!days.has((new Date(date + 'T12:00:00Z').getUTCDay() + 6) % 7)) continue;   // 0 = Monday
      const startsAt = ukToUtc(date, pattern.start);
      const endsAt = minutes(startsAt, length * 60);
      const clockIn = minutes(startsAt, Math.round(steady(`in|${person.id}|${date}`) * 15) - 10);   // ten minutes early to five late
      const clockOut = minutes(endsAt, Math.round(steady(`out|${person.id}|${date}`) * 20) - 5);   // five minutes early to fifteen late
      statements.push(
        db.prepare(`INSERT INTO staff_shifts (staff_id, starts_at, ends_at, kind, note, created_by) VALUES (?, ?, ?, 'shift', 'Practice: made up', ?)`)
          .bind(person.id, startsAt.toISOString(), endsAt.toISOString(), by),
        db.prepare(
          `INSERT INTO staff_clockings (staff_id, shift_id, clock_in_at, clock_out_at, in_location, out_location, in_distance_m, out_distance_m, out_method, note, created_at)
           VALUES (?, (SELECT id FROM staff_shifts WHERE staff_id = ? AND starts_at = ? ORDER BY id DESC LIMIT 1), ?, ?, 'ok', 'ok', ?, ?, 'now', 'Practice: made up', ?)`
        ).bind(person.id, person.id, startsAt.toISOString(), clockIn.toISOString(), clockOut.toISOString(),
          20 + Math.round(steady(`d|${person.id}|${date}`) * 60), 20 + Math.round(steady(`e|${person.id}|${date}`) * 60), stamp),
      );
      made++;
      result.hours += (clockOut.getTime() - clockIn.getTime()) / 3_600_000;
    }
    if (made) { result.people++; result.shifts += made; }
  }
  for (let i = 0; i < statements.length; i += 50) await db.batch(statements.slice(i, i + 50));
  result.hours = Math.round(result.hours * 100) / 100;
  return result;
}

// ---- The statement the bureau would send back ----

export interface PretendLine { label: string; rate: number | null; hours: number | null; pence: number }
export interface PretendPerson {
  number: string; name: string; taxCode: string; lines: PretendLine[];
  gross: number; tax: number; employeeNi: number; employerNi: number; employeePension: number; employerPension: number; net: number;
}
export interface PretendStatement { month: string; payDate: string; period: number; people: PretendPerson[] }

// A rough month on its own (2026/27 thresholds, tax code 1257L, everyone in the pension). Pence a month.
const FREE_PAY = 104750;          // £12,570 a year
const BASIC_BAND = 314167;        // £37,700 a year
const NI_PRIMARY = 104800;        // employee NI from £1,048 a month
const NI_UPPER = 418900;          // 2% above £4,189 a month
const NI_SECONDARY = 41700;       // employer NI from £417 a month (£5,000 a year)
const PENSION_TRIGGER = 83300;    // auto-enrolment from £833 a month
const PENSION_LOWER = 52000;      // qualifying earnings from £520 a month

export function pretendDeductions(gross: number) {
  const taxable = Math.max(0, Math.floor((gross - FREE_PAY) / 100) * 100);
  const tax = Math.floor(0.2 * Math.min(taxable, BASIC_BAND) + 0.4 * Math.max(0, taxable - BASIC_BAND));
  const employeeNi = Math.round(0.08 * Math.max(0, Math.min(gross, NI_UPPER) - NI_PRIMARY) + 0.02 * Math.max(0, gross - NI_UPPER));
  const employerNi = Math.round(0.15 * Math.max(0, gross - NI_SECONDARY));
  const qualifying = gross >= PENSION_TRIGGER ? Math.min(gross, NI_UPPER) - PENSION_LOWER : 0;
  const employeePension = Math.round(0.05 * qualifying);
  const employerPension = Math.round(0.03 * qualifying);
  return { tax, employeeNi, employerNi, employeePension, employerPension, net: gross - tax - employeeNi - employeePension };
}

/** The last Friday of a month: the pay day on a made-up statement. */
export function lastFriday(month: string): string {
  let date = monthBounds(month).to;
  while (new Date(date + 'T12:00:00Z').getUTCDay() !== 5) date = addDays(date, -1);
  return date;
}

/** The tax month: April is 1, November 8, March 12. */
export const taxPeriod = (month: string) => ((Number(month.slice(5, 7)) + 8) % 12) + 1;

/** What the bureau would send back for a month that has gone to payroll, worked out from the sheet sent. */
export async function pretendStatement(db: any, month: string): Promise<PretendStatement> {
  await assertPractice(db);
  if (!isMonth(month)) throw new StaffAdminError('Choose the pay month.');
  const period = await payMonth(db, month);
  if (!period.closed) throw new StaffAdminError('That month has not gone to payroll yet. Send it on the Hours & payroll page first: the statement is made from the sheet sent.');
  const [sheet, staff, numbers] = await Promise.all([
    payrollSheet(db, period.from, period.to, { withPay: true, month }),
    listStaff(db, { includeInactive: true }),
    db.prepare(`SELECT payroll_number, staff_id FROM staff_payroll_numbers`).all(),
  ]);
  const numberOf = new Map(((numbers.results || []) as { payroll_number: string; staff_id: number }[]).map(row => [row.staff_id, row.payroll_number]));
  const byPerson = new Map<number, typeof sheet.lines>();
  for (const line of sheet.lines) byPerson.set(line.staffId, [...(byPerson.get(line.staffId) || []), line]);

  const people: PretendPerson[] = [];
  for (const [staffId, lines] of byPerson) {
    const person = staff.find(s => s.id === staffId)!;
    const pay: PretendLine[] = [];
    let hourly = 0;
    for (const line of lines) {
      if (line.basis === 'salaried') pay.push({ label: 'Salary', rate: null, hours: null, pence: Math.round(((line.rate || 0) * 100) / 12) });
      else if (line.rate && line.hours) pay.push({ label: `Hours Rate ${++hourly}`, rate: line.rate, hours: line.hours, pence: Math.round(line.rate * line.hours * 100) });
      if (line.holidayPence) pay.push({ label: 'Holiday Pay', rate: null, hours: null, pence: line.holidayPence });
    }
    const gross = pay.reduce((sum, line) => sum + line.pence, 0);
    if (gross <= 0) continue;
    const number = numberOf.get(staffId) || (/^\d+$/.test(person.payroll_ref || '') ? person.payroll_ref! : `9${String(staffId).padStart(7, '0')}`);
    people.push({ number, name: `${person.first_name} ${person.surname}`.trim().toUpperCase(), taxCode: '1257L', lines: pay, gross, ...pretendDeductions(gross) });
  }
  if (!people.length) throw new StaffAdminError('Nobody has any pay on the sheet sent for that month, so there is nothing for a statement.');
  people.sort((a, b) => a.number.localeCompare(b.number));
  return { month, payDate: lastFriday(month), period: taxPeriod(month), people };
}

// The bureau's layout: A4 across, the right edge of each column heading, and where the pay lines sit.
const PAGE: [number, number] = [842, 595];
const HEADINGS = ['Gross Pay', 'Net Adjust', 'Net Pay', 'Employee', 'Employer', 'Total NI', 'Tax Code', 'Tax', 'Employee', 'Employer', 'Total Pension'];
const EDGES = [330.1, 384.1, 426.1, 474.1, 522.1, 564.1, 624.1, 660.1, 717.1, 762.1, 828.2];
const SIZE = 8;

const printMoney = (pence: number) => (pence < 0 ? '-' : '') + (Math.abs(pence) / 100).toLocaleString('en-GB', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const ukDate = (date: string) => `${date.slice(8, 10)}/${date.slice(5, 7)}/${date.slice(0, 4)}`;

/** The made-up statement as a PDF the statement reader on Wages in Sage takes, marked as practice. */
export async function pretendStatementPdf(statement: PretendStatement, company: string): Promise<Uint8Array> {
  const pdf = await PDFDocument.create();
  pdf.setTitle(`Practice wages statement ${statement.month}`);
  pdf.setCreator('AVGC CRM practice');
  const font = await pdf.embedFont(StandardFonts.Helvetica);
  const bold = await pdf.embedFont(StandardFonts.HelveticaBold);
  let page = pdf.addPage(PAGE);
  let y = 0;
  const at = (text: string, x: number, options: { font?: typeof font; size?: number; red?: boolean } = {}) =>
    page.drawText(text, { x, y, size: options.size ?? SIZE, font: options.font ?? font, color: options.red ? rgb(0.64, 0.15, 0.12) : rgb(0, 0, 0) });
  const right = (text: string, edge: number) => at(text, edge - font.widthOfTextAtSize(text, SIZE));
  const top = () => {
    y = 578; at('PRACTICE: MADE UP BY THE CRM FROM THE SHEET SENT. NOT FROM THE PAYROLL BUREAU, AND NOT ANYONE\'S REAL PAY.', 18, { font: bold, red: true });
    y = 562; at('Practice Payroll', 18); at(company, 362);
    y = 548; at('Company Wages Statement For:', 316); at(ukDate(statement.payDate), 461); at('to', 513); at(ukDate(statement.payDate), 534); at('Period:', 603); at(String(statement.period), 639);
    y = 521; at('--------National Insurance--------', 432); at('--------------------Pension-------------------', 672);
    y = 509; HEADINGS.forEach((heading, i) => right(heading, EDGES[i]));
    y = 507;
  };
  const totals = (p: Omit<PretendPerson, 'number' | 'name' | 'lines' | 'taxCode'>, taxCode: string | null) => {
    right(printMoney(p.gross), EDGES[0]); right(printMoney(0), EDGES[1]); right(printMoney(p.net), EDGES[2]);
    right(printMoney(p.employeeNi), EDGES[3]); right(printMoney(p.employerNi), EDGES[4]); right(printMoney(p.employeeNi + p.employerNi), EDGES[5]);
    if (taxCode) right(taxCode, EDGES[6]);
    right(printMoney(p.tax), EDGES[7]); right(printMoney(p.employeePension), EDGES[8]); right(printMoney(p.employerPension), EDGES[9]);
    right(printMoney(p.employeePension + p.employerPension), EDGES[10]);
  };

  top();
  for (const person of statement.people) {
    if (y - (person.lines.length * 11 + 50) < 40) { page = pdf.addPage(PAGE); top(); }
    for (const line of person.lines) {
      y -= 11;
      at(line.label, 24);
      if (line.rate !== null) right(line.rate.toFixed(2), 210);
      right(printMoney(line.hours !== null ? Math.round(line.hours * 100) : line.pence), 264);
      right(printMoney(line.pence), EDGES[0]);
    }
    y -= 30;
    at('Employee Totals', 24); at(person.number, 102); at(person.name, 150);
    totals(person, person.taxCode);
    y -= 20;
  }
  if (y < 70) { page = pdf.addPage(PAGE); top(); }
  const add = (pick: (p: PretendPerson) => number) => statement.people.reduce((sum, p) => sum + pick(p), 0);
  y -= 25;
  at('Overall Totals for', 36); at(company, 120);
  totals({
    gross: add(p => p.gross), net: add(p => p.net), tax: add(p => p.tax), employeeNi: add(p => p.employeeNi), employerNi: add(p => p.employerNi),
    employeePension: add(p => p.employeePension), employerPension: add(p => p.employerPension),
  }, null);
  return pdf.save();
}
