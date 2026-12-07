// Hours & payroll: closing a month sends the sheet; the copy sent opens through the CRM, Payroll group only.
import { describe, it, expect, beforeEach } from 'vitest';
import { experimental_AstroContainer as AstroContainer } from 'astro/container';
import Time from '../../src/pages/admin/staff/time.astro';
import { fakeD1 } from '../helpers/fake-d1';
import { staffDatabase } from '../helpers/staff-db';
import { addClocking, saveStaff, setRate } from '../../src/lib/staff/admin';
import { savePayrollEmail, type SheetSender } from '../../src/lib/staff/sending';

const MANAGER = 'manager@alnmouthvillage.golf';     // in the Payroll group
const OTHER = 'someone@alnmouthvillage.golf';        // a CRM admin who is not

let raw: any, db: any;
let files: Map<string, Uint8Array>, emails: any[];
const sender: SheetSender = {
  async upload(folder, name, bytes) { files.set(`${folder}/${name}`, bytes); return `${folder}/${name}`; },
  async download(path) { return files.get(path) ?? null; },
  async email(message) { emails.push(message); return { success: true }; },
};

beforeEach(async () => {
  raw = staffDatabase(); db = fakeD1(raw);
  files = new Map(); emails = [];
  const holly = await saveStaff(db, { first_name: 'Holly', surname: 'Baker', department: 'Bar' });
  await setRate(db, holly, { effective_from: '2026-01-01', pay_basis: 'hourly', hourly_rate: '12.50' }, MANAGER);
  await addClocking(db, { staffId: holly, date: '2026-11-03', in: '10:00', out: '16:00' }, MANAGER);
  await savePayrollEmail(db, 'payroll@example.org');
});

async function page(path: string, email: string, form?: Record<string, string>) {
  const container = await AstroContainer.create();
  const request = form
    ? new Request(`http://localhost${path}`, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(form).toString() })
    : new Request(`http://localhost${path}`);
  const response = await container.renderToResponse(Time, { request, locals: { runtime: { env: { DB: db } }, user: { email, name: 'T', role: 'admin' }, sheetSender: sender } as any });
  const bytes = new Uint8Array(await response.arrayBuffer());
  return { status: response.status, location: response.headers.get('location'), type: response.headers.get('content-type'), bytes, text: new TextDecoder().decode(bytes).replace(/&#39;/g, "'") };
}

describe('sending the sheet', () => {
  it('closes the month, saves the sheet, emails it from the person closing it, and shows where it went', async () => {
    const before = await page('/admin/staff/time?month=2026-11', MANAGER);
    expect(before.text).toContain('emails it from your address, manager@alnmouthvillage.golf to payroll@example.org');
    const closed = await page('/admin/staff/time?month=2026-11', MANAGER, { _action: 'close' });
    expect(closed.location).toBe('/admin/staff/time?month=2026-11&ok=closed');
    expect(emails).toHaveLength(1);
    expect(emails[0]).toMatchObject({ to: 'payroll@example.org', from: MANAGER });

    const after = await page('/admin/staff/time?month=2026-11', MANAGER);
    expect(after.text).toMatch(/Emailed to <strong[^>]*>payroll@example.org<\/strong>/);
    expect(after.text).toContain('Open the sheet sent');
    const file = await page('/admin/staff/time?month=2026-11&sheetfile=1', MANAGER);
    expect(file.type).toBe('application/pdf');
    expect(new TextDecoder().decode(file.bytes.slice(0, 5))).toBe('%PDF-');

    const again = await page('/admin/staff/time?month=2026-11', MANAGER, { _action: 'send-sheet' });
    expect(again.location).toBe('/admin/staff/time?month=2026-11&ok=sent');
    expect(emails).toHaveLength(2);
  });

  it('keeps the sheet and its address to the Payroll group', async () => {
    await page('/admin/staff/time?month=2026-11', MANAGER, { _action: 'close' });
    const refused = await page('/admin/staff/time?month=2026-11&sheetfile=1', OTHER);
    expect(refused.status).toBe(403);
    const shown = await page('/admin/staff/time?month=2026-11', OTHER);
    expect(shown.text).not.toContain('payroll@example.org');
    const changed = await page('/admin/staff/time?month=2026-11', OTHER, { _action: 'payroll-email', email: 'x@example.org' });
    expect(changed.text).toContain('Only the Payroll group can change where the sheet is sent');
    const resend = await page('/admin/staff/time?month=2026-11', OTHER, { _action: 'send-sheet' });
    expect(resend.text).toContain('Only the Payroll group can send the sheet');
    expect(emails).toHaveLength(1);
  });

  it('changes the address', async () => {
    const saved = await page('/admin/staff/time?month=2026-11', MANAGER, { _action: 'payroll-email', email: 'new@example.org' });
    expect(saved.status).toBe(302);
    expect((await page('/admin/staff/time?month=2026-11', MANAGER)).text).toContain('The sheet is emailed to new@example.org');
  });
});
