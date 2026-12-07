// The payroll bureau's Company Wages Statement.
//
// Each month the bureau sends back a PDF: for each person the pay lines (hours
// at a rate, holiday pay, salary, a student loan) and a totals row of gross
// pay, net pay, National Insurance, tax and pension. This file reads that PDF
// and gives Wages in Sage the three figures it needs for each person: net pay,
// their part of the payment to HMRC, and their part of the pension payment.
//
// The PDF is read by position, not in reading order: the numbers sit in
// right-aligned columns under the headings, and an empty cell leaves nothing
// in the text to show it was there. Nothing is taken on trust. Each person's
// row has to add up, and the people have to add up to the statement's own
// totals, or nothing is used.
//
// Amounts are whole pence throughout.

import { getDocumentProxy } from 'unpdf';
import { StaffAdminError, hoursNumber, listStaff, payMonth, payrollSheet, type StaffRecord } from './admin';
import { isDate, isMonth } from './time';
import { TITLES, loadFigures, money, pounds, saveFigures, words } from './wages';

// ---- Reading the PDF ----

/** A piece of text on a page: where it starts, where it ends, and how far up the page it is. */
export interface PdfItem { page: number; x: number; right: number; y: number; text: string }

export async function readPdfItems(bytes: ArrayBuffer | Uint8Array): Promise<PdfItem[]> {
  const pdf = await getDocumentProxy(bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes));
  const items: PdfItem[] = [];
  for (let page = 1; page <= pdf.numPages; page++) {
    const content = await (await pdf.getPage(page)).getTextContent();
    for (const item of content.items as any[]) {
      const text = String(item.str ?? '').trim();
      if (text) items.push({ page, x: item.transform[4], right: item.transform[4] + item.width, y: item.transform[5], text });
    }
  }
  return items;
}

// ---- The statement ----

/** The column headings, left to right, and what each is called here. */
const HEADINGS = ['Gross Pay', 'Net Adjust', 'Net Pay', 'Employee', 'Employer', 'Total NI', 'Tax Code', 'Tax', 'Employee', 'Employer', 'Total Pension'];
const KEYS = ['gross', 'netAdjust', 'net', 'employeeNi', 'employerNi', 'totalNi', 'taxCode', 'tax', 'employeePension', 'employerPension', 'totalPension'] as const;
type Amounts = Partial<Record<(typeof KEYS)[number], number>>;

const ROW = 3;     // text within this of the same height is on one row (rows are 11 apart)
const EDGE = 12;   // a number belongs to the column whose right edge is within this (columns are 36 or more apart)
const MONEY = /^-?(\d{1,3}(,\d{3})+|\d+)\.\d\d-?$/;
/** Deductions that are paid over to HMRC with the tax. */
const LOAN = /(student|post\s*grad\w*|\bPG)\s*loan|\bPGL\b/i;

export interface StatementLine {
  label: string;          // "Hours Rate 1", "Holiday Pay", "Salary", "Student Loan"
  rate: number | null;    // pence an hour
  units: number | null;   // hours, or the amount again
  gross: number;          // added to gross pay
  adjust: number;         // taken off after tax
}

export interface StatementPerson {
  number: string;         // the bureau's number for the person
  name: string;           // as printed: title, forenames, surname
  lines: StatementLine[];
  gross: number; net: number; tax: number;
  employeeNi: number; employerNi: number; employeePension: number; employerPension: number;
  loans: number;          // student loan, paid to HMRC
  /** Their part of the payment to HMRC: tax, both lots of National Insurance, student loan. Can be negative (a tax refund). */
  hmrc: number;
  /** Their part of the payment to the pension provider: theirs and the employer's. */
  pension: number;
  notes: string[];
}

export interface Statement {
  payDate: string;        // YYYY-MM-DD
  month: string;          // the pay month the figures belong to
  people: StatementPerson[];
  totals: { gross: number; net: number; hmrc: number; pension: number };
}

const toPence = (text: string) => {
  const [whole, part] = text.replace(/[-,]/g, '').split('.');
  return (/^-|-$/.test(text) ? -1 : 1) * (Number(whole) * 100 + Number(part));
};
const sum = <T>(list: T[], pick: (item: T) => number) => list.reduce((total, item) => total + pick(item), 0);

/** Text grouped into the rows it is printed in, top to bottom, each row left to right. */
function rowsOf(items: PdfItem[]): PdfItem[][] {
  const rows: PdfItem[][] = [];
  for (const item of [...items].sort((a, b) => a.page - b.page || b.y - a.y)) {
    const row = rows[rows.length - 1];
    if (row && row[0].page === item.page && Math.abs(row[0].y - item.y) <= ROW) row.push(item);
    else rows.push([item]);
  }
  return rows.map(row => row.sort((a, b) => a.x - b.x));
}

const columnOf = (columns: number[], right: number) => {
  let best = -1;
  columns.forEach((edge, i) => {
    if (Math.abs(edge - right) <= EDGE && (best < 0 || Math.abs(edge - right) < Math.abs(columns[best] - right))) best = i;
  });
  return best;
};

const unreadable = (what: string) =>
  new StaffAdminError(`The statement did not read cleanly: ${what}. Nothing has been taken from it. Type the figures in instead.`);

export function parseWagesStatement(items: PdfItem[]): Statement {
  let columns: number[] | null = null;   // the right edge of each column on the page being read
  let columnsPage = 0;
  let payDate = '';
  let pending: StatementLine[] = [];
  let overall: Amounts | null = null;
  const people: StatementPerson[] = [];

  /** The numbers on a totals row by column, and the text that is not a number. */
  const cells = (row: PdfItem[]) => {
    const amounts: Amounts = {};
    const other: PdfItem[] = [];
    for (const item of row) {
      if (!MONEY.test(item.text)) { other.push(item); continue; }
      const key = KEYS[columnOf(columns!, item.right)];
      if (!key || key === 'taxCode' || key in amounts) throw unreadable(`${item.text} is not under any of the column headings`);
      amounts[key] = toPence(item.text);
    }
    return { amounts, other };
  };

  for (const row of rowsOf(items)) {
    const texts = row.map(item => item.text);
    if (texts.includes('Company Wages Statement For:')) {
      // "For: 27/11/2026 to 27/11/2026": the second date is the day the pay is for
      const dates = texts.map(text => /^(\d\d)\/(\d\d)\/(\d{4})$/.exec(text)).filter(Boolean).map(d => `${d![3]}-${d![2]}-${d![1]}`);
      if (!payDate && dates.length) payDate = dates[dates.length - 1];
      continue;
    }
    if (texts.includes('Gross Pay') && texts.includes('Net Pay')) {
      if (texts.join('|') !== HEADINGS.join('|')) throw unreadable('its column headings are not the ones expected');
      columns = row.map(item => item.right);
      columnsPage = row[0].page;
      continue;
    }
    if (!columns || row[0].page !== columnsPage) continue;   // above the headings of its page

    const label = row[0].text;
    if (label.startsWith('Overall Totals')) {
      overall = cells(row.slice(1)).amounts;
      break;   // what follows is the summary page
    }
    if (label === 'Employee Totals') {
      const { amounts, other } = cells(row.slice(1));
      // The tax code sits between the National Insurance and tax columns; the rest is the number and the name
      const before = other.filter(item => item.x < columns![5]);
      const number = before.find(item => /^\d+$/.test(item.text));
      const name = before.filter(item => item !== number).map(item => item.text).join(' ').replace(/\s+/g, ' ').replace(/\s*-\s*/g, '-').trim();
      if (!name) throw unreadable('a totals row has no name on it');
      const a = (key: keyof Amounts) => amounts[key] ?? 0;
      if (amounts.gross === undefined || amounts.net === undefined) throw unreadable(`the row for ${name} has no gross or net pay`);
      if (a('totalNi') !== a('employeeNi') + a('employerNi')) throw unreadable(`the National Insurance for ${name} does not add up`);
      if (a('totalPension') !== a('employeePension') + a('employerPension')) throw unreadable(`the pension for ${name} does not add up`);

      const lines = pending;
      pending = [];
      const loans = sum(lines.filter(line => LOAN.test(line.label)), line => line.adjust);
      const notes: string[] = [];
      const paid = sum(lines, line => line.gross);
      if (paid !== a('gross')) notes.push(`The pay lines add up to ${money(paid)} but the gross pay is ${money(a('gross'))}.`);
      // Gross less tax, National Insurance, pension and student loan should be the net pay
      const rest = a('gross') - a('tax') - a('employeeNi') - a('employeePension') - loans - a('net');
      if (rest !== 0) {
        const named = lines.filter(line => line.adjust && !LOAN.test(line.label)).map(line => line.label);
        notes.push(`${money(Math.abs(rest))} was ${rest > 0 ? 'taken off' : 'added to'} the pay that is not tax, National Insurance, pension or a student loan${named.length ? ` (${named.join(', ')})` : ''}. It is not in these figures.`);
      }
      people.push({
        number: number?.text ?? '', name, lines,
        gross: a('gross'), net: a('net'), tax: a('tax'),
        employeeNi: a('employeeNi'), employerNi: a('employerNi'), employeePension: a('employeePension'), employerPension: a('employerPension'),
        loans, hmrc: a('tax') + a('totalNi') + loans, pension: a('totalPension'), notes,
      });
      continue;
    }
    if (MONEY.test(label)) continue;

    // A pay line: what it is, perhaps a rate and hours, and an amount under Gross Pay or Net Adjust
    const line: StatementLine = { label, rate: null, units: null, gross: 0, adjust: 0 };
    const leading: PdfItem[] = [];
    let amounts = 0;
    for (const item of row.slice(1)) {
      if (!MONEY.test(item.text)) continue;
      const column = columnOf(columns, item.right);
      if (column === 0) { line.gross += toPence(item.text); amounts++; }
      else if (column === 1) { line.adjust += toPence(item.text); amounts++; }
      else if (item.right < columns[0] - EDGE) leading.push(item);
    }
    if (!amounts) continue;   // the page footer, or a name that ran on to a second line
    if (leading.length > 1) line.rate = toPence(leading[0].text);
    if (leading.length) line.units = toPence(leading[leading.length - 1].text) / 100;
    pending.push(line);
  }

  if (!columns || !people.length) {
    throw new StaffAdminError('That is not a Company Wages Statement from the payroll bureau. It is the PDF headed "Company Wages Statement" with a row of totals for each person.');
  }
  if (!payDate) throw unreadable('the date it is for was not found');
  if (!overall) throw unreadable('its Overall Totals row was not found, so it may not be complete');
  const checks: [keyof Amounts, string][] = [
    ['gross', 'gross pay'], ['net', 'net pay'], ['tax', 'tax'], ['employeeNi', 'employee National Insurance'],
    ['employerNi', 'employer National Insurance'], ['employeePension', 'employee pension'], ['employerPension', 'employer pension'],
  ];
  for (const [key, what] of checks) {
    const added = sum(people, person => person[key as keyof StatementPerson] as number);
    if (added !== (overall[key] ?? 0)) throw unreadable(`the people on it add up to ${money(added)} of ${what} but its own total is ${money(overall[key] ?? 0)}`);
  }

  return {
    payDate, month: payDate.slice(0, 7), people,
    totals: { gross: sum(people, p => p.gross), net: sum(people, p => p.net), hmrc: sum(people, p => p.hmrc), pension: sum(people, p => p.pension) },
  };
}

// ---- Whose row is it? ----

type Named = Pick<StaffRecord, 'id' | 'first_name' | 'surname'>;

/**
 * Match a name as the bureau prints it ("MISS JEMIMA ROSE LANE") to the staff
 * list: the surname at the end, and the first name among the forenames, or
 * the first forename a longer or shorter form of it (Jem, Jemima). Two people
 * fitting equally well is no match.
 */
export function matchStatementName<T extends Named>(name: string, staff: T[]): T | null {
  const tokens = words(name).filter(token => !TITLES.has(token));
  const fits: { person: T; exact: boolean }[] = [];
  for (const person of staff) {
    const surname = words(person.surname);
    const first = words(person.first_name)[0];
    if (!surname.length || !first || tokens.length <= surname.length) continue;
    if (!surname.every((part, i) => tokens[tokens.length - surname.length + i] === part)) continue;
    const forenames = tokens.slice(0, -surname.length);
    const exact = forenames.includes(first);
    const close = first.length <= 2 ? forenames[0][0] === first[0]
      : Math.min(first.length, forenames[0].length) >= 3 && (forenames[0].startsWith(first) || first.startsWith(forenames[0]));
    if (exact || close) fits.push({ person, exact });
  }
  const best = fits.some(fit => fit.exact) ? fits.filter(fit => fit.exact) : fits;
  return best.length === 1 ? best[0].person : null;
}

const onPayroll = async (db: any) => (await listStaff(db, { includeInactive: true })).filter(person => person.employment === 'payroll');

/**
 * Who each row of a statement most likely is: by the bureau's number where it
 * has been seen before, otherwise by name. Null where there is no one clear
 * answer; the person reading it chooses.
 */
export async function suggestStaff(db: any, rows: { number: string; name: string }[]): Promise<{ staff: StaffRecord[]; suggested: (number | null)[] }> {
  const staff = await onPayroll(db);
  const known = new Map<string, number>(
    (((await db.prepare(`SELECT payroll_number, staff_id FROM staff_payroll_numbers`).all()).results || []) as { payroll_number: string; staff_id: number }[])
      .map(row => [row.payroll_number, row.staff_id]),
  );
  const byNumber = rows.map(row => staff.find(person => person.id === known.get(row.number))?.id ?? null);
  const free = staff.filter(person => !byNumber.includes(person.id));
  const suggested = rows.map((row, i) => byNumber[i] ?? matchStatementName(row.name, free)?.id ?? null);
  // One person cannot be two rows
  return { staff, suggested: suggested.map(id => (id !== null && suggested.filter(other => other === id).length > 1 ? null : id)) };
}

// ---- What is shown before anything is saved ----

export interface ReviewRow {
  number: string; name: string;
  net: number; hmrc: number; pension: number;
  paid: string;        // "100 hours at £12.50, Holiday Pay £100.00"
  notes: string[];
}
export interface Review { month: string; payDate: string; rows: ReviewRow[]; notes: string[] }

const describeLine = (line: StatementLine) =>
  /^Hours/i.test(line.label) && line.units !== null
    ? `${hoursNumber(line.units)} hours${line.rate ? ` at ${money(line.rate)}` : ''}`
    : `${line.label} ${money(line.gross || line.adjust)}`;

/**
 * A statement laid out for checking. Where the month's hours went to the
 * bureau from here, what it paid is compared with what it was sent.
 */
export async function reviewStatement(db: any, statement: Statement): Promise<Review> {
  const rows: ReviewRow[] = statement.people.map(person => ({
    number: person.number, name: person.name, net: person.net, hmrc: person.hmrc, pension: person.pension,
    paid: person.lines.map(describeLine).join(', '), notes: [...person.notes],
  }));
  const notes: string[] = [];

  const sent = (await payMonth(db, statement.month)).closed;
  if (sent) {
    const { suggested } = await suggestStaff(db, rows);
    const sheet = await payrollSheet(db, sent.from_date, sent.to_date, { withPay: true, month: statement.month });
    statement.people.forEach((person, i) => {
      if (suggested[i] === null) return;
      const lines = sheet.lines.filter(line => line.staffId === suggested[i]);
      if (!lines.length) { rows[i].notes.push('Not on the sheet sent to payroll.'); return; }
      const hourLines = person.lines.filter(line => /^Hours/i.test(line.label));
      if (!lines.some(line => line.basis === 'salaried')) {
        const hoursSent = sum(lines, line => line.hours);
        const hoursPaid = sum(hourLines, line => line.units ?? 0);
        if (Math.abs(hoursSent - hoursPaid) > 0.005) rows[i].notes.push(`Paid for ${hoursNumber(hoursPaid)} hours; the sheet sent to payroll said ${hoursNumber(hoursSent)}.`);
        const rates = (list: number[]) => [...new Set(list)].sort((a, b) => a - b);
        const ratesSent = rates(lines.filter(line => line.hours > 0 && line.rate !== null).map(line => Math.round(line.rate! * 100)));
        const ratesPaid = rates(hourLines.filter(line => line.units && line.rate !== null).map(line => line.rate!));
        if (ratesSent.length && ratesPaid.length && ratesSent.join() !== ratesPaid.join()) {
          rows[i].notes.push(`Paid at ${ratesPaid.map(money).join(' and ')} an hour; the sheet said ${ratesSent.map(money).join(' and ')}.`);
        }
      }
      const holidaySent = sum(lines, line => line.holidayPence);
      const holidayPaid = sum(person.lines.filter(line => /^Holiday/i.test(line.label)), line => line.gross);
      if (holidaySent !== holidayPaid) rows[i].notes.push(`Holiday pay of ${money(holidayPaid)}; the sheet said ${money(holidaySent)}.`);
    });
    const missing = new Map<number, { name: string; hours: number }>();
    for (const line of sheet.lines) {
      if (suggested.includes(line.staffId) || !(line.hours > 0 || line.holidayPence > 0)) continue;
      missing.set(line.staffId, { name: line.name, hours: (missing.get(line.staffId)?.hours ?? 0) + line.hours });
    }
    for (const person of missing.values()) notes.push(`${person.name} is on the sheet sent to payroll (${hoursNumber(person.hours)} hours) but not on the statement.`);
  }
  return { month: statement.month, payDate: statement.payDate, rows, notes };
}

/** The review as it comes back from the page with the choice of who is who. */
export function parseReview(json: unknown): Review {
  const again = () => new StaffAdminError('The statement has to be read again: choose the file and press Read the statement.');
  let raw: any;
  try { raw = JSON.parse(String(json ?? '')); } catch { throw again(); }
  if (!raw || !isMonth(raw.month) || !isDate(raw.payDate) || !Array.isArray(raw.rows) || !raw.rows.length || raw.rows.length > 300) throw again();
  const strings = (list: unknown) => (Array.isArray(list) ? list.slice(0, 20).map(note => String(note).slice(0, 300)) : []);
  const rows: ReviewRow[] = raw.rows.map((row: any) => {
    const whole = [row?.net, row?.hmrc, row?.pension].every(Number.isSafeInteger);
    if (!whole || row.net < 0 || row.pension < 0 || typeof row.name !== 'string' || !row.name.trim()) throw again();
    return {
      number: String(row.number ?? '').slice(0, 20), name: row.name.slice(0, 80), net: row.net, hmrc: row.hmrc, pension: row.pension,
      paid: String(row.paid ?? '').slice(0, 300), notes: strings(row.notes),
    };
  });
  return { month: raw.month, payDate: raw.payDate, rows, notes: strings(raw.notes) };
}

// ---- Taking the figures in ----

/**
 * Make a statement the month's figures. Everyone on it has to be placed on
 * the staff list; anyone with figures for the month who is not on it has them
 * cleared, so the month adds up to the statement. The same rules hold as for
 * figures typed in: nothing already recorded in Sage is changed.
 */
export async function importStatement(db: any, review: Review, choices: unknown[], by: string, now: Date = new Date()): Promise<void> {
  const staff = await onPayroll(db);
  const chosen = review.rows.map((row, i) => {
    const person = staff.find(s => s.id === Number(choices[i]));
    if (!person) throw new StaffAdminError(`Choose who ${row.name} is on the staff list. If they are not on it yet, add them on the People page, then read the statement again.`);
    return person;
  });
  chosen.forEach((person, i) => {
    const again = chosen.indexOf(person);
    if (again !== i) throw new StaffAdminError(`${person.first_name} ${person.surname} is chosen for both ${review.rows[again].name} and ${review.rows[i].name}.`);
  });

  const entries = review.rows.map((row, i) => ({ staffId: chosen[i].id, net: pounds(row.net), tax: pounds(row.hmrc), pension: pounds(row.pension) }));
  for (const staffId of (await loadFigures(db, review.month)).keys()) {
    if (!chosen.some(person => person.id === staffId)) entries.push({ staffId, net: '', tax: '', pension: '' });
  }
  await saveFigures(db, review.month, entries, by, now);

  // Remember the bureau's number for each person, for next month
  const statements: any[] = [];
  review.rows.forEach((row, i) => {
    if (!row.number) return;
    statements.push(
      db.prepare(`DELETE FROM staff_payroll_numbers WHERE payroll_number = ? OR staff_id = ?`).bind(row.number, chosen[i].id),
      db.prepare(`INSERT INTO staff_payroll_numbers (payroll_number, staff_id, set_by, set_at) VALUES (?, ?, ?, ?)`).bind(row.number, chosen[i].id, by, now.toISOString()),
    );
  });
  statements.push(
    db.prepare(`INSERT INTO audit_log (user_email, action, entity_type, entity_id, details) VALUES (?, 'wages_statement_taken_in', 'staff_wage_figures', NULL, ?)`)
      .bind(by, JSON.stringify({
        month: review.month, pay_date: review.payDate, people: review.rows.length,
        net: sum(review.rows, r => r.net), hmrc: sum(review.rows, r => r.hmrc), pension: sum(review.rows, r => r.pension),
      })),
  );
  await db.batch(statements);
}
