// The payroll bureau's reports, fetched from its portal. The portal here is a
// stand-in that answers like the real one (made-up company, sessions and files).
import { describe, it, expect, beforeEach } from 'vitest';
import { fakeD1 } from './helpers/fake-d1';
import { staffDatabase } from './helpers/staff-db';
import {
  DCS_BASE, describeReport, listReports, loadSyncStatus, parseDocumentsPage, reportFileName, saveDcsEmail, shortTitle, signInToDcs,
  syncDcsReports, type ReportStore,
} from '../src/lib/staff/dcs-reports';

const NOW = new Date('2026-12-07T19:30:00Z');
const CO = 'EXAMPLE GOLF CLUB LTD';
const SESSION = 'AAAA1111-2222-3333-4444-555566667777';
const CLIENT = 'cccc0000-1111-2222-3333-444455556666';

interface Doc { id: string; arrived: string; title: string }   // arrived as the portal shows it: DD-MM-YYYY HH:MM

function month(day: string, period: string, revision = '', arrived = `${day} 13:10`): Doc[] {
  const kinds = ['Payslips Report (printed only)', 'Payment Listing', 'Holiday Report', 'Wages Statement', 'Pension Report', 'Payroll Reconciliation'];
  const base = Number(day.replace(/-/g, '').slice(0, 4)) * 10;
  return kinds.map((kind, i) => ({ id: String(base + i), arrived, title: `${CO}, ${kind}, ${day} (Period - ${period} ${revision})` }));
}

const loginPage = (error = '') => `<form name="pageForm"  id="pageForm" action="/customer/?sessionvar=42" method="post">
  <input type="hidden" name="formAction" value="login"><input type="hidden" name="orgcode" value="BUREAU">
  <input name="override2stage" type="hidden" value="Y"><input name="companycode" type="hidden" size=20 value="BUREAU">
  <input name="useremail" type="text" value=""><input name="pword" id="pword" type="password"><input name="password" id="password" type="hidden" value="">
  <center><span class="errorsig">${error}</span></center></form>`;

const homePage = `<a href="/customer/portal/${SESSION}">Home</a><a href="/customer/edocs/${SESSION}/${CLIENT}">Documents</a>
  <a href="/customer/edocsa/${SESSION}/${CLIENT}">Archive</a><a href="/customer/logoff/${SESSION}">Log off</a>`;

function listPage(docs: Doc[], start: number, total: number) {
  const rows = docs.map((doc, i) => `<tr onmouseover="MouseOver(${i})" onmouseout="MouseOut(${i})" >
    <td class="row_${i} col_0 "> </td><td class="row_${i} col_1 altcol"> <span>${doc.arrived}</span> </td>
    <td class="row_${i} col_2 "> ${doc.title.replace(/&/g, '&amp;')} </td>
    <td class="row_${i} col_3 altcol"> <a href="/customer/view_oedoc_attachment/${SESSION}/99?attachid=${doc.id}" target = "_blank" >View</a> </td></tr>`).join('');
  return `<table><tr><th>Date Arrived</th><th>Document</th><th>Action</th></tr>${rows}</table>
    <span>${start + 1} to ${start + docs.length} of ${total} results
            </span>`;
}

/** A stand-in for the portal, answering the requests the real one gets. */
function fakePortal(all: Doc[], options: { password?: string; signOutAfter?: number } = {}) {
  const calls: string[] = [];
  let requests = 0;
  let signedIn = false;
  const fetcher = async (url: string, init: RequestInit = {}) => {
    const { pathname, search, searchParams } = new URL(url);
    calls.push(`${init.method || 'GET'} ${pathname}${search}`);
    const cookie = String((init.headers as any)?.Cookie || '');
    const html = (body: string, extra: Record<string, string> = {}) => new Response(body, { headers: { 'Content-Type': 'text/html', ...extra } });
    if (pathname === '/customer/' && init.method === 'POST') {
      const form = new URLSearchParams(String(init.body));
      if (form.get('orgcode') !== 'BUREAU' || form.get('useremail') !== 'club@example.org' || form.get('password') !== (options.password ?? 'right')) return html(loginPage('Invalid sign-on'));
      signedIn = true;
      return new Response(null, { status: 302, headers: { Location: `portal/${SESSION}`, 'Set-Cookie': `${SESSION}=yes; path=/` } });
    }
    if (pathname === '/customer/') return html(loginPage());
    const live = signedIn && cookie.includes(`${SESSION}=yes`) && (options.signOutAfter == null || ++requests <= options.signOutAfter);
    if (!live) return new Response(null, { status: 302, headers: { Location: '/customer/' } });
    if (pathname === `/customer/portal/${SESSION}`) return html(homePage);
    if (pathname === `/customer/edocs/${SESSION}/${CLIENT}`) {
      const start = Number(searchParams.get('start') || 0);
      return html(listPage(all.slice(start, start + 15), start, all.length));
    }
    if (pathname.startsWith(`/customer/view_oedoc_attachment/${SESSION}/`)) {
      const doc = all.find(d => d.id === searchParams.get('attachid'));
      if (!doc) return new Response('Not found', { status: 404 });
      return new Response(new TextEncoder().encode(`%PDF-1.4 ${doc.title}`), { headers: { 'Content-Type': 'application/pdf', 'Content-Disposition': `inline; filename="${doc.title}.pdf"` } });
    }
    if (pathname === `/customer/logoff/${SESSION}`) { signedIn = false; return new Response(null, { status: 302, headers: { Location: '/customer/' } }); }
    return new Response('?', { status: 404 });
  };
  return { fetcher, calls };
}

function fakeStore(options: { failOn?: string } = {}) {
  const files = new Map<string, Uint8Array>();
  const store: ReportStore = {
    async save(folder, name, bytes) {
      if (options.failOn && name.includes(options.failOn)) throw new Error('Saving failed (507): no room');
      files.set(`${folder}/${name}`, bytes); return `${folder}/${name}`;
    },
    async read(path) { return files.get(path) ?? null; },
  };
  return { files, store };
}

let db: any;
beforeEach(() => { db = fakeD1(staffDatabase()); });

describe('reading the portal', () => {
  it('knows each kind of report, its month and tax period', () => {
    expect(describeReport(`${CO}, Wages Statement, 28-11-2026 (Period - 08 )`, '2026-11-26 13:10'))
      .toEqual({ type: 'Wages Statement', payDate: '2026-11-28', taxPeriod: 8, revision: null, payMonth: '2026-11' });
    expect(describeReport(`${CO}, Payslips Report (printed only), 06-05-2026 (Period - 02 Revision - 1)`, '2026-05-28 09:00'))
      .toEqual({ type: 'Payslips Report', payDate: '2026-05-06', taxPeriod: 2, revision: 1, payMonth: '2026-05' });
    expect(describeReport(`Monthly PAYE & N.I. Summary - ${CO} - 06/11/2026 to 05/12/2026`, '2026-12-07 16:00'))
      .toEqual({ type: 'PAYE & NI Summary', payDate: null, taxPeriod: 8, revision: null, payMonth: '2026-11' });
    expect(describeReport('Monthly PAYE & N.I. Summary - X LTD - 06/04/2026 to 05/05/2026', '2026-05-06 09:00').taxPeriod).toBe(1);
    expect(describeReport('P A Y E and N I Payments', '2025-10-10 13:20')).toMatchObject({ type: 'PAYE & NI Payments', payMonth: '2025-10' });
    expect(describeReport('p60', '2026-05-06 08:50').type).toBe('P60');
    expect(describeReport('A PERSON P45', '2024-07-03 07:09').type).toBe('P45');
    expect(describeReport('Something new', '2026-01-02 10:00')).toMatchObject({ type: 'Other', payMonth: '2026-01' });
  });

  it('names the saved files so they sort by date, and keeps two alike apart', () => {
    const at = { arrived_at: '2026-11-26 13:10', title: `${CO}, Wages Statement, 28-11-2026 (Period - 08 Revision - 1)` };
    expect(reportFileName({ ...at, attach_id: '7', report_type: 'Wages Statement', pay_date: '2026-11-28', pay_month: '2026-11', revision: 1 }))
      .toBe('2026-11-28 Wages Statement revision 1 (7).pdf');
    expect(reportFileName({ ...at, attach_id: '8', report_type: 'PAYE & NI Summary', pay_date: null, pay_month: '2026-11', revision: null }))
      .toBe('2026-11 PAYE & NI Summary (8).pdf');
    expect(shortTitle(`Monthly PAYE & N.I. Summary - ${CO} - 06/11/2026 to 05/12/2026`)).toBe('Monthly PAYE & N.I. Summary - 06/11/2026 to 05/12/2026');
    expect(shortTitle(`${CO}, Holiday Report, 28-11-2026 (Period - 08 )`)).toBe('Holiday Report, 28-11-2026 (Period - 08 )');
  });

  it('reads a page of the list', () => {
    const page = parseDocumentsPage(listPage([{ id: '9', arrived: '07-12-2026 16:00', title: `Monthly PAYE & N.I. Summary - ${CO} - 06/11/2026 to 05/12/2026` }], 0, 242));
    expect(page).toEqual({ total: 242, docs: [{ attachId: '9', arrivedAt: '2026-12-07 16:00', title: `Monthly PAYE & N.I. Summary - ${CO} - 06/11/2026 to 05/12/2026`, href: `/customer/view_oedoc_attachment/${SESSION}/99?attachid=9` }] });
  });
});

describe('signing in', () => {
  it('signs in with the form, follows the session, pages through and downloads', async () => {
    const docs = [...month('28-11-2026', '08'), ...month('28-10-2026', '07'), ...month('28-09-2026', '06')];
    const { fetcher, calls } = fakePortal(docs);
    const portal = await signInToDcs('club@example.org', 'right', fetcher);
    const first = await portal.page(0);
    expect(first.docs).toHaveLength(15);
    expect(first.total).toBe(18);
    expect((await portal.page(15)).docs.map(d => d.attachId)).toEqual(docs.slice(15).map(d => d.id));
    const file = await portal.download(docs[3].id);
    expect(new TextDecoder().decode(file.bytes)).toContain('Wages Statement');
    expect(file).toMatchObject({ contentType: 'application/pdf', fileName: `${docs[3].title}.pdf` });
    await portal.close();
    expect(calls.at(-2)).toBe(`GET /customer/logoff/${SESSION}`);
  });

  it('says when DCS does not accept the sign-in, with what the portal said', async () => {
    await expect(signInToDcs('club@example.org', 'wrong', fakePortal([]).fetcher)).rejects.toThrow('DCS did not accept the sign-in ("Invalid sign-on")');
  });
});

describe('fetching the reports', () => {
  const open = (docs: Doc[], options = {}) => () => signInToDcs('club@example.org', 'right', fakePortal(docs, options).fetcher);

  it('reads the whole list the first time, saves the newest first, a few at a time', async () => {
    const docs = [...month('28-11-2026', '08'), ...month('28-10-2026', '07', '', '26-10-2026 08:50'), ...month('28-09-2026', '06', '', '25-09-2026 08:50')];
    const { files, store } = fakeStore();
    const first = await syncDcsReports(db, open(docs), store, { by: 'scheduled', max: 10, now: NOW });
    expect(first).toMatchObject({ found: 18, saved: 10, failed: 0, waiting: 8, error: null });
    expect([...files.keys()][0]).toBe('Payroll/DCS reports/2026/2026-11/2026-11-28 Payroll Reconciliation (28115).pdf');
    expect([...files.keys()]).toContain('Payroll/DCS reports/2026/2026-11/2026-11-28 Wages Statement (28113).pdf');

    const second = await syncDcsReports(db, open(docs), store, { by: 'scheduled', max: 10, now: NOW });
    expect(second).toMatchObject({ found: 0, saved: 8, waiting: 0 });
    expect(files.size).toBe(18);
    expect((await listReports(db)).every(r => r.file_path)).toBe(true);
    expect(await loadSyncStatus(db)).toMatchObject({ by: 'scheduled', saved: 8, error: null });
  });

  it('after the first time, stops at the first page holding one it has seen', async () => {
    const old = Array.from({ length: 40 }, (_, i) => ({ id: String(9000 + i), arrived: '01-01-2026 09:00', title: `Old report ${i}` }));
    const { store } = fakeStore();
    await syncDcsReports(db, open(old), store, { by: 'x', max: 100, now: NOW });
    const portal = fakePortal([...month('28-11-2026', '08'), ...old]);
    const status = await syncDcsReports(db, () => signInToDcs('club@example.org', 'right', portal.fetcher), store, { by: 'x', now: NOW });
    expect(status.found).toBe(6);
    expect((await listReports(db)).filter(r => r.report_type !== 'Other').every(r => r.file_path)).toBe(true);   // the new ones first
    expect(portal.calls.filter(c => c.includes('/edocs/'))).toEqual([`GET /customer/edocs/${SESSION}/${CLIENT}`]);
  });

  it('finishes reading the whole list next time when the first time was cut short', async () => {
    const docs = Array.from({ length: 40 }, (_, i) => ({ id: String(5000 - i), arrived: '01-01-2026 09:00', title: `Report ${i}` }));
    const { store } = fakeStore();
    // Signed out after the sign-in and the first page
    const cut = await syncDcsReports(db, open(docs, { signOutAfter: 2 }), store, { by: 'x', max: 0, now: NOW });
    expect(cut.found).toBe(15);
    expect(cut.error).toContain('signed the CRM out');
    const next = await syncDcsReports(db, open(docs), store, { by: 'x', max: 0, now: NOW });
    expect(next).toMatchObject({ found: 25, error: null });
    expect(await listReports(db)).toHaveLength(40);
  });

  it('saves fewer when reading a long list, to stay inside the limit on outside requests', async () => {
    const docs = Array.from({ length: 242 }, (_, i) => ({ id: String(9000 - i), arrived: '01-01-2026 09:00', title: `Report ${i}` }));
    const { store } = fakeStore();
    const first = await syncDcsReports(db, open(docs), store, { by: 'x', now: NOW });
    expect(first).toMatchObject({ found: 242, saved: 11, waiting: 231 });    // 17 pages of the list: (46 - 6 - 17) / 2
    const next = await syncDcsReports(db, open(docs), store, { by: 'x', now: NOW });
    expect(next).toMatchObject({ found: 0, saved: 15, waiting: 216 });
  });

  it('keeps going when one report cannot be saved, and tries it again next time', async () => {
    const docs = month('28-11-2026', '08');
    const failing = fakeStore({ failOn: 'Pension' });
    const status = await syncDcsReports(db, open(docs), failing.store, { by: 'x', now: NOW });
    expect(status).toMatchObject({ found: 6, saved: 5, failed: 1, waiting: 1 });
    expect((await listReports(db)).find(r => r.report_type === 'Pension Report')!.error).toContain('no room');
    const again = await syncDcsReports(db, open(docs), fakeStore().store, { by: 'x', now: NOW });
    expect(again).toMatchObject({ saved: 1, waiting: 0 });
    expect((await listReports(db)).find(r => r.report_type === 'Pension Report')!.error).toBeNull();
  });

  it('records that it could not sign in, without losing what it has', async () => {
    const { store } = fakeStore();
    await syncDcsReports(db, open(month('28-11-2026', '08')), store, { by: 'x', now: NOW });
    const status = await syncDcsReports(db, open([], { password: 'changed' }), store, { by: 'x', now: NOW });
    expect(status.error).toContain('DCS did not accept the sign-in');
    expect(await listReports(db)).toHaveLength(6);
    expect((await loadSyncStatus(db))!.error).toContain('did not accept');
  });

  it('notices being signed out part way through', async () => {
    const { store } = fakeStore();
    const status = await syncDcsReports(db, open(month('28-11-2026', '08'), { signOutAfter: 2 }), store, { by: 'x', now: NOW });
    expect(status).toMatchObject({ found: 6, saved: 0, failed: 6 });
    expect((await listReports(db))[0].error).toMatch(/signed the CRM out|answered 302|redirect/);
  });

  it('checks the sign-in address', async () => {
    await expect(saveDcsEmail(db, 'nope')).rejects.toThrow('does not look right');
  });
});

expect(DCS_BASE).toBe('https://www.dcs-portal.co.uk');
