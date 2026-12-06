// Staff > Wages in Sage, and the sign-in code by WhatsApp on People, rendered and driven through their forms.
import { describe, it, expect, beforeEach } from 'vitest';
import { experimental_AstroContainer as AstroContainer } from 'astro/container';
import Database from 'better-sqlite3';
import Wages from '../../src/pages/admin/staff/wages.astro';
import People from '../../src/pages/admin/staff/index.astro';
import { fakeD1 } from '../helpers/fake-d1';
import { staffDatabase } from '../helpers/staff-db';
import { fakeSage, sagePayment } from '../helpers/fake-sage';
import { ALAN, HOLLY, statementItems } from '../helpers/fake-statement';
import { saveStaff } from '../../src/lib/staff/admin';
import { parseWagesStatement, reviewStatement } from '../../src/lib/staff/statement';

const MANAGER = 'manager@alnmouthvillage.golf';     // in the Payroll group
const OTHER = 'steve.lockley@alnmouthvillage.golf';  // a CRM admin who is not

let raw: Database.Database;
let db: any;
let sage: ReturnType<typeof fakeSage>;
let holly: number, adam: number;

beforeEach(async () => {
  raw = staffDatabase();
  db = fakeD1(raw);
  sage = fakeSage();
  holly = await saveStaff(db, { first_name: 'Holly', surname: 'Baker', department: 'Bar', mobile: '07700 900123' });
  adam = await saveStaff(db, { first_name: 'Alan', surname: 'Marsh', department: 'Greens', email: 'alan@example.org' });
});

async function page(Page: any, path: string, email: string, form?: Record<string, string>) {
  const container = await AstroContainer.create();
  const url = `http://localhost${path}`;
  const request = form
    ? new Request(url, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(form).toString() })
    : new Request(url);
  const response = await container.renderToResponse(Page, {
    request, locals: { runtime: { env: { DB: db } }, user: { email, name: 'T', role: 'admin' }, sageWages: () => sage },
  });
  return { status: response.status, location: response.headers.get('location'), text: (await response.text()).replace(/&#39;/g, "'") };
}
const figures = () => page(Wages, '/admin/staff/wages?month=2026-11', MANAGER, {
  _action: 'figures', [`n_${holly}`]: '1,250.40', [`t_${holly}`]: '410.20', [`p_${holly}`]: '95', [`n_${adam}`]: '2100.50', [`t_${adam}`]: '800.10', [`p_${adam}`]: '150.25',
});

describe('Wages in Sage', () => {
  it('is for the Payroll group only', async () => {
    await figures();
    const forOther = await page(Wages, '/admin/staff/wages?month=2026-11', OTHER);
    expect(forOther.text).toContain('for the Payroll group only');
    expect(forOther.text).not.toContain('1250.40');
    expect(forOther.text).not.toContain('Holly');
    const refused = await page(Wages, '/admin/staff/wages?month=2026-11', OTHER, { _action: 'figures', [`n_${holly}`]: '1' });
    expect(refused.status).toBe(200);
    expect(raw.prepare(`SELECT net_pence FROM staff_wage_figures WHERE staff_id = ?`).get(holly)).toEqual({ net_pence: 125040 });
  });

  it('takes the month\'s figures and lays out the payments by heading', async () => {
    const saved = await figures();
    expect(saved.status).toBe(302);
    expect(saved.location).toBe('/admin/staff/wages?month=2026-11&ok=figures');

    const shown = await page(Wages, '/admin/staff/wages?month=2026-11', MANAGER);
    expect(shown.text).toContain('November 2026');
    expect(shown.text).toContain('Bar, Kitchen and Office under Club house Wages (7000); Greens under Course Wages (7010)');
    expect(shown.text).toContain('H BAKER Nov 26 Pay');
    expect(shown.text).toContain('£3,350.90');                       // total net pay
    expect(shown.text).toContain('£410.20 Club house Wages, £800.10 Course Wages');   // the HMRC split
    expect(shown.text).toContain('Off: this page works everything out but sends nothing to Sage');
    expect(shown.text).toContain('Nothing can be sent while this is off');

    const bad = await page(Wages, '/admin/staff/wages?month=2026-11', MANAGER, { _action: 'figures', [`n_${holly}`]: 'lots' });
    expect(bad.text).toContain('Net pay for Holly Baker must be an amount');
  });

  it('sends nothing while switched off, and live needs the words typed', async () => {
    await figures();
    const off = await page(Wages, '/admin/staff/wages?month=2026-11', MANAGER, { _action: 'record', part: 'pay', date: '2026-11-27' });
    expect(off.text).toContain('Recording in Sage is switched off');
    await page(Wages, '/admin/staff/wages?month=2026-11', MANAGER, { _action: 'mode', mode: 'live' });
    const unconfirmed = await page(Wages, '/admin/staff/wages?month=2026-11', MANAGER, { _action: 'record', part: 'pay', date: '2026-11-27' });
    expect(unconfirmed.text).toContain('type RECORD IN SAGE in the box');
    expect(sage.posted).toHaveLength(0);
  });

  it('records the month once, and says so the second time', async () => {
    await figures();
    await page(Wages, '/admin/staff/wages?month=2026-11', MANAGER, { _action: 'mode', mode: 'live' });
    const record = { _action: 'record', part: 'pay', date: '2026-11-27', confirm: 'RECORD IN SAGE' };
    const first = await page(Wages, '/admin/staff/wages?month=2026-11', MANAGER, record);
    expect(first.text).toContain('2 recorded in Sage');
    expect(first.text).toContain('In Sage. Cannot be recorded twice.');
    expect(sage.posted).toHaveLength(2);

    const second = await page(Wages, '/admin/staff/wages?month=2026-11', MANAGER, record);
    expect(second.text).toContain('already in Sage. They cannot be recorded twice');
    expect(sage.posted).toHaveLength(2);

    const hmrc = await page(Wages, '/admin/staff/wages?month=2026-11', MANAGER, { _action: 'record', part: 'hmrc', date: '2026-12-07', amount: '1210.30', confirm: 'RECORD IN SAGE' });
    expect(hmrc.text).toContain('1 recorded in Sage');
    expect(sage.posted[2].body.other_payment.payment_lines.map((l: any) => l.total_amount)).toEqual(['410.20', '800.10']);
  });

  it('reports a Sage failure without recording anything', async () => {
    await figures();
    await page(Wages, '/admin/staff/wages?month=2026-11', MANAGER, { _action: 'mode', mode: 'live' });
    sage.readFails = true;
    const failed = await page(Wages, '/admin/staff/wages?month=2026-11', MANAGER, { _action: 'record', part: 'pay', date: '2026-11-27', confirm: 'RECORD IN SAGE' });
    expect(failed.text).toContain('Sage could not be reached, so nothing was recorded');
    expect(raw.prepare(`SELECT COUNT(*) AS n FROM staff_wage_payments`).get()).toEqual({ n: 0 });
  });

  it('reads Sage on request and checks each payment\'s heading', async () => {
    sage.held.push(
      sagePayment('a', '2026-11-27', 'H BAKER Nov 26 Pay', [[7010, 1250.40]]),
      sagePayment('b', '2026-11-27', 'ALAN MARSH Nov 26 Pay', [[7010, 2100.50]]),
      sagePayment('c', '2026-11-16', 'H BAKER Office Supplies', [[7500, 16.5]]),
    );
    const quiet = await page(Wages, '/admin/staff/wages?month=2026-11', MANAGER);
    expect(quiet.text).not.toContain('H BAKER Nov 26 Pay</td>');
    const read = await page(Wages, '/admin/staff/wages?month=2026-11&check=1', MANAGER);
    expect(read.text).toContain('1 payment is under the wrong heading');
    expect(read.text).toContain('Should be under Club house Wages');
    expect(read.text).toContain('1 other payment to staff under other headings');
    expect(read.text).not.toContain('Office Supplies');
  });
});

describe('Wages in Sage: the bureau\'s wages statement', () => {
  // The page is handed the text of the PDF in place of reading the file
  let items = statementItems({ people: [HOLLY, ALAN] });
  async function upload(email = MANAGER, path = '/admin/staff/wages?month=2026-11', bytes = '%PDF-1.4 made up') {
    const container = await AstroContainer.create();
    const body = new FormData();
    body.set('_action', 'statement');
    if (bytes) body.set('file', new File([bytes], 'Wages Statement.pdf', { type: 'application/pdf' }));
    const response = await container.renderToResponse(Wages, {
      request: new Request(`http://localhost${path}`, { method: 'POST', body }),
      locals: { runtime: { env: { DB: db } }, user: { email, name: 'T', role: 'admin' }, sageWages: () => sage, pdfItems: async () => items },
    });
    return { status: response.status, text: (await response.text()).replace(/&#39;/g, "'") };
  }
  const reviewJson = async () => JSON.stringify(await reviewStatement(db, parseWagesStatement(items)));

  it('shows what it read before anything is saved', async () => {
    const read = await upload();
    expect(read.status).toBe(200);
    expect(read.text).toContain('Wages statement for pay on Friday 27 November 2026');
    expect(read.text).toContain('2 people on it');
    expect(read.text).toContain('MISS HOLLY BAKER');
    expect(read.text).toContain('40 hours at £12.00');
    expect(read.text).toContain('-£40.00');                                   // a tax refund larger than the National Insurance
    expect(read.text).toContain('Use these figures for November 2026');
    expect(read.text).toMatch(new RegExp(`<option value="${holly}" selected[^>]*>Holly Baker</option>`));
    expect(read.text).toMatch(new RegExp(`<option value="${adam}" selected[^>]*>Alan Marsh</option>`));
    expect(read.text).not.toContain('not matched to the staff list');
    expect(raw.prepare(`SELECT COUNT(*) AS n FROM staff_wage_figures`).get()).toEqual({ n: 0 });
  });

  it('saves the figures once who is who is confirmed', async () => {
    const saved = await page(Wages, '/admin/staff/wages?month=2026-11', MANAGER, { _action: 'statement-save', statement: await reviewJson(), who_0: String(holly), who_1: String(adam) });
    expect(saved.status).toBe(302);
    expect(saved.location).toBe('/admin/staff/wages?month=2026-11&ok=statement');
    expect(raw.prepare(`SELECT staff_id, net_pence, tax_pence, pension_pence FROM staff_wage_figures ORDER BY staff_id`).all()).toEqual([
      { staff_id: holly, net_pence: 54000, tax_pence: -4000, pension_pence: 0 },
      { staff_id: adam, net_pence: 190000, tax_pence: 78000, pension_pence: 17500 },
    ]);
    // The figures show in the form, the refund as a minus, and can be saved again as they stand
    const shown = await page(Wages, '/admin/staff/wages?month=2026-11&ok=statement', MANAGER);
    expect(shown.text).toContain('The figures from the wages statement are saved');
    expect(shown.text).toContain(`name="t_${holly}" inputmode="decimal" value="-40.00"`);
    const again = await page(Wages, '/admin/staff/wages?month=2026-11', MANAGER, { _action: 'figures', [`n_${holly}`]: '540.00', [`t_${holly}`]: '-40.00', [`p_${holly}`]: '' });
    expect(again.status).toBe(302);
  });

  it('asks who someone is when the name is not on the staff list, and keeps the statement on the page', async () => {
    items = statementItems({ people: [HOLLY, { ...ALAN, name: 'MR ZED ZERO' }] });
    const read = await upload();
    expect(read.text).toContain('1 not matched to the staff list');
    const refused = await page(Wages, '/admin/staff/wages?month=2026-11', MANAGER, { _action: 'statement-save', statement: await reviewJson(), who_0: String(holly), who_1: '' });
    expect(refused.status).toBe(200);
    expect(refused.text).toContain('Choose who MR ZED ZERO is on the staff list');
    expect(refused.text).toContain('Use these figures for November 2026');
    expect(raw.prepare(`SELECT COUNT(*) AS n FROM staff_wage_figures`).get()).toEqual({ n: 0 });
    items = statementItems({ people: [HOLLY, ALAN] });
  });

  it('saves a statement under its own month, whichever month is on the page', async () => {
    const read = await upload(MANAGER, '/admin/staff/wages?month=2026-09');
    expect(read.text).toContain('This statement is for November 2026, not September 2026');
    expect(read.text).toContain('action="/admin/staff/wages?month=2026-11"');
  });

  it('is refused without a file, with a file that is not a statement, and to anyone outside the Payroll group', async () => {
    expect((await upload(MANAGER, '/admin/staff/wages?month=2026-11', '')).text).toContain('Choose the wages statement first');
    const real = items;
    items = [];
    expect((await upload()).text).toContain('That is not a Company Wages Statement');
    items = real;
    const other = await upload(OTHER);
    expect(other.text).toContain('for the Payroll group only');
    expect(other.text).not.toContain('HOLLY BAKER');
    const sneaked = await page(Wages, '/admin/staff/wages?month=2026-11', OTHER, { _action: 'statement-save', statement: await reviewJson(), who_0: String(holly), who_1: String(adam) });
    expect(sneaked.status).toBe(200);
    expect(raw.prepare(`SELECT COUNT(*) AS n FROM staff_wage_figures`).get()).toEqual({ n: 0 });
  });
});

describe('People: mobile number, bank name and the code by WhatsApp', () => {
  it('saves a mobile number and the name on bank payments', async () => {
    const saved = await page(People, '/admin/staff', MANAGER, { _action: 'save-staff', id: String(adam), first_name: 'Alan', surname: 'Marsh', department: 'Greens', mobile: '+44 7700 900456', bank_names: 'A MARSH', active: '1' });
    expect(saved.status).toBe(302);
    expect(raw.prepare(`SELECT mobile, bank_names FROM staff WHERE id = ?`).get(adam)).toEqual({ mobile: '447700900456', bank_names: 'A MARSH' });
    const clash = await page(People, '/admin/staff', MANAGER, { _action: 'save-staff', id: String(adam), first_name: 'Alan', mobile: '07700 900123', active: '1' });
    expect(clash.text).toContain('already has that mobile number');
    const bad = await page(People, '/admin/staff', MANAGER, { _action: 'save-staff', id: String(adam), first_name: 'Alan', mobile: '01665 830231', active: '1' });
    expect(bad.text).toContain('mobile number does not look right');
  });

  it('opens WhatsApp with a sign-in code for someone with a mobile number', async () => {
    const list = await page(People, '/admin/staff', OTHER);
    expect(list.text.match(/Send code by WhatsApp/g)).toHaveLength(1);   // Holly has a mobile number; Adam does not

    const sent = await page(People, '/admin/staff', OTHER, { _action: 'whatsapp-code', id: String(holly) });
    expect(sent.status).toBe(302);
    expect(sent.location!.startsWith('https://wa.me/447700900123?text=')).toBe(true);
    const message = decodeURIComponent(sent.location!.split('text=')[1]);
    expect(message).toMatch(/^Hi Holly\. .*this code: \d{6}\. /);
    expect(raw.prepare(`SELECT COUNT(*) AS n FROM staff_login_codes WHERE staff_id = ? AND used = 0`).get(holly)).toEqual({ n: 1 });

    const none = await page(People, '/admin/staff', OTHER, { _action: 'whatsapp-code', id: String(adam) });
    expect(none.text).toContain('Alan has no mobile number on their record');
  });
});
