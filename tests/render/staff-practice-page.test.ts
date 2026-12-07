// Staff > Practice, and the Staff pages and staff app switched to the practice copy. Everyone here is made up.
import { describe, it, expect, beforeEach } from 'vitest';
import { experimental_AstroContainer as AstroContainer } from 'astro/container';
import Practice from '../../src/pages/admin/staff/practice.astro';
import People from '../../src/pages/admin/staff/index.astro';
import Wages from '../../src/pages/admin/staff/wages.astro';
import { POST as staffApi } from '../../src/pages/api/staff';
import { fakeD1 } from '../helpers/fake-d1';
import { practiceDatabase, staffDatabase } from '../helpers/staff-db';
import { fakeSage } from '../helpers/fake-sage';
import { ALAN, HOLLY, JEMIMA, statementItems } from '../helpers/fake-statement';
import { closePeriod, saveStaff, setRate } from '../../src/lib/staff/admin';
import { createPracticeStaff, practiceStaffFrom, simulateShifts } from '../../src/lib/staff/practice';
import { parseWagesStatement } from '../../src/lib/staff/statement';
import { saveFigures } from '../../src/lib/staff/wages';

const MANAGER = 'manager@alnmouthvillage.golf';     // in the Payroll group
const OTHER = 'someone@alnmouthvillage.golf';        // a CRM admin who is not
const ON = 'avgc_staff_practice=1';

let realRaw: any, practiceRaw: any, real: any, practice: any;
let sage: ReturnType<typeof fakeSage>;

beforeEach(async () => {
  realRaw = staffDatabase(); practiceRaw = practiceDatabase();
  real = fakeD1(realRaw); practice = fakeD1(practiceRaw);
  sage = fakeSage();
  await saveStaff(real, { first_name: 'Rita', surname: 'Real', department: 'Bar', mobile: '07700 900111' });
  await saveStaff(practice, { first_name: 'Pat', surname: 'Practice', department: 'Bar', mobile: '07700 900222' });
});

async function page(Page: any, path: string, email: string, options: { form?: Record<string, string> | FormData; cookie?: string; env?: any; pdfItems?: any } = {}) {
  const container = await AstroContainer.create();
  const headers: Record<string, string> = {};
  if (options.cookie) headers.Cookie = options.cookie;
  let body: any;
  if (options.form instanceof FormData) body = options.form;
  else if (options.form) { body = new URLSearchParams(options.form).toString(); headers['Content-Type'] = 'application/x-www-form-urlencoded'; }
  const request = new Request(`http://localhost${path}`, { method: options.form ? 'POST' : 'GET', headers, body });
  const response = await container.renderToResponse(Page, {
    request,
    locals: { runtime: { env: options.env ?? { DB: real, PRACTICE_DB: practice } }, user: { email, name: 'T', role: 'admin' }, sageWages: () => sage, pdfItems: options.pdfItems },
  });
  const bytes = new Uint8Array(await response.arrayBuffer());
  // The container leaves cookies on the response for the adapter to write out
  const jar = (response as any)[Symbol.for('astro.cookies')];
  const setCookies = jar ? [...jar.headers()].join('\n') : '';
  return {
    status: response.status, location: response.headers.get('location'), type: response.headers.get('content-type'),
    cookies: setCookies, bytes, text: new TextDecoder().decode(bytes).replace(/&#39;/g, "'"),
  };
}

describe('starting and leaving practice', () => {
  it('starts and stops for the Payroll group only', async () => {
    const before = await page(Practice, '/admin/staff/practice', MANAGER);
    expect(before.text).toContain('Start practice');
    const started = await page(Practice, '/admin/staff/practice', MANAGER, { form: { _action: 'start' } });
    expect(started.status).toBe(302);
    expect(started.cookies).toContain('avgc_staff_practice=1');
    const left = await page(Practice, '/admin/staff/practice', MANAGER, { form: { _action: 'leave' }, cookie: ON });
    expect(left.cookies).toMatch(/avgc_staff_practice=;|avgc_staff_practice=deleted|Max-Age=0|Expires=Thu, 01 Jan 1970/);

    const other = await page(Practice, '/admin/staff/practice', OTHER, { form: { _action: 'start' } });
    expect(other.text).toContain('for the Payroll group only');
    expect(other.cookies).not.toContain('avgc_staff_practice=1');
  });

  it('switches the Staff pages to the practice copy, with a banner, and back', async () => {
    const inPractice = await page(People, '/admin/staff', MANAGER, { cookie: ON });
    expect(inPractice.text).toContain('These pages are showing the practice copy');
    expect(inPractice.text).toContain('Pat');
    expect(inPractice.text).not.toContain('Rita');
    const outside = await page(People, '/admin/staff', MANAGER);
    expect(outside.text).not.toContain('practice copy');
    expect(outside.text).toContain('Rita');
    // No practice database: the real pages, whatever the cookie says
    const unbound = await page(People, '/admin/staff', MANAGER, { cookie: ON, env: { DB: real } });
    expect(unbound.text).toContain('Rita');
    expect(unbound.text).not.toContain('practice copy');
  });

  it('shows a practice sign-in code on the page instead of opening WhatsApp', async () => {
    const pat = (practiceRaw.prepare(`SELECT id FROM staff WHERE first_name = 'Pat'`).get() as any).id;
    const shown = await page(People, '/admin/staff', MANAGER, { cookie: ON, form: { _action: 'whatsapp-code', id: String(pat) } });
    expect(shown.status).toBe(200);
    expect(shown.text).toMatch(/Practice sign-in code for Pat: <strong[^>]*>\d{6}<\/strong>/);
    expect(shown.text).toContain('alnmouthvillage.golf/staff?practice');
  });
});

describe('the Practice page', () => {
  it('puts the staff on from a wages statement once departments are chosen, in the practice copy only', async () => {
    const form = new FormData();
    form.set('_action', 'staff-read');
    form.set('file', new File([new Uint8Array([37, 80, 68, 70])], 'statement.pdf', { type: 'application/pdf' }));
    const read = await page(Practice, '/admin/staff/practice', MANAGER, { cookie: ON, form, pdfItems: async () => statementItems({ people: [JEMIMA, HOLLY, ALAN] }) });
    expect(read.text).toContain('MISS JEMIMA ROSE LANE');
    expect(read.text).toContain('£12.50 an hour');
    expect(read.text).toContain('£30,000 a year');
    const people = /name="people" value="([^"]+)"/.exec(read.text)![1].replace(/&#34;|&quot;/g, '"').replace(/&amp;/g, '&');

    const missing = await page(Practice, '/admin/staff/practice', MANAGER, { cookie: ON, form: { _action: 'staff-create', people, year: '2026', dept_0: 'Bar', dept_1: 'Kitchen' } });
    expect(missing.text).toContain('Choose a department for Alan Marsh');
    const made = await page(Practice, '/admin/staff/practice', MANAGER, { cookie: ON, form: { _action: 'staff-create', people, year: '2026', dept_0: 'Bar', dept_1: 'Kitchen', dept_2: 'Greens' } });
    expect(made.location).toBe('/admin/staff/practice?ok=staff&added=3&already=0');
    expect(practiceRaw.prepare(`SELECT COUNT(*) AS n FROM staff`).get().n).toBe(4);
    expect(realRaw.prepare(`SELECT COUNT(*) AS n FROM staff`).get().n).toBe(1);
  });

  it('refuses practice work while practice is off', async () => {
    const refused = await page(Practice, '/admin/staff/practice', MANAGER, { form: { _action: 'reset' } });
    expect(refused.text).toContain('Start the practice first');
    expect(realRaw.prepare(`SELECT COUNT(*) AS n FROM staff`).get().n).toBe(1);
  });

  it('makes up shifts and hands over the made-up statement as a PDF', async () => {
    await createPracticeStaff(practice, practiceStaffFrom(parseWagesStatement(statementItems({ people: [JEMIMA, HOLLY, ALAN] }))), ['Bar', 'Kitchen', 'Greens'], MANAGER, '2026');
    const made = await page(Practice, '/admin/staff/practice', MANAGER, { cookie: ON, form: { _action: 'simulate', from: '2026-10-19', to: '2026-11-22' } });
    expect(made.text).toMatch(/\d+ shifts made up for 2 people/);   // Jemima and Holly: Alan is salaried and Pat has no rate
    const pat = (practiceRaw.prepare(`SELECT id FROM staff WHERE first_name = 'Pat'`).get() as any).id;
    await setRate(practice, pat, { effective_from: '2026-01-01', pay_basis: 'hourly', hourly_rate: '12.21' }, MANAGER);
    await closePeriod(practice, '2026-11', '2026-10-19', '2026-11-22', MANAGER, new Date('2026-12-07T10:00:00Z'));

    const shown = await page(Practice, '/admin/staff/practice', MANAGER, { cookie: ON });
    expect(shown.text).toContain('Download the made-up statement');
    const pdf = await page(Practice, '/admin/staff/practice', MANAGER, { cookie: ON, form: { _action: 'pretend', month: '2026-11' } });
    expect(pdf.type).toBe('application/pdf');
    expect(new TextDecoder().decode(pdf.bytes.slice(0, 5))).toBe('%PDF-');
  });
});

describe('Wages in Sage in practice', () => {
  it('records in the pretend Sage, never the real one, and offers no switch to the real Sage', async () => {
    const pat = (practiceRaw.prepare(`SELECT id FROM staff WHERE first_name = 'Pat'`).get() as any).id;
    await saveFigures(practice, '2026-11', [{ staffId: pat, net: '500.00', tax: '50.00', pension: '20.00' }], MANAGER);
    const shown = await page(Wages, '/admin/staff/wages?month=2026-11', MANAGER, { cookie: ON });
    expect(shown.text).toContain('Practice: payments are recorded in a pretend Sage');
    expect(shown.text).not.toContain('Change whether this page sends to Sage');
    const recorded = await page(Wages, '/admin/staff/wages?month=2026-11', MANAGER, { cookie: ON, form: { _action: 'record', part: 'pay', date: '2026-11-27' } });
    expect(recorded.text).toContain('1 recorded in Sage');
    expect(practiceRaw.prepare(`SELECT COUNT(*) AS n FROM practice_sage_payments`).get().n).toBe(1);
    expect(sage.posted).toEqual([]);
    const switched = await page(Wages, '/admin/staff/wages?month=2026-11', MANAGER, { cookie: ON, form: { _action: 'mode', mode: 'live' } });
    expect(switched.text).toContain('always go to the pretend Sage');
    expect(realRaw.prepare(`SELECT COUNT(*) AS n FROM app_settings WHERE key = 'staff_wages_mode'`).get().n).toBe(0);
  });
});

describe('the staff app in practice', () => {
  const call = async (body: any, cookie: Record<string, string>) => {
    const jar = { ...cookie };
    const cookies = {
      get: (name: string) => (jar[name] ? { value: jar[name] } : undefined),
      set: (name: string, value: string) => { jar[name] = value; },
      delete: (name: string) => { delete jar[name]; },
    };
    const response = await staffApi({
      request: new Request('http://localhost/api/staff', { method: 'POST', body: JSON.stringify(body) }),
      locals: { runtime: { env: { DB: real, PRACTICE_DB: practice } } }, cookies,
    } as any);
    return { data: await response.json(), jar };
  };

  it('signs in against the practice copy, with its own phone cookie', async () => {
    const inPractice = await call({ action: 'request-code', email: '07700 900222' }, { avgc_staff_practice: '1' });
    expect(inPractice.data).toEqual({ success: true, channel: 'manager' });
    expect(inPractice.jar.avgc_staff_device_practice).toMatch(/^[0-9a-f]{64}$/);
    expect(inPractice.jar.avgc_staff_device).toBeUndefined();
    const outside = await call({ action: 'request-code', email: '07700 900222' }, {});
    expect(outside.data.success).toBe(false);
  });
});
