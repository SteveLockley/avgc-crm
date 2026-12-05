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
  const PERIOD = '/admin/staff/time?from=2026-11-23&to=2026-11-29';
  beforeEach(() => {
    raw.prepare(`INSERT INTO staff_clockings (staff_id, clock_in_at, clock_out_at, in_location, out_location, out_method) VALUES
      (?, '2026-11-23T09:45:00.000Z', '2026-11-23T16:00:00.000Z', 'ok', 'ok', 'now'),
      (?, '2026-11-25T16:00:00.000Z', '2026-11-25T21:30:00.000Z', 'out-of-range', 'ok', 'later'),
      (?, '2026-11-26T08:00:00.000Z', NULL, 'ok', NULL, NULL)`).run(jess, jess, sam);
  });

  it('shows hours, what needs checking, and the payroll sheet', async () => {
    const shown = await page(Time, PERIOD, OTHER);
    expect(shown.text).toContain('Sam Smith, since Thu 26 Nov 08:00');
    expect(shown.text).toContain('Clocked in away from the club');
    expect(shown.text).toContain('Finish time entered afterwards');
    expect(shown.text).toContain('Not clocked out');
    expect(shown.text).toContain('2 clockings need a look');
    expect(shown.text).toContain('Sam Smith has 1 clocking with no finish time.');
    expect(shown.text).toContain('11.75');
    expect(shown.text).toContain('for the Payroll group (manager, secretary, treasurer)');
    expect(shown.text).not.toContain('Download sheet');
  });

  it('gives the sheet as a file to the Payroll group only', async () => {
    expect((await page(Time, PERIOD + '&download=csv', OTHER)).status).toBe(403);
    const file = await page(Time, PERIOD + '&download=csv', MANAGER);
    expect(file.type).toContain('text/csv');
    expect(file.text).toContain('E014,Jess Jones,Bar,11.75,0,1 entry flagged');
    expect(file.text).not.toContain('12.21');
    expect((await page(Time, PERIOD + '&download=csv&pay=1', MANAGER)).text).toContain('hourly,12.21');
  });

  it('corrects a clocking, then closes the period once', async () => {
    const open = raw.prepare(`SELECT id FROM staff_clockings WHERE clock_out_at IS NULL`).get() as any;
    expect((await page(Time, PERIOD, OTHER, { _action: 'close' })).text).toContain('Only the Payroll group can close a pay period');
    expect((await page(Time, PERIOD, MANAGER, { _action: 'close' })).text).toContain('Sam Smith has 1 clocking with no finish time');

    const fixed = await page(Time, PERIOD, OTHER, { _action: 'edit', id: String(open.id), date: '2026-11-26', in: '08:00', out: '16:30', note: 'Forgot' });
    expect(fixed.location).toBe(PERIOD + '&ok=edited');

    expect((await page(Time, PERIOD, MANAGER, { _action: 'close' })).location).toBe(PERIOD + '&ok=closed');
    expect(raw.prepare(`SELECT from_date, to_date, sent_by, total_hours FROM staff_pay_periods`).all())
      .toEqual([{ from_date: '2026-11-23', to_date: '2026-11-29', sent_by: MANAGER, total_hours: 20.25 }]);

    expect((await page(Time, PERIOD, MANAGER, { _action: 'close' })).text).toContain('A period cannot be sent twice');
    const after = await page(Time, PERIOD, MANAGER);
    expect(after.text).toContain('They can no longer be changed.');
    expect(after.text).not.toContain('Close period: hours sent to payroll');
    expect(after.text).not.toContain('<summary>Correct</summary>');
    expect((await page(Time, PERIOD, OTHER, { _action: 'edit', id: String(open.id), date: '2026-11-26', in: '08:00', out: '18:00' })).text).toContain('gone to payroll');
  });
});
