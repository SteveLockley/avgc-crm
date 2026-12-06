// The text of a payroll bureau's Company Wages Statement, laid out as the PDF
// reader hands it over: pieces of text with a position, numbers right-aligned
// under the column headings. Everyone and everything on it is made up.

import type { PdfItem } from '../../src/lib/staff/statement';

const HEADINGS = ['Gross Pay', 'Net Adjust', 'Net Pay', 'Employee', 'Employer', 'Total NI', 'Tax Code', 'Tax', 'Employee', 'Employer', 'Total Pension'];
const EDGES = [330.1, 384.1, 426.1, 474.1, 522.1, 564.1, 624.1, 660.1, 717.1, 762.1, 828.2];
const INSET = [0, 6, 0, 0, 0, 0, 6, 0, 3, 0, 6];   // how far short of the heading's edge the numbers stop

/** Pounds as the statement prints them: 1,691.82 and -90.20 */
const print = (amount: number) => amount.toLocaleString('en-GB', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

/** [label, amount] or [label, rate, hours, amount]; 'adjust' puts the amount under Net Adjust (a deduction after tax). */
export type FakeLine = [string, number] | [string, number, number, number] | [string, number, 'adjust'];

export interface FakePerson {
  number: string;
  name: string;
  lines: FakeLine[];
  gross: number; net: number; tax: number;
  employeeNi: number; employerNi: number; employeePension: number; employerPension: number;
  netAdjust?: number | null;    // null leaves the cell empty, as the bureau sometimes does
  totalNi?: number;             // to print a row that does not add up
}

export interface FakeStatement {
  payDate?: string;                       // dd/mm/yyyy
  people: FakePerson[];
  perPage?: number;                       // people to a page
  overall?: Partial<Record<'gross' | 'net' | 'tax', number>> | null;   // override a total, or null to leave the row off
}

export function statementItems({ payDate = '27/11/2026', people, perPage = 6, overall = {} }: FakeStatement): PdfItem[] {
  const items: PdfItem[] = [];
  let page = 0, y = 0;
  const put = (text: string, x: number) => items.push({ page, x, right: x + text.length * 4.4, y, text });
  const under = (column: number, text: string, wobble = 0) => {
    const right = EDGES[column] - INSET[column];
    items.push({ page, x: right - text.length * 4.4, right, y: y + wobble, text });
  };
  const newPage = () => {
    page++;
    y = 568; put('DCS Payroll', 18.1); put('EXAMPLE GOLF CLUB LTD', 362.8);
    y = 550; put('Company Wages Statement For:', 315.8); put(payDate, 460.6); put('to', 512.7); put(payDate, 534.1); put('Period:', 603.1); put('8', 638.8);
    y = 520.9; put('--------National Insurance--------', 432.1); put('--------------------Pension-------------------', 672.1);
    y = 508.9; HEADINGS.forEach((text, i) => items.push({ page, x: EDGES[i] - text.length * 4.4, right: EDGES[i], y, text }));
    y = 507;
  };
  const footer = () => { y = 16.9; put('Sam', 18.1); put('25/11/2026', 114.1); put('13:09:20', 162.1); put(`Page ${page}`, 791.4); };
  const totals = (p: Pick<FakePerson, 'gross' | 'net' | 'tax' | 'employeeNi' | 'employerNi' | 'employeePension' | 'employerPension' | 'netAdjust' | 'totalNi'>, code: string | null) => {
    // The numbers sit a point above the label, as in the real file
    const cell = (column: number, amount: number) => under(column, print(amount), 1);
    cell(0, p.gross);
    if (p.netAdjust !== null) cell(1, p.netAdjust ?? 0);
    cell(2, p.net); cell(3, p.employeeNi); cell(4, p.employerNi); cell(5, p.totalNi ?? p.employeeNi + p.employerNi);
    if (code) under(6, code, 1);
    cell(7, p.tax); cell(8, p.employeePension); cell(9, p.employerPension); cell(10, p.employeePension + p.employerPension);
  };

  people.forEach((person, i) => {
    if (i % perPage === 0) { if (page) footer(); newPage(); }
    for (const line of person.lines) {
      y -= 11;
      put(line[0], 24.1);
      if (line.length === 4) {
        items.push({ page, x: 192.1, right: 210, y, text: print(line[1]) }, { page, x: 242.1, right: 264, y, text: print(line[2]) });
        under(0, print(line[3]));
      } else {
        items.push({ page, x: 242.1, right: 264, y, text: print(line[1]) });
        under(line[2] === 'adjust' ? 1 : 0, print(line[1]));
      }
    }
    y -= 30;
    put('Employee Totals', 24.1); put(person.number, 102.1); put(person.name, 150.1);
    totals(person, '1257L');
    y -= 20;
  });

  if (overall) {
    const add = (key: keyof FakePerson) => people.reduce((sum, p) => sum + Math.round((p[key] as number) * 100), 0) / 100;
    y -= 25;
    put('Overall Totals for', 36.1); put('EXAMPLE GOLF CLUB', 120.1);
    totals({
      gross: overall.gross ?? add('gross'), net: overall.net ?? add('net'), tax: overall.tax ?? add('tax'), netAdjust: 0,
      employeeNi: add('employeeNi'), employerNi: add('employerNi'), employeePension: add('employeePension'), employerPension: add('employerPension'),
    }, null);
    y -= 11; put('LTD', 120.1);
  }
  footer();

  // The summary page: totals by kind of pay, which are not anyone's pay lines
  newPage();
  y = 420; put('SUMMARY SECTION', 150);
  for (const [label, amount] of [['Hours Rate 1', 1730], ['Holiday Pay', 100], ['Net Pay', 3600]] as [string, number][]) {
    y -= 15; put(label, 39.1); items.push({ page, x: 355.1, right: 390, y, text: print(amount) });
  }
  footer();
  return items;
}

/** Three people: hourly with holiday pay, hourly with a tax refund and an empty cell, salaried with a student loan. */
export const JEMIMA: FakePerson = {
  number: '09990001', name: 'MISS JEMIMA ROSE LANE', lines: [['Hours Rate 1', 12.5, 100, 1250], ['Holiday Pay', 100]],
  gross: 1350, tax: 120, employeeNi: 40, employerNi: 90, employeePension: 30, employerPension: 22.5, net: 1160,
};
export const HOLLY: FakePerson = {
  number: '09990002', name: 'MISS HOLLY BAKER', lines: [['Hours Rate 1', 12, 40, 480]],
  gross: 480, tax: -60, employeeNi: 0, employerNi: 20, employeePension: 0, employerPension: 0, net: 540, netAdjust: null,
};
export const ALAN: FakePerson = {
  number: '09990003', name: 'MR ALAN JOHN MARSH', lines: [['Salary', 2500], ['Student Loan', 50, 'adjust']],
  gross: 2500, tax: 300, employeeNi: 150, employerNi: 280, employeePension: 100, employerPension: 75, net: 1900,
};
