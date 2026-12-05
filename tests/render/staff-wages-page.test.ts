// Staff > Wages in Sage, and the sign-in code by WhatsApp on People, rendered and driven through their forms.
import { describe, it, expect, beforeEach } from 'vitest';
import { experimental_AstroContainer as AstroContainer } from 'astro/container';
import Database from 'better-sqlite3';
import Wages from '../../src/pages/admin/staff/wages.astro';
import People from '../../src/pages/admin/staff/index.astro';
import { fakeD1 } from '../helpers/fake-d1';
import { staffDatabase } from '../helpers/staff-db';
import { fakeSage, sagePayment } from '../helpers/fake-sage';
import { saveStaff } from '../../src/lib/staff/admin';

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
