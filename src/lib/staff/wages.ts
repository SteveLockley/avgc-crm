// Wages in Sage.
//
// Staff are paid by bank transfer. In Sage each transfer is an Other Payment
// from the current account under one of two headings, Club house Wages or
// Course Wages, and the monthly payments to HMRC and the pension provider are
// split between the same two. This file works out which heading each payment
// belongs under from the person's department, checks what Sage holds against
// that, and records a month's payments in Sage, once.
//
// The month's figures come from the payroll bureau's report: for each person
// the net pay, their share of the HMRC payment and their share of the pension
// payment. Everything else follows from those and the staff list.
//
// Amounts are whole pence throughout. Nothing here writes to Sage except
// recordInSage, and only when the mode is 'test' or 'live'.

import { createSageClient, type SageRole } from '../sage';
import { StaffAdminError, listStaff, type StaffRecord } from './admin';
import { addDays, isDate } from './time';

export const BANK_NOMINAL = 1200;             // the current account the transfers leave from
export const PAYMENT_METHOD = 'CREDIT_DEBIT'; // as the entries keyed by hand carry
export const NO_TAX = 'GB_NO_TAX';
export const REFERENCE_MAX = 25;              // the length of a bank narrative
export const MATCH_DAYS = 10;                 // how far from our date a Sage entry can be and still be the same payment
export const LIVE_CONFIRM = 'RECORD IN SAGE';
const CLAIM_MINUTES = 10;

export type Kind = 'pay' | 'advance' | 'hmrc' | 'pension';
export type WagesMode = 'dry_run' | 'test' | 'live';

/** What the two monthly payments to outside bodies look like on a bank statement. */
export const DUES: Record<'hmrc' | 'pension', { label: string; payee: RegExp; reference: string }> = {
  hmrc: { label: 'HMRC', payee: /^HMRC\b/i, reference: 'HMRC PAYE/NIC' },
  pension: { label: 'Pension (NEST)', payee: /^NEST\b/i, reference: 'NEST' },
};

// ---- Money and months ----

/** "1,304.16" or "£1304.16" to pence. Blank is nothing. */
export function toPence(value: unknown, label = 'The amount'): number {
  const raw = String(value ?? '').replace(/[£,\s]/g, '');
  if (raw === '') return 0;
  if (!/^\d+(\.\d{1,2})?$/.test(raw)) throw new StaffAdminError(`${label} must be an amount in pounds and pence, such as 1304.16.`);
  const [pounds, pennies = ''] = raw.split('.');
  return Number(pounds) * 100 + Number(pennies.padEnd(2, '0'));
}

/** Pence from a figure Sage sends, which is a string or number in pounds. */
export const sagePence = (value: unknown) => Math.round(Number(value ?? 0) * 100);

export const pounds = (pence: number) => (pence / 100).toFixed(2);
export const money = (pence: number) =>
  '£' + (pence / 100).toLocaleString('en-GB', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

export const isMonth = (value: unknown): value is string =>
  typeof value === 'string' && /^\d{4}-(0[1-9]|1[0-2])$/.test(value);

export function monthBounds(month: string): { from: string; to: string } {
  const [year, m] = month.split('-').map(Number);
  const last = new Date(Date.UTC(year, m, 0)).getUTCDate();
  return { from: `${month}-01`, to: `${month}-${String(last).padStart(2, '0')}` };
}

export function shiftMonth(month: string, by: number): string {
  const [year, m] = month.split('-').map(Number);
  return new Date(Date.UTC(year, m - 1 + by, 1)).toISOString().slice(0, 7);
}

/** "Nov 26" */
export function monthLabel(month: string, style: 'short' | 'long' = 'short'): string {
  const date = new Date(`${month}-01T12:00:00Z`);
  return style === 'long'
    ? date.toLocaleDateString('en-GB', { month: 'long', year: 'numeric', timeZone: 'UTC' })
    : `${date.toLocaleDateString('en-GB', { month: 'short', timeZone: 'UTC' })} ${month.slice(2, 4)}`;
}

/** Share a total between headings in proportion to their weights, to the penny (largest remainders get the odd pence). */
export function splitProRata(total: number, weights: { nominal_code: number; pence: number }[]): Line[] {
  const sum = weights.reduce((s, w) => s + w.pence, 0);
  if (sum <= 0 || total <= 0) return [];
  const shares = weights.filter(w => w.pence > 0).map(w => {
    const exact = (total * w.pence) / sum;
    return { nominal_code: w.nominal_code, pence: Math.floor(exact), remainder: exact - Math.floor(exact) };
  });
  let left = total - shares.reduce((s, x) => s + x.pence, 0);
  for (const share of [...shares].sort((a, b) => b.remainder - a.remainder || a.nominal_code - b.nominal_code)) {
    if (left <= 0) break;
    share.pence++; left--;
  }
  return shares.map(({ nominal_code, pence }) => ({ nominal_code, pence })).sort((a, b) => a.nominal_code - b.nominal_code);
}

// ---- Headings ----

export interface Heading { department: string; nominal_code: number; ledger_name: string; staff_only: number }
export interface Line { nominal_code: number; pence: number }

export async function loadHeadings(db: any): Promise<Heading[]> {
  return ((await db.prepare(`SELECT department, nominal_code, ledger_name, staff_only FROM staff_wage_headings ORDER BY nominal_code, department`).all()).results || []) as Heading[];
}

export function headingFor(person: Pick<StaffRecord, 'department'>, headings: Heading[]): Heading | null {
  return headings.find(h => h.department === person.department) ?? null;
}

const headingName = (nominal: number, headings: Heading[]) =>
  headings.find(h => h.nominal_code === nominal)?.ledger_name ?? String(nominal);

// ---- Whose payment is it? ----

type Payee = Pick<StaffRecord, 'id' | 'first_name' | 'surname' | 'bank_names'>;

const squash = (text: string) => text.toUpperCase().replace(/[^A-Z0-9]/g, '');
const words = (text: string) => text.toUpperCase().split(/[^A-Z]+/).filter(Boolean);
const TITLES = new Set(['MR', 'MRS', 'MS', 'MISS', 'DR']);

/** The names a person's payments carry on the bank statement, as entered on their record. */
export function bankNames(person: Pick<StaffRecord, 'bank_names'>): string[] {
  return String(person.bank_names || '').split(/[,;\n]/).map(name => name.trim()).filter(name => squash(name).length >= 4);
}

/**
 * Match a bank narrative such as "H BAKER AVGC Oct Wages" to a person. The
 * name on their record for bank payments wins; failing that, the surname with
 * the first name or its initial in front of it. Two people fitting is no match.
 */
export function matchPayee<T extends Payee>(reference: string, staff: T[]): { staff: T | null; how: 'bank-name' | 'name' | 'ambiguous' | 'none' } {
  const flat = squash(reference);
  let best: { person: T; length: number }[] = [];
  for (const person of staff) {
    for (const name of bankNames(person)) {
      const key = squash(name);
      if (!flat.startsWith(key)) continue;
      if (!best.length || key.length > best[0].length) best = [{ person, length: key.length }];
      else if (key.length === best[0].length && !best.some(b => b.person.id === person.id)) best.push({ person, length: key.length });
    }
  }
  if (best.length === 1) return { staff: best[0].person, how: 'bank-name' };
  if (best.length > 1) return { staff: null, how: 'ambiguous' };

  const tokens = words(reference).filter(token => !TITLES.has(token));
  const fits = staff.filter(person => {
    const surname = words(person.surname);
    const first = words(person.first_name)[0];
    if (!surname.length || !first) return false;
    const at = tokens.findIndex((_, i) => surname.every((part, j) => tokens[i + j] === part));
    if (at < 0) return false;
    // Before the surname: the first name, or initials starting with its first letter ("J", "JA")
    return tokens.slice(0, at).some(token => token === first || (token.length <= 2 && token[0] === first[0]));
  });
  if (fits.length === 1) return { staff: fits[0], how: 'name' };
  return { staff: null, how: fits.length > 1 ? 'ambiguous' : 'none' };
}

/**
 * The reference a payment we record carries: the person's bank name, then what
 * it is. Never longer than a bank narrative: a name too long for that gives way
 * to initial and surname, which still reads back as the same person.
 */
export function payReference(person: Payee, month: string, kind: 'pay' | 'advance'): string {
  const suffix = kind === 'pay' ? ` ${monthLabel(month)} Pay` : ' Pay Advance';
  const room = REFERENCE_MAX - suffix.length;
  const short = `${person.first_name.slice(0, 1)} ${person.surname}`.trim().toUpperCase();
  const name = [bankNames(person)[0], short].find(candidate => candidate && candidate.length <= room) ?? short;
  return name.slice(0, room).trimEnd() + suffix;
}

// ---- What Sage holds ----

export interface SagePayment {
  id: string;
  date: string;
  reference: string;
  pence: number;
  bankNominal: number | null;
  editable: boolean;
  lines: { nominal_code: number | null; ledger_name: string; pence: number }[];
}

/** "Course Wages (7010)" to 7010 */
export function nominalFromName(name: string | null | undefined): number | null {
  const found = /\((\d{3,5})\)\s*$/.exec(name ?? '');
  return found ? Number(found[1]) : null;
}

export function normaliseSagePayment(raw: any): SagePayment {
  return {
    id: String(raw.id),
    date: raw.date,
    reference: raw.reference ?? raw.displayed_as ?? '',
    pence: sagePence(raw.total_amount),
    bankNominal: nominalFromName(raw.bank_account?.displayed_as),
    editable: !!raw.editable,
    lines: (raw.payment_lines ?? []).map((line: any) => ({
      nominal_code: nominalFromName(line.ledger_account?.displayed_as),
      ledger_name: String(line.ledger_account?.displayed_as ?? '').replace(/\s*\(\d+\)\s*$/, ''),
      pence: sagePence(line.total_amount),
    })),
  };
}

/** The reading and writing this file needs from Sage. The real client, or a stand-in under test. */
export interface SageLike {
  role: SageRole;
  getAll(path: string, params?: Record<string, string>): Promise<any[]>;
  post(path: string, body: unknown): Promise<any>;
}

export function sageFor(env: any, role: SageRole): { reader: SageLike; writer: SageLike } {
  return { reader: createSageClient(env, { role }) as SageLike, writer: createSageClient(env, { role, allowWrites: true }) as SageLike };
}

/** Every Other Payment in Sage between two dates (one request for a month at the club's volume). */
export async function fetchSagePayments(sage: SageLike, from: string, to: string): Promise<SagePayment[]> {
  const raw = await sage.getAll('/other_payments', { from_date: from, to_date: to, transaction_type_id: 'OTHER_PAYMENT', attributes: 'all' });
  return raw.filter(p => p.date >= from && p.date <= to).map(normaliseSagePayment);
}

export type Verdict =
  | 'ok'              // under the heading the staff list says
  | 'wrong-heading'   // under the other wages heading
  | 'not-wages'       // paid to one of the staff, but not under a wages heading (expenses, say)
  | 'unknown-payee';  // under a wages heading, but not matched to anyone

export interface SageRow {
  payment: SagePayment;
  kind: 'staff' | 'hmrc' | 'pension' | 'unknown';
  staff: StaffRecord | null;
  expected: number | null;        // the heading it should be under (staff payments)
  expectedLines: Line[] | null;   // the split it should have (HMRC and pension), when the month's figures are entered
  verdict: Verdict;
  note: string;
}

export interface SageMonth { rows: SageRow[]; byHeading: { nominal_code: number; ledger_name: string; pence: number }[] }

/**
 * Pick the wage payments out of a month of Sage's Other Payments and say
 * whether each sits under the right heading. `dueSplits` is how the HMRC and
 * pension payments made in the month should divide, when that is known.
 */
export function checkSagePayments(
  payments: SagePayment[],
  staff: StaffRecord[],
  headings: Heading[],
  dueSplits: Partial<Record<'hmrc' | 'pension', Line[]>> = {},
  /** Sage ids of payments this system recorded for a person: no need to read the name. */
  known: Map<string, number> = new Map(),
): SageMonth {
  const wageNominals = new Set(headings.map(h => h.nominal_code));
  // Headings where a payment to someone not on the staff list is worth a look (not the cleaning heading, which suppliers share)
  const staffOnly = new Set(headings.filter(h => h.staff_only).map(h => h.nominal_code));
  const rows: SageRow[] = [];

  for (const payment of payments) {
    const onWages = payment.lines.some(line => line.nominal_code !== null && wageNominals.has(line.nominal_code));
    const due = (Object.keys(DUES) as ('hmrc' | 'pension')[]).find(key => DUES[key].payee.test(payment.reference.trim()));

    if (due) {
      if (!onWages) continue;   // a payment to HMRC that is not payroll, such as VAT
      const expectedLines = dueSplits[due] ?? null;
      const sameSplit = !expectedLines || sameLines(expectedLines, payment.lines);
      rows.push({
        payment, kind: due, staff: null, expected: null, expectedLines,
        verdict: sameSplit ? 'ok' : 'wrong-heading',
        note: !expectedLines ? 'No figures entered to check the split against'
          : sameSplit ? '' : `Should be ${expectedLines.map(l => `${money(l.pence)} ${headingName(l.nominal_code, headings)}`).join(' and ')}`,
      });
      continue;
    }

    const ours = staff.find(person => person.id === known.get(payment.id));
    const match = ours ? { staff: ours, how: 'bank-name' as const } : matchPayee(payment.reference, staff);
    if (!match.staff) {
      if (!payment.lines.some(line => line.nominal_code !== null && staffOnly.has(line.nominal_code))) continue;
      rows.push({
        payment, kind: 'unknown', staff: null, expected: null, expectedLines: null, verdict: 'unknown-payee',
        note: match.how === 'ambiguous' ? 'Fits more than one person on the staff list' : 'Not matched to anyone on the staff list',
      });
      continue;
    }

    const heading = headingFor(match.staff, headings);
    const nominals = [...new Set(payment.lines.map(line => line.nominal_code))];
    const verdict: Verdict = !onWages ? 'not-wages'
      : heading && nominals.length === 1 && nominals[0] === heading.nominal_code ? 'ok' : 'wrong-heading';
    rows.push({
      payment, kind: 'staff', staff: match.staff, expected: heading?.nominal_code ?? null, expectedLines: null, verdict,
      note: verdict === 'wrong-heading' ? (heading ? `Should be under ${heading.ledger_name}` : 'This person has no department, so no heading')
        : verdict === 'not-wages' ? 'Paid to one of the staff, but not under a wages heading' : '',
    });
  }

  const totals = new Map<number, number>();
  for (const row of rows) {
    for (const line of row.payment.lines) {
      if (line.nominal_code !== null && wageNominals.has(line.nominal_code)) totals.set(line.nominal_code, (totals.get(line.nominal_code) || 0) + line.pence);
    }
  }
  rows.sort((a, b) => a.payment.date.localeCompare(b.payment.date) || a.payment.reference.localeCompare(b.payment.reference));
  return {
    rows,
    byHeading: [...totals].sort((a, b) => a[0] - b[0]).map(([nominal_code, pence]) => ({ nominal_code, ledger_name: headingName(nominal_code, headings), pence })),
  };
}

function sameLines(expected: Line[], actual: { nominal_code: number | null; pence: number }[]): boolean {
  const sum = (lines: { nominal_code: number | null; pence: number }[]) => {
    const map = new Map<number | null, number>();
    for (const line of lines) map.set(line.nominal_code, (map.get(line.nominal_code) || 0) + line.pence);
    return map;
  };
  const a = sum(expected), b = sum(actual);
  return a.size === b.size && [...a].every(([nominal, pence]) => b.get(nominal) === pence);
}

// ---- The month's figures from the payroll bureau ----

export interface Figure {
  staff_id: number; net_pence: number; tax_pence: number; pension_pence: number; nominal_code: number;
}

export interface WagePayment {
  id: number; pay_month: string; kind: Kind; staff_id: number | null; pay_date: string; amount_pence: number;
  reference: string; lines: Line[]; note: string | null; created_by: string | null;
  claimed_at: string | null; sage_role: SageRole | null; sage_id: string | null; matched: number;
  posted_at: string | null; posted_by: string | null; error: string | null;
}

export async function listPayments(db: any, month: string): Promise<WagePayment[]> {
  const rows = ((await db.prepare(`SELECT * FROM staff_wage_payments WHERE pay_month = ? ORDER BY pay_date, id`).bind(month).all()).results || []) as any[];
  return rows.map(row => ({ ...row, lines: JSON.parse(row.lines) }));
}

/**
 * Save the bureau's figures for a month. A person's net pay is fixed once
 * their pay is in Sage, and the HMRC and pension columns once those payments are.
 */
export async function saveFigures(
  db: any,
  month: string,
  entries: { staffId: number; net: unknown; tax: unknown; pension: unknown }[],
  by: string,
  now: Date = new Date(),
): Promise<void> {
  if (!isMonth(month)) throw new StaffAdminError('Choose the pay month.');
  const [staff, headings, payments, existing] = await Promise.all([
    listStaff(db, { includeInactive: true }), loadHeadings(db), listPayments(db, month), loadFigures(db, month),
  ]);
  const paid = new Set(payments.filter(p => p.kind === 'pay').map(p => p.staff_id));
  const dueDone = { hmrc: payments.some(p => p.kind === 'hmrc'), pension: payments.some(p => p.kind === 'pension') };
  const advances = advanceTotals(payments);
  const statements = [];

  for (const entry of entries) {
    const person = staff.find(s => s.id === entry.staffId);
    if (!person) throw new StaffAdminError('One of the people on the form is no longer on the staff list.');
    const name = `${person.first_name} ${person.surname}`.trim();
    const figure = {
      net: toPence(entry.net, `Net pay for ${name}`),
      tax: toPence(entry.tax, `Tax and NI for ${name}`),
      pension: toPence(entry.pension, `Pension for ${name}`),
    };
    const before = existing.get(person.id);
    if (paid.has(person.id) && figure.net !== (before?.net_pence ?? 0)) {
      throw new StaffAdminError(`${name}'s pay for ${monthLabel(month, 'long')} is already in Sage, so the net pay can no longer be changed.`);
    }
    if (dueDone.hmrc && figure.tax !== (before?.tax_pence ?? 0)) throw new StaffAdminError(`The HMRC payment for ${monthLabel(month, 'long')} is already in Sage, so the tax and NI figures can no longer be changed.`);
    if (dueDone.pension && figure.pension !== (before?.pension_pence ?? 0)) throw new StaffAdminError(`The pension payment for ${monthLabel(month, 'long')} is already in Sage, so the pension figures can no longer be changed.`);
    if (figure.net < (advances.get(person.id) || 0) && figure.net > 0) {
      throw new StaffAdminError(`${name} has had ${money(advances.get(person.id)!)} in advances this month, which is more than the net pay entered.`);
    }

    if (!figure.net && !figure.tax && !figure.pension) {
      if (before) statements.push(db.prepare(`DELETE FROM staff_wage_figures WHERE pay_month = ? AND staff_id = ?`).bind(month, person.id));
      continue;
    }
    // The heading is set when the person first appears in the month and kept after that
    const heading = before?.nominal_code ?? headingFor(person, headings)?.nominal_code;
    if (!heading) throw new StaffAdminError(`${name} has no department, so there is no Sage heading for their pay. Set it on the People page.`);
    statements.push(db.prepare(
      `INSERT INTO staff_wage_figures (pay_month, staff_id, net_pence, tax_pence, pension_pence, nominal_code, entered_by, entered_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(pay_month, staff_id) DO UPDATE SET net_pence = excluded.net_pence, tax_pence = excluded.tax_pence,
         pension_pence = excluded.pension_pence, entered_by = excluded.entered_by, entered_at = excluded.entered_at`
    ).bind(month, person.id, figure.net, figure.tax, figure.pension, heading, by, now.toISOString()));
  }
  if (statements.length) await db.batch(statements);
}

export async function loadFigures(db: any, month: string): Promise<Map<number, Figure>> {
  const rows = ((await db.prepare(
    `SELECT staff_id, net_pence, tax_pence, pension_pence, nominal_code FROM staff_wage_figures WHERE pay_month = ?`
  ).bind(month).all()).results || []) as Figure[];
  return new Map(rows.map(row => [row.staff_id, row]));
}

const advanceTotals = (payments: WagePayment[]) => {
  const totals = new Map<number, number>();
  for (const p of payments) if (p.kind === 'advance' && p.staff_id) totals.set(p.staff_id, (totals.get(p.staff_id) || 0) + p.amount_pence);
  return totals;
};

/** Note an advance on a month's pay. It is recorded in Sage with the rest, under the person's heading. */
export async function addAdvance(
  db: any, month: string, input: { staffId: unknown; date: unknown; amount: unknown; note?: unknown }, by: string, now: Date = new Date(),
): Promise<void> {
  if (!isMonth(month)) throw new StaffAdminError('Choose the pay month.');
  const staffId = Number(input.staffId);
  const person = (await listStaff(db, { includeInactive: true })).find(s => s.id === staffId);
  if (!person) throw new StaffAdminError('Choose who the advance was paid to.');
  if (!isDate(input.date)) throw new StaffAdminError('Enter the day the advance was paid.');
  const amount = toPence(input.amount, 'The advance');
  if (amount <= 0) throw new StaffAdminError('Enter the amount of the advance.');
  const payments = await listPayments(db, month);
  if (payments.some(p => p.kind === 'pay' && p.staff_id === staffId)) {
    throw new StaffAdminError(`${person.first_name}'s pay for ${monthLabel(month, 'long')} is already in Sage. An advance now belongs to the next month.`);
  }
  const figure = (await loadFigures(db, month)).get(staffId);
  const already = advanceTotals(payments).get(staffId) || 0;
  if (figure && figure.net_pence > 0 && already + amount > figure.net_pence) {
    throw new StaffAdminError(`That would take ${person.first_name}'s advances to ${money(already + amount)}, more than the net pay of ${money(figure.net_pence)}.`);
  }
  const heading = figure?.nominal_code ?? headingFor(person, await loadHeadings(db))?.nominal_code;
  if (!heading) throw new StaffAdminError(`${person.first_name} has no department, so there is no Sage heading for their pay.`);
  const note = String(input.note ?? '').trim() || null;
  await db.prepare(
    `INSERT INTO staff_wage_payments (pay_month, kind, staff_id, pay_date, amount_pence, reference, lines, note, created_by, created_at)
     VALUES (?, 'advance', ?, ?, ?, ?, ?, ?, ?, ?)`
  ).bind(month, staffId, input.date, amount, payReference(person, month, 'advance'), JSON.stringify([{ nominal_code: heading, pence: amount }]), note, by, now.toISOString()).run();
}

/** Take back an advance entered by mistake. Not once it is in Sage. */
export async function removeAdvance(db: any, id: number): Promise<void> {
  const done = await db.prepare(
    `DELETE FROM staff_wage_payments WHERE id = ? AND kind = 'advance' AND sage_id IS NULL AND claimed_at IS NULL`
  ).bind(id).run();
  if (!done.meta.changes) throw new StaffAdminError('That advance is already in Sage and cannot be removed here.');
}

// ---- The month laid out: who is paid what, under which heading ----

export interface PlanRow {
  staff: StaffRecord;
  heading: Heading | null;
  figure: Figure | null;
  advances: WagePayment[];
  advancePence: number;
  toPay: number;                 // net pay less advances: the transfer on pay day
  reference: string;
  payment: WagePayment | null;   // set once the pay is in Sage (or on its way)
}

export interface DuePlan { kind: 'hmrc' | 'pension'; label: string; pence: number; lines: Line[]; reference: string; payment: WagePayment | null }

export interface Plan {
  month: string;
  rows: PlanRow[];
  byHeading: { nominal_code: number; ledger_name: string; net: number; tax: number; pension: number }[];
  totals: { net: number; advances: number; toPay: number; tax: number; pension: number };
  dues: DuePlan[];
  /** True once every person with pay due has it in Sage. */
  payDone: boolean;
}

export async function monthPlan(db: any, month: string): Promise<Plan> {
  if (!isMonth(month)) throw new StaffAdminError('Choose the pay month.');
  const [staff, headings, figures, payments] = await Promise.all([
    listStaff(db, { includeInactive: true }), loadHeadings(db), loadFigures(db, month), listPayments(db, month),
  ]);
  const rows: PlanRow[] = [];
  for (const person of staff) {
    const figure = figures.get(person.id) ?? null;
    const advances = payments.filter(p => p.kind === 'advance' && p.staff_id === person.id);
    const payment = payments.find(p => p.kind === 'pay' && p.staff_id === person.id) ?? null;
    // On the form: everyone on the payroll now, and anyone with something for the month
    if (!figure && !advances.length && !payment && !(person.active && person.employment === 'payroll')) continue;
    const advancePence = advances.reduce((sum, a) => sum + a.amount_pence, 0);
    const own = figure ? headings.find(h => h.nominal_code === figure.nominal_code && h.department === person.department)
      ?? { department: person.department || '', nominal_code: figure.nominal_code, ledger_name: headingName(figure.nominal_code, headings), staff_only: 1 } : headingFor(person, headings);
    rows.push({
      staff: person, heading: own, figure, advances, advancePence,
      toPay: Math.max(0, (figure?.net_pence ?? 0) - advancePence),
      reference: payReference(person, month, 'pay'), payment,
    });
  }
  rows.sort((a, b) => (a.heading?.nominal_code ?? 99999) - (b.heading?.nominal_code ?? 99999)
    || a.staff.first_name.localeCompare(b.staff.first_name) || a.staff.surname.localeCompare(b.staff.surname));

  const groups = new Map<number, { net: number; tax: number; pension: number }>();
  for (const row of rows) {
    if (!row.figure) continue;
    const group = groups.get(row.figure.nominal_code) ?? { net: 0, tax: 0, pension: 0 };
    group.net += row.figure.net_pence; group.tax += row.figure.tax_pence; group.pension += row.figure.pension_pence;
    groups.set(row.figure.nominal_code, group);
  }
  const byHeading = [...groups].sort((a, b) => a[0] - b[0]).map(([nominal_code, g]) => ({ nominal_code, ledger_name: headingName(nominal_code, headings), ...g }));
  const sum = (pick: (row: PlanRow) => number) => rows.reduce((total, row) => total + pick(row), 0);
  const totals = {
    net: sum(r => r.figure?.net_pence ?? 0), advances: sum(r => r.advancePence), toPay: sum(r => r.toPay),
    tax: sum(r => r.figure?.tax_pence ?? 0), pension: sum(r => r.figure?.pension_pence ?? 0),
  };
  const due = (kind: 'hmrc' | 'pension', pick: 'tax' | 'pension'): DuePlan => ({
    kind, label: DUES[kind].label, pence: totals[pick],
    lines: byHeading.filter(h => h[pick] > 0).map(h => ({ nominal_code: h.nominal_code, pence: h[pick] })),
    reference: `${DUES[kind].reference} ${monthLabel(month)}`.slice(0, REFERENCE_MAX),
    payment: payments.find(p => p.kind === kind) ?? null,
  });
  const owed = rows.filter(row => row.toPay > 0);
  return {
    month, rows, byHeading, totals, dues: [due('hmrc', 'tax'), due('pension', 'pension')],
    payDone: owed.length > 0 && owed.every(row => row.payment?.sage_id),
  };
}

// ---- Settings ----

export async function loadMode(db: any): Promise<WagesMode> {
  const row = await db.prepare(`SELECT value FROM app_settings WHERE key = 'staff_wages_mode'`).first() as { value: string } | null;
  return row?.value === 'live' || row?.value === 'test' ? row.value : 'dry_run';
}

export async function saveMode(db: any, mode: string): Promise<void> {
  if (!['dry_run', 'test', 'live'].includes(mode)) throw new StaffAdminError('Unknown setting.');
  await db.prepare(
    `INSERT INTO app_settings (key, value) VALUES ('staff_wages_mode', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`
  ).bind(mode).run();
}

// ---- Recording in Sage ----

interface SageIds { bank_account_id: string; ledger: Map<number, string> }

async function resolveSageIds(sage: SageLike, nominals: number[]): Promise<SageIds> {
  const [ledgerAccounts, bankAccounts] = await Promise.all([sage.getAll('/ledger_accounts'), sage.getAll('/bank_accounts')]);
  const ledger = new Map<number, string>();
  for (const account of ledgerAccounts) {
    const nominal = Number(account.nominal_code ?? nominalFromName(account.displayed_as));
    if (nominal) ledger.set(nominal, account.id);
  }
  const bank = bankAccounts.find((b: any) => nominalFromName(b.displayed_as) === BANK_NOMINAL || Number(b.nominal_code) === BANK_NOMINAL);
  if (!bank) throw new StaffAdminError(`The ${sage.role} Sage business has no bank account ${BANK_NOMINAL}.`);
  const missing = [...new Set(nominals)].filter(nominal => !ledger.has(nominal));
  if (missing.length) throw new StaffAdminError(`The ${sage.role} Sage business has no ledger account ${missing.join(', ')}.`);
  return { bank_account_id: bank.id, ledger };
}

export function toSagePayload(payment: { pay_date: string; reference: string; amount_pence: number; lines: Line[] }, ids: SageIds, detail: string) {
  return {
    other_payment: {
      transaction_type_id: 'OTHER_PAYMENT',
      bank_account_id: ids.bank_account_id,
      payment_method_id: PAYMENT_METHOD,
      date: payment.pay_date,
      reference: payment.reference,
      total_amount: pounds(payment.amount_pence),
      payment_lines: payment.lines.map(line => ({
        ledger_account_id: ids.ledger.get(line.nominal_code),
        details: detail,
        tax_rate_id: NO_TAX,
        net_amount: pounds(line.pence),
        tax_amount: '0.00',
        total_amount: pounds(line.pence),
      })),
    },
  };
}

interface Wanted {
  kind: Kind; staff: StaffRecord | null; pay_date: string; amount_pence: number; reference: string; lines: Line[];
  detail: string; existing: WagePayment | null;
}

export interface RecordOutcome {
  created: { reference: string; pence: number; sage_id: string }[];
  matched: { reference: string; pence: number; sage_id: string }[];   // Sage already held it: linked, nothing created
  failed: { reference: string; pence: number; error: string }[];
  skipped: { reference: string; why: string }[];
}

const daysApart = (a: string, b: string) => Math.abs(Date.parse(a + 'T00:00:00Z') - Date.parse(b + 'T00:00:00Z')) / 86_400_000;

/**
 * Record one part of a month in Sage: 'pay' (everyone's pay day transfer, and
 * any advances not yet recorded), 'hmrc' or 'pension'.
 *
 * It cannot be run twice. Each payment gets a row in staff_wage_payments
 * before it is sent, and the unique indexes allow one pay per person per month
 * and one HMRC and one pension payment per month. Before anything is created,
 * Sage is read: a payment it already holds for the same payee and amount
 * within ten days is linked to, not created again. Running it a second time
 * after a failure only sends what did not go the first time.
 */
export async function recordInSage(
  db: any,
  sage: { reader: SageLike; writer: SageLike },
  month: string,
  part: 'pay' | 'hmrc' | 'pension',
  input: { date: unknown; amount?: unknown },
  by: string,
  now: Date = new Date(),
): Promise<RecordOutcome> {
  if (!isMonth(month)) throw new StaffAdminError('Choose the pay month.');
  if (!isDate(input.date)) throw new StaffAdminError('Enter the day the money left the bank.');
  const date = input.date;
  const plan = await monthPlan(db, month);
  const name = monthLabel(month, 'long');
  const wanted: Wanted[] = [];

  if (part === 'pay') {
    const negative = plan.rows.find(row => row.figure && row.advancePence > row.figure.net_pence);
    if (negative) throw new StaffAdminError(`${negative.staff.first_name} ${negative.staff.surname} has had more in advances than the net pay entered. Correct the figures first.`);
    for (const row of plan.rows) {
      for (const advance of row.advances) {
        if (advance.sage_id) continue;
        wanted.push({ kind: 'advance', staff: row.staff, pay_date: advance.pay_date, amount_pence: advance.amount_pence, reference: advance.reference, lines: advance.lines, detail: `Advance on ${name} pay`, existing: advance });
      }
      if (row.payment?.sage_id || row.toPay <= 0) continue;
      wanted.push({ kind: 'pay', staff: row.staff, pay_date: date, amount_pence: row.toPay, reference: row.reference, lines: [{ nominal_code: row.figure!.nominal_code, pence: row.toPay }], detail: `${name} pay`, existing: row.payment });
    }
    if (!wanted.length) {
      throw new StaffAdminError(plan.rows.some(row => row.payment)
        ? `The wages for ${name} are already in Sage. They cannot be recorded twice.`
        : `There is no pay entered for ${name} yet.`);
    }
  } else {
    const due = plan.dues.find(d => d.kind === part)!;
    if (due.payment?.sage_id) throw new StaffAdminError(`The ${due.label} payment for ${name} is already in Sage. It cannot be recorded twice.`);
    if (due.pence <= 0) throw new StaffAdminError(`There are no ${part === 'hmrc' ? 'tax and NI' : 'pension'} figures entered for ${name} yet.`);
    // What actually left the bank can differ from the sum of the figures (an allowance, a correction): it is shared in the same proportions
    const amount = String(input.amount ?? '').trim() === '' ? due.pence : toPence(input.amount, 'The amount paid');
    if (amount <= 0) throw new StaffAdminError('Enter the amount paid.');
    wanted.push({
      kind: part, staff: null, pay_date: date, amount_pence: amount, reference: due.reference,
      lines: amount === due.pence ? due.lines : splitProRata(amount, due.lines), detail: `${due.label} for ${name} payroll`, existing: due.payment,
    });
  }

  // What Sage holds around these dates, so nothing already there is created again
  const dates = wanted.map(w => w.pay_date).sort();
  const [held, ids, staff, ours] = await Promise.all([
    fetchSagePayments(sage.reader, addDays(dates[0], -MATCH_DAYS), addDays(dates[dates.length - 1], MATCH_DAYS)),
    resolveSageIds(sage.reader, wanted.flatMap(w => w.lines.map(line => line.nominal_code))),
    listStaff(db, { includeInactive: true }),
    db.prepare(`SELECT sage_id FROM staff_wage_payments WHERE sage_id IS NOT NULL`).all(),
  ]);
  const taken = new Set<string>(((ours.results || []) as { sage_id: string }[]).map(row => row.sage_id));
  const role = sage.writer.role;
  const outcome: RecordOutcome = { created: [], matched: [], failed: [], skipped: [] };
  const stale = new Date(now.getTime() - CLAIM_MINUTES * 60_000).toISOString();

  for (const want of wanted) {
    const inSage = held.find(payment =>
      !taken.has(payment.id) && payment.pence === want.amount_pence && daysApart(payment.date, want.pay_date) <= MATCH_DAYS
      && (want.staff ? matchPayee(payment.reference, staff).staff?.id === want.staff.id : DUES[want.kind as 'hmrc' | 'pension'].payee.test(payment.reference.trim())));

    // Claim the payment: a new row, or an advance (or a row left by a run that died) not yet sent
    let id: number;
    try {
      if (want.existing) {
        const claim = await db.prepare(
          `UPDATE staff_wage_payments SET claimed_at = ?, pay_date = ?, amount_pence = ?, lines = ?, error = NULL
           WHERE id = ? AND sage_id IS NULL AND (claimed_at IS NULL OR claimed_at < ?)`
        ).bind(now.toISOString(), want.pay_date, want.amount_pence, JSON.stringify(want.lines), want.existing.id, stale).run();
        if (!claim.meta.changes) { outcome.skipped.push({ reference: want.reference, why: 'Being recorded by someone else just now' }); continue; }
        id = want.existing.id;
      } else {
        const created = await db.prepare(
          `INSERT INTO staff_wage_payments (pay_month, kind, staff_id, pay_date, amount_pence, reference, lines, created_by, created_at, claimed_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        ).bind(month, want.kind, want.staff?.id ?? null, want.pay_date, want.amount_pence, want.reference, JSON.stringify(want.lines), by, now.toISOString(), now.toISOString()).run();
        id = created.meta.last_row_id;
      }
    } catch (e: any) {
      if (/UNIQUE/i.test(e?.message || '')) { outcome.skipped.push({ reference: want.reference, why: 'Already recorded' }); continue; }
      throw e;
    }

    const done = (sageId: string, matched: boolean) => db.batch([
      db.prepare(`UPDATE staff_wage_payments SET sage_id = ?, sage_role = ?, matched = ?, posted_at = ?, posted_by = ?, claimed_at = NULL, error = NULL WHERE id = ?`)
        .bind(sageId, role, matched ? 1 : 0, now.toISOString(), by, id),
      db.prepare(`INSERT INTO audit_log (user_email, action, entity_type, entity_id, details) VALUES (?, ?, 'staff_wage_payment', ?, ?)`)
        .bind(by, matched ? 'wages_matched_in_sage' : 'wages_recorded_in_sage', id, JSON.stringify({ month, kind: want.kind, role, sage_id: sageId, pence: want.amount_pence, date: want.pay_date })),
    ]);

    if (inSage) {
      taken.add(inSage.id);
      await done(inSage.id, true);
      outcome.matched.push({ reference: want.reference, pence: want.amount_pence, sage_id: inSage.id });
      continue;
    }

    try {
      const raw = await sage.writer.post('/other_payments', toSagePayload(want, ids, want.detail));
      if (!raw?.id) throw new Error('Sage did not return an id for the payment');
      if (sagePence(raw.total_amount ?? pounds(want.amount_pence)) !== want.amount_pence) {
        throw new Error(`Sage recorded ${raw.total_amount} but ${pounds(want.amount_pence)} was sent (Sage id ${raw.id})`);
      }
      taken.add(String(raw.id));
      await done(String(raw.id), false);
      outcome.created.push({ reference: want.reference, pence: want.amount_pence, sage_id: String(raw.id) });
    } catch (e: any) {
      const message = String(e?.message ?? e).slice(0, 500);
      // Nothing reached Sage (or we cannot tell): release it so it can be tried again. A row we
      // made for this attempt is removed; an advance stays, with the reason.
      if (want.existing) await db.prepare(`UPDATE staff_wage_payments SET claimed_at = NULL, error = ? WHERE id = ? AND sage_id IS NULL`).bind(message, id).run();
      else await db.prepare(`DELETE FROM staff_wage_payments WHERE id = ? AND sage_id IS NULL`).bind(id).run();
      outcome.failed.push({ reference: want.reference, pence: want.amount_pence, error: message });
    }
  }
  return outcome;
}

/** How the HMRC and pension payments made in a month should split: they settle the month before. */
export async function dueSplitsPaidIn(db: any, month: string): Promise<Partial<Record<'hmrc' | 'pension', Line[]>>> {
  const plan = await monthPlan(db, shiftMonth(month, -1));
  const splits: Partial<Record<'hmrc' | 'pension', Line[]>> = {};
  for (const due of plan.dues) if (due.pence > 0) splits[due.kind] = due.lines;
  return splits;
}

/** Read a month's wage payments from Sage and check their headings. Read-only. */
export async function checkMonthInSage(db: any, reader: SageLike, month: string): Promise<SageMonth> {
  const { from, to } = monthBounds(month);
  const [payments, staff, headings, splits, ours] = await Promise.all([
    fetchSagePayments(reader, from, to), listStaff(db, { includeInactive: true }), loadHeadings(db), dueSplitsPaidIn(db, month),
    db.prepare(`SELECT sage_id, staff_id FROM staff_wage_payments WHERE sage_id IS NOT NULL AND staff_id IS NOT NULL`).all(),
  ]);
  const known = new Map<string, number>(((ours.results || []) as { sage_id: string; staff_id: number }[]).map(row => [row.sage_id, row.staff_id]));
  return checkSagePayments(payments, staff, headings, splits, known);
}
