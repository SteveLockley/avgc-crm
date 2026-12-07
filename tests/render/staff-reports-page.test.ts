// Staff > DCS reports: the bureau's reports listed, fetched on request, and opened through the CRM. Payroll group only.
import { describe, it, expect, beforeEach } from 'vitest';
import { experimental_AstroContainer as AstroContainer } from 'astro/container';
import Reports from '../../src/pages/admin/staff/reports.astro';
import { fakeD1 } from '../helpers/fake-d1';
import { staffDatabase } from '../helpers/staff-db';
import { saveDcsEmail, type DcsPortal, type ReportStore } from '../../src/lib/staff/dcs-reports';

const MANAGER = 'manager@alnmouthvillage.golf';     // in the Payroll group
const OTHER = 'someone@alnmouthvillage.golf';        // a CRM admin who is not
const CO = 'EXAMPLE GOLF CLUB LTD';

let db: any;
let files: Map<string, Uint8Array>;
const docs = [
  { attachId: '301', arrivedAt: '2026-12-07 16:00', title: `Monthly PAYE & N.I. Summary - ${CO} - 06/11/2026 to 05/12/2026`, href: '' },
  { attachId: '202', arrivedAt: '2026-11-26 13:10', title: `${CO}, Wages Statement, 28-11-2026 (Period - 08 )`, href: '' },
  { attachId: '101', arrivedAt: '2026-05-28 09:00', title: `${CO}, Holiday Report, 06-05-2026 (Period - 02 Revision - 1)`, href: '' },
];
const portal: DcsPortal = {
  async page(start) { return { docs: start ? [] : docs, total: docs.length }; },
  async download(id) { return { bytes: new TextEncoder().encode(`%PDF-1.4 report ${id}`), contentType: 'application/pdf', fileName: null }; },
  async close() {},
};
const store: ReportStore = {
  async save(folder, name, bytes) { files.set(`${folder}/${name}`, bytes); return `${folder}/${name}`; },
  async read(path) { return files.get(path) ?? null; },
};

beforeEach(async () => {
  db = fakeD1(staffDatabase());
  files = new Map();
  await saveDcsEmail(db, 'club@example.org');
});

async function page(path: string, email: string, form?: Record<string, string>) {
  const container = await AstroContainer.create();
  const request = form
    ? new Request(`http://localhost${path}`, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(form).toString() })
    : new Request(`http://localhost${path}`);
  const response = await container.renderToResponse(Reports, { request, locals: { runtime: { env: { DB: db } }, user: { email, name: 'T', role: 'admin' }, dcsPortal: async () => portal, reportStore: store } as any });
  const bytes = new Uint8Array(await response.arrayBuffer());
  return { status: response.status, location: response.headers.get('location'), type: response.headers.get('content-type'), bytes, text: new TextDecoder().decode(bytes).replace(/&#39;/g, "'").replace(/&amp;/g, '&') };
}

describe('DCS reports page', () => {
  it('fetches the reports, lists them with what they are, and opens one', async () => {
    const empty = await page('/admin/staff/reports', MANAGER);
    expect(empty.text).toContain('No reports yet');
    expect(empty.text).toContain('club@example.org');

    const checked = await page('/admin/staff/reports', MANAGER, { _action: 'check' });
    expect(checked.text).toContain('3 new reports on the portal; 3 saved in SharePoint');
    for (const piece of ['PAYE & NI Summary', 'Wages Statement', 'Holiday Report', 'Revision 1', 'November 2026', 'May 2026', '26/11/2026 13:10']) expect(checked.text).toContain(piece);
    expect(checked.text).not.toContain(CO);   // the company's name is taken off every title
    expect(checked.text).toMatch(/<option[^>]*value="Wages Statement"/);
    expect(checked.text).toMatch(/<option[^>]*value="2026-11"[^>]*>November 2026/);
    expect([...files.keys()]).toContain('Payroll/DCS reports/2026/2026-11/2026-11-28 Wages Statement (202).pdf');

    const file = await page('/admin/staff/reports?file=202', MANAGER);
    expect(file.type).toBe('application/pdf');
    expect(new TextDecoder().decode(file.bytes)).toBe('%PDF-1.4 report 202');

    const later = await page('/admin/staff/reports', MANAGER);
    expect(later.text).toMatch(/Last checked .* by manager@alnmouthvillage.golf: all well/);
  });

  it('is for the Payroll group only', async () => {
    await page('/admin/staff/reports', MANAGER, { _action: 'check' });
    const shown = await page('/admin/staff/reports', OTHER);
    expect(shown.text).toContain('for the Payroll group only');
    expect(shown.text).not.toContain('Wages Statement');
    expect(shown.text).not.toContain('club@example.org');
    expect((await page('/admin/staff/reports?file=202', OTHER)).status).toBe(403);
    const refused = await page('/admin/staff/reports', OTHER, { _action: 'check' });
    expect(refused.text).toContain('Only the Payroll group can fetch the payroll reports');
  });

  it('changes the sign-in address', async () => {
    const saved = await page('/admin/staff/reports', MANAGER, { _action: 'email', email: 'Payroll@Example.org' });
    expect(saved.location).toBe('/admin/staff/reports?ok=email');
    expect((await page('/admin/staff/reports?ok=email', MANAGER)).text).toContain('payroll@example.org');
  });
});
