// The Staff pages in the CRM, rendered and driven through their forms.
import { describe, it, expect, beforeEach } from 'vitest';
import { experimental_AstroContainer as AstroContainer } from 'astro/container';
import Database from 'better-sqlite3';
import People from '../../src/pages/admin/staff/index.astro';
import Rota from '../../src/pages/admin/staff/rota.astro';
import Time from '../../src/pages/admin/staff/time.astro';
import { fakeD1 } from '../helpers/fake-d1';
import { staffDatabase } from '../helpers/staff-db';
import { saveStaff, saveWeekRota, setRate } from '../../src/lib/staff/admin';

const MANAGER = 'manager@alnmouthvillage.golf';     // in the Payroll group
const OTHER = 'steve.lockley@alnmouthvillage.golf';  // a CRM admin who is not

let raw: Database.Database;
let db: any;
let jess: number, sam: number;

beforeEach(async () => {
  raw = staffDatabase();
  db = fakeD1(raw);
  jess = await saveStaff(db, { first_name: 'Jess', surname: 'Jones', email: 'jess@example.org', department: 'Bar', role: 'Bar Staff', payroll_ref: 'E014', contracted_hours: 16, holiday_days: 12 });
  sam = await saveStaff(db, { first_name: 'Sam', surname: 'Smith', department: 'Kitchen', role: 'Chef' });
  await setRate(db, jess, { effective_from: '2026-04-01', pay_basis: 'hourly', hourly_rate: 12.21 }, MANAGER);
});

async function page(Page: any, path: string, email: string, form?: Record<string, string>) {
  const container = await AstroContainer.create();
  const url = `http://localhost${path}`;
  const request = form
    ? new Request(url, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(form).toString() })
    : new Request(url);
  const response = await container.renderToResponse(Page, {
    request, locals: { runtime: { env: { DB: db } }, user: { email, name: 'T', role: 'admin' } },
  });
  return { status: response.status, location: response.headers.get('location'), type: response.headers.get('content-type'), text: await response.text() };
}

describe('People', () => {
  it('lists staff by department, with pay only for the Payroll group', async () => {
    const forManager = await page(People, '/admin/staff', MANAGER);
    expect(forManager.text).toContain('Jess Jones');
    expect(forManager.text).toContain('Payroll E014');
    expect(forManager.text).toContain('£12.21 an hour');
    expect(forManager.text).toContain('Not signed in yet');

    const forOther = await page(People, '/admin/staff', OTHER);
    expect(forOther.text).toContain('Jess Jones');
    expect(forOther.text).not.toContain('12.21');
    expect(forOther.text).toContain('Pay rates are shown only to the Payroll group');
    expect((await page(People, `/admin/staff?edit=${jess}`, OTHER)).text).not.toContain('New rate starts on');
  });

  it('adds a person, and sets a pay rate only when the admin may', async () => {
    const add = { _action: 'save-staff', first_name: 'Abby', surname: 'Hall', department: 'Bar', employment: 'payroll', active: '1', new_rate_from: '2026-12-01', pay_basis: 'hourly', hourly_rate: '11.50' };
    expect(await page(People, '/admin/staff', OTHER, add)).toMatchObject({ status: 302, location: '/admin/staff?ok=saved' });
    expect(raw.prepare(`SELECT COUNT(*) AS n FROM staff_pay_rates`).get()).toEqual({ n: 1 });   // a non-payroll admin cannot set pay

    await page(People, '/admin/staff', MANAGER, { ...add, first_name: 'Charlie' });
    expect(raw.prepare(`SELECT hourly_rate FROM staff_pay_rates r JOIN staff s ON s.id = r.staff_id WHERE s.first_name = 'Charlie'`).get()).toEqual({ hourly_rate: 11.5 });

    const bad = await page(People, '/admin/staff', MANAGER, { _action: 'save-staff', first_name: 'Dup', email: 'jess@example.org', active: '1' });
    expect(bad.status).toBe(200);
    expect(bad.text).toContain('already has that email address');
    expect(bad.text).toContain('value="Dup"');   // what was typed is kept
  });

  it('shows a phone waiting for approval and acts on the decision', async () => {
    raw.prepare(`INSERT INTO staff_devices (staff_id, token_hash, label, status, created_at) VALUES (?, 'old', 'iPhone, Safari', 'active', '2026-11-01T10:00:00Z'), (?, 'new', 'Android phone, Chrome', 'pending', '2026-12-05T09:00:00Z')`).run(jess, jess);
    const before = await page(People, '/admin/staff', OTHER);
    expect(before.text).toContain('has signed in on a different phone (Android phone, Chrome');
    const pending = raw.prepare(`SELECT id FROM staff_devices WHERE status = 'pending'`).get() as any;
    expect((await page(People, '/admin/staff', OTHER, { _action: 'device-approve', device: String(pending.id) })).location).toBe('/admin/staff?ok=approved');
    expect(raw.prepare(`SELECT token_hash, status FROM staff_devices ORDER BY id`).all()).toEqual([{ token_hash: 'old', status: 'revoked' }, { token_hash: 'new', status: 'active' }]);
  });

  it('sets where the club is', async () => {
    expect((await page(People, '/admin/staff', OTHER, { _action: 'save-site', name: 'Clubhouse', lat: '55.39', lng: '-1.61', radius_m: '150' })).location).toBe('/admin/staff?ok=site#club');
    expect((await page(People, '/admin/staff', OTHER)).text).toContain('55.39000, -1.61000');
    expect((await page(People, '/admin/staff', OTHER, { _action: 'save-site', name: 'X', lat: '0', lng: '0' })).text).toContain('The location is not valid');
  });

  it('says what to do before the tables exist', async () => {
    raw.exec('DROP TABLE staff_clockings; DROP TABLE staff_shifts; DROP TABLE staff_devices; DROP TABLE staff_login_codes; DROP TABLE staff_pay_rates; DROP TABLE staff');
    for (const [Page, path] of [[People, '/admin/staff'], [Rota, '/admin/staff/rota'], [Time, '/admin/staff/time']] as const) {
      expect((await page(Page, path, MANAGER)).text).toContain('Run migration 071_staff_time.sql');
    }
  });
});

describe('Rota', () => {
  it('shows the week as a grid and saves what is typed into it', async () => {
    await saveWeekRota(db, '2026-12-07', [{ staffId: jess, date: '2026-12-07', start: '09:45', end: '16:00' }], MANAGER);
    const shown = await page(Rota, '/admin/staff/rota?week=2026-12-09', MANAGER);
    expect(shown.text).toContain('Week of Mon 7 Dec 2026');
    expect(shown.text).toMatch(new RegExp(`name="s_${jess}_0"[^>]*value="09:45"`));
    expect(shown.text).toContain('6h 15m');
    expect(shown.text).toContain('Hourly wages for this rota: £76.31');   // 6.25 h at £12.21

    const saved = await page(Rota, '/admin/staff/rota?week=2026-12-07', OTHER, {
      [`s_${jess}_0`]: '11:00', [`e_${jess}_0`]: '17:00',       // Monday moved
      [`h_${jess}_2`]: '1',                                     // Wednesday holiday
      [`s_${sam}_5`]: '18:00', [`e_${sam}_5`]: '01:00',         // Saturday late
    });
    expect(saved).toMatchObject({ status: 302, location: '/admin/staff/rota?week=2026-12-07&ok=saved' });
    expect(raw.prepare(`SELECT staff_id, starts_at, ends_at, kind FROM staff_shifts ORDER BY starts_at`).all()).toEqual([
      { staff_id: jess, starts_at: '2026-12-07T11:00:00.000Z', ends_at: '2026-12-07T17:00:00.000Z', kind: 'shift' },
      { staff_id: jess, starts_at: '2026-12-09T00:00:00.000Z', ends_at: '2026-12-10T00:00:00.000Z', kind: 'holiday' },
      { staff_id: sam, starts_at: '2026-12-12T18:00:00.000Z', ends_at: '2026-12-13T01:00:00.000Z', kind: 'shift' },
    ]);
    expect((await page(Rota, '/admin/staff/rota?week=2026-12-07', OTHER)).text).not.toContain('Hourly wages');

    // Half a shift is refused and nothing is saved
    const bad = await page(Rota, '/admin/staff/rota?week=2026-12-07', OTHER, { [`s_${jess}_1`]: '09:00' });
    expect(bad.text).toContain('needs both a start and a finish time');
    expect(raw.prepare(`SELECT COUNT(*) AS n FROM staff_shifts`).get()).toEqual({ n: 3 });
  });

  it('copies last week into an empty week', async () => {
    await saveWeekRota(db, '2026-11-30', [{ staffId: jess, date: '2026-12-01', start: '09:45', end: '16:00' }], MANAGER);
    expect((await page(Rota, '/admin/staff/rota?week=2026-12-07', OTHER, { _action: 'copy' })).location).toBe('/admin/staff/rota?week=2026-12-07&ok=copied');
    expect((await page(Rota, '/admin/staff/rota?week=2026-12-07', OTHER)).text).toMatch(new RegExp(`name="s_${jess}_1"[^>]*value="09:45"`));
  });
});

describe('Hours & payroll', () => {
  const WEEK = '/admin/staff/time?from=2026-11-23&to=2026-11-29';
  const MONTH = '/admin/staff/time?month=2026-12';                      // by the rule, 23 November to 20 December
  const MONTH_DATES = MONTH + '&from=2026-11-23&to=2026-12-20';
  const SHORT = MONTH + '&from=2026-11-23&to=2026-11-29';               // December's dates changed, so it can be closed in these tests
  beforeEach(() => {
    raw.prepare(`INSERT INTO staff_clockings (staff_id, clock_in_at, clock_out_at, in_location, out_location, out_method) VALUES
      (?, '2026-11-23T09:45:00.000Z', '2026-11-23T16:00:00.000Z', 'ok', 'ok', 'now'),
      (?, '2026-11-25T16:00:00.000Z', '2026-11-25T21:30:00.000Z', 'out-of-range', 'ok', 'later'),
      (?, '2026-11-26T08:00:00.000Z', NULL, 'ok', NULL, NULL)`).run(jess, jess, sam);
  });

  it('shows a week\'s hours and what needs checking, and offers the pay months', async () => {
    const shown = await page(Time, WEEK, OTHER);
    expect(shown.text).toContain('Sam Smith, since Thu 26 Nov 08:00');
    expect(shown.text).toContain('Clocked in away from the club');
    expect(shown.text).toContain('Finish time entered afterwards');
    expect(shown.text).toContain('Not clocked out');
    expect(shown.text).toContain('2 clockings need a look');
    expect(shown.text).toContain('Wages information for the payroll bureau');
    expect(shown.text).toMatch(/href="\/admin\/staff\/time\?month=\d{4}-\d{2}"/);
    expect(shown.text).not.toContain('Hours worked from');
  });

  it('shows a pay month\'s sheet, with pay only for the Payroll group', async () => {
    const forOther = await page(Time, MONTH, OTHER);
    expect(forOther.text).toContain('Wages information for December 2026');
    expect(forOther.text).toContain('hours worked from Monday 23 November 2026 to Sunday 20 December 2026');
    expect(forOther.text).toContain('third working week, Sunday 20 December 2026; hours after that go on next month');
    expect(forOther.text).toContain('Sam Smith has 1 clocking with no finish time.');
    expect(forOther.text).toContain('11.75');
    expect(forOther.text).not.toContain('12.21');
    expect(forOther.text).not.toContain('name="h_');
    expect(forOther.text).not.toContain('to print or save as a PDF');
    expect(forOther.text).toContain('are for the Payroll group (manager, secretary, treasurer)');

    const forManager = await page(Time, MONTH, MANAGER);
    expect(forManager.text).toContain('£12.21');
    expect(forManager.text).toContain(`name="h_${jess}"`);
    expect(forManager.text).toContain('Sam Smith has no pay rate. Set one on the People page.');
    expect(forManager.text).toContain('Close December 2026: sent to payroll');
    // Dates the manager has changed are kept, and said to be changed
    expect((await page(Time, SHORT, MANAGER)).text).toContain('By the usual rule December 2026 pay would stop on Sunday 20 December 2026; these dates have been changed.');
  });

  it('takes holiday pay from the Payroll group and puts it on the sheet for the bureau', async () => {
    const holiday = { _action: 'holiday', [`h_${jess}`]: '120', [`h_${sam}`]: '' };
    expect((await page(Time, MONTH, OTHER, holiday)).text).toContain('Only the Payroll group can set holiday pay');
    expect((await page(Time, MONTH, MANAGER, { ...holiday, [`h_${jess}`]: 'plenty' })).text).toContain('holiday pay must be a number');
    expect((await page(Time, MONTH, MANAGER, holiday)).location).toBe(MONTH_DATES + '&ok=holiday');
    expect(raw.prepare(`SELECT pay_month, staff_id, pence, entered_by FROM staff_holiday_pay`).all())
      .toEqual([{ pay_month: '2026-12', staff_id: jess, pence: 12000, entered_by: MANAGER }]);
    expect((await page(Time, MONTH, MANAGER)).text).toContain('value="120.00"');

    expect((await page(Time, MONTH + '&print=1', OTHER)).status).toBe(403);
    expect((await page(Time, MONTH + '&download=csv', OTHER)).status).toBe(403);
    const printed = await page(Time, MONTH + '&print=1', MANAGER);
    expect(printed.type).toContain('text/html');
    expect(printed.text).toContain('<span>Alnmouth Village Golf Club</span><span>Wages information for December 2026</span>');
    expect(printed.text).toContain('<tr><th scope="row">Jess Jones</th><td class="num">12.21</td><td class="num">11.75</td><td>Plus £120 of Holiday Pay</td></tr>');
    expect(printed.text).not.toContain('st-tabs');      // the sheet alone, not a CRM page
    const file = await page(Time, MONTH + '&download=csv', MANAGER);
    expect(file.type).toContain('text/csv');
    expect(file.text).toContain('Jess Jones,12.21,11.75,Plus £120 of Holiday Pay');
  });

  it('corrects a clocking, then closes the month once', async () => {
    await setRate(db, sam, { effective_from: '2026-04-01', pay_basis: 'hourly', hourly_rate: 14 }, MANAGER);
    const open = raw.prepare(`SELECT id FROM staff_clockings WHERE clock_out_at IS NULL`).get() as any;
    expect((await page(Time, SHORT, OTHER, { _action: 'close' })).text).toContain('Only the Payroll group can close a pay month');
    expect((await page(Time, SHORT, MANAGER, { _action: 'close' })).text).toContain('Sam Smith has 1 clocking with no finish time');
    expect((await page(Time, WEEK, MANAGER, { _action: 'close' })).text).toContain('Choose the pay month first');

    const fixed = await page(Time, SHORT, OTHER, { _action: 'edit', id: String(open.id), date: '2026-11-26', in: '08:00', out: '16:30', note: 'Forgot' });
    expect(fixed.location).toBe(SHORT + '&ok=edited');

    expect((await page(Time, SHORT, MANAGER, { _action: 'close' })).location).toBe(MONTH + '&ok=closed');
    expect(raw.prepare(`SELECT pay_month, from_date, to_date, sent_by, total_hours FROM staff_pay_periods`).all())
      .toEqual([{ pay_month: '2026-12', from_date: '2026-11-23', to_date: '2026-11-29', sent_by: MANAGER, total_hours: 20.25 }]);

    // Closed: the month keeps the dates it went with, whatever is asked for, and nothing in it can change
    expect((await page(Time, MONTH_DATES, MANAGER, { _action: 'close' })).text).toContain('December 2026 has already gone to payroll. A month cannot be sent twice.');
    const after = await page(Time, MONTH_DATES, MANAGER);
    expect(after.text).toContain('hours worked from Monday 23 November 2026 to Sunday 29 November 2026');
    expect(after.text).toContain('They can no longer be changed.');
    expect(after.text).not.toContain('Close December 2026');
    expect(after.text).not.toContain('<summary>Correct</summary>');
    expect(after.text).not.toContain('name="h_');
    expect(after.text).toContain('Wages in Sage for December 2026');
    expect(after.text).toContain('Months already sent');
    expect((await page(Time, MONTH, MANAGER, { _action: 'holiday', [`h_${jess}`]: '50' })).text).toContain('Its holiday pay can no longer be changed');
    expect((await page(Time, WEEK, OTHER, { _action: 'edit', id: String(open.id), date: '2026-11-26', in: '08:00', out: '18:00' })).text).toContain('gone to payroll');
    // and January picks up where it stopped
    expect((await page(Time, '/admin/staff/time?month=2027-01', MANAGER)).text).toContain('hours worked from Monday 30 November 2026 to Sunday 17 January 2027');
  });
});
