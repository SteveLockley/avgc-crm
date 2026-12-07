// The payroll bureau's reports, fetched from its customer portal.
//
// DCS posts six reports each pay month (wages statement, payslips, payment
// listing, holiday, pension, payroll reconciliation) and a monthly PAYE & NI
// summary on its portal. Once a day (cron/dcs-reports) and whenever someone
// presses "Check DCS now", the CRM signs in as the club, reads the list of
// documents, records any it has not seen in dcs_reports, and saves each one in
// the SharePoint IT site under Payroll/DCS reports/<year>/<month>/. Staff > DCS
// reports lists them and opens them through the CRM, Payroll group only.
//
// The portal is a plain web site, not an API: sign in with a form, then the
// session lives in the page addresses (/customer/edocs/<session>/<client>).
// Nothing about the club's portal account is in this code (the repository is
// public): the sign-in address is an app setting and the password is the Pages
// secret DCS_PORTAL_PASSWORD. The links are read from the pages each time.

import { sharePointDrive } from '../sharepoint-files';
import { StaffAdminError } from './admin';

export const DCS_BASE = 'https://www.dcs-portal.co.uk';
export const DCS_EMAIL_KEY = 'dcs_portal_email';
export const DCS_STATUS_KEY = 'dcs_reports_last';
const DCS_LISTED_ALL_KEY = 'dcs_reports_listed_all';
export const DCS_FOLDER = 'Payroll/DCS reports';
/**
 * Files saved per run. A run may make about 50 requests outside the CRM (the
 * Pages limit): signing in and out of DCS takes 4, Microsoft 2, each page of
 * the list 1, and each file 2 (download and upload). A first run, reading the
 * whole list, saves fewer; the rest wait for the next run.
 */
export const DCS_PER_RUN = 15;
const REQUEST_BUDGET = 46;

// ---- Reading the portal's pages ----

export interface DcsListed { attachId: string; arrivedAt: string; title: string; href: string }

const text = (html: string) => html.replace(/<[^>]+>/g, ' ')
  .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#0?39;/g, "'").replace(/&nbsp;/g, ' ')
  .replace(/\s+/g, ' ').trim();

export const isSignInPage = (html: string) => /name="pword"/.test(html);

/** The documents on one page of the portal's list, and how many there are in all. */
export function parseDocumentsPage(html: string): { docs: DcsListed[]; total: number } {
  const docs: DcsListed[] = [];
  for (const row of html.match(/<tr onmouseover[\s\S]*?<\/tr>/gi) || []) {
    const cells = [...row.matchAll(/<td[^>]*>([\s\S]*?)<\/td>/gi)].map(match => match[1]);
    const link = /href="([^"]*view_oedoc_attachment[^"]*attachid=(\d+)[^"]*)"/i.exec(row);
    const date = /(\d{2})-(\d{2})-(\d{4})\s+(\d{2}:\d{2})/.exec(text(cells[1] || ''));
    if (!link || !date || cells.length < 3) continue;
    docs.push({ attachId: link[2], arrivedAt: `${date[3]}-${date[2]}-${date[1]} ${date[4]}`, title: text(cells[2]), href: link[1].replace(/&amp;/g, '&') });
  }
  const total = Number(/of\s+(\d+)\s+results/i.exec(html)?.[1] ?? docs.length);
  return { docs, total };
}

export interface DescribedReport { type: string; payDate: string | null; taxPeriod: number | null; revision: number | null; payMonth: string }

const KNOWN_TYPES = ['Wages Statement', 'Payslips Report', 'Payment Listing', 'Holiday Report', 'Pension Report', 'Payroll Reconciliation',
  'Payroll Analysis', 'Payroll Statement', 'Summary Payroll Statement', 'Benefits & Pension Report', 'Arrestments Report', 'P11D', 'P45', 'P60'];
/** The tax month (1 = April) a calendar month starts. */
const taxPeriodOf = (month: number) => ((month + 8) % 12) + 1;

/** What a document is, from the title the portal gives it. */
export function describeReport(title: string, arrivedAt: string): DescribedReport {
  // "<company>, Wages Statement, 28-11-2026 (Period - 08 )", or reissued: "(Period - 02 Revision - 1)"
  const pay = /,\s*([^,]+?)\s*(?:\([^)]*\))?\s*,\s*(\d{2})-(\d{2})-(\d{4})\s*\(\s*Period\s*-\s*(\d+)(?:\s*Revision\s*-\s*(\d+))?\s*\)/i.exec(title);
  if (pay) {
    const payDate = `${pay[4]}-${pay[3]}-${pay[2]}`;
    return { type: pay[1].trim(), payDate, taxPeriod: Number(pay[5]), revision: pay[6] ? Number(pay[6]) : null, payMonth: payDate.slice(0, 7) };
  }
  // "Monthly PAYE & N.I. Summary - <company> - 06/11/2026 to 05/12/2026"
  const summary = /PAYE\s*&\s*N\.?\s*I\.?\s*Summary[\s\S]*?(\d{2})\/(\d{2})\/(\d{4})\s*to\s*\d{2}\/\d{2}\/\d{4}/i.exec(title);
  if (summary) return { type: 'PAYE & NI Summary', payDate: null, taxPeriod: taxPeriodOf(Number(summary[2])), revision: null, payMonth: `${summary[3]}-${summary[2]}` };
  // The bureau's note of what to pay HMRC, titled "P A Y E and N I Payments"
  const squeezed = title.replace(/\s+/g, '').toLowerCase();
  const known = squeezed.includes('payeandnipayments') ? 'PAYE & NI Payments' : KNOWN_TYPES.find(type => squeezed.includes(type.replace(/\s+/g, '').toLowerCase()));
  return { type: known ?? 'Other', payDate: null, taxPeriod: null, revision: null, payMonth: arrivedAt.slice(0, 7) };
}

/** The title without the company's name, which every report repeats. */
export const shortTitle = (title: string) =>
  title.replace(/^[^,]*\b(?:LTD|LIMITED)\s*,\s*/i, '').replace(/\s*-\s*[^-]*\b(?:LTD|LIMITED)\s*-\s*/i, ' - ').replace(/\s+/g, ' ').trim();

/** The name it is saved under: sorts by date in the folder, and the portal's number keeps two alike apart. */
export function reportFileName(report: { attach_id: string; report_type: string; pay_date: string | null; pay_month: string | null; revision: number | null; arrived_at: string; title: string }, extension = 'pdf') {
  const when = report.pay_date ?? (report.report_type === 'PAYE & NI Summary' ? report.pay_month : report.arrived_at.slice(0, 10));
  const what = ['Other', 'P45', 'P60'].includes(report.report_type) ? shortTitle(report.title).slice(0, 80) : report.report_type;
  return `${when} ${what}${report.revision ? ` revision ${report.revision}` : ''} (${report.attach_id}).${extension}`;
}

// ---- Signing in ----

export interface DcsPortal {
  /** One page of the document list, starting at the `start`th document (newest first). */
  page(start: number): Promise<{ docs: DcsListed[]; total: number }>;
  download(attachId: string): Promise<{ bytes: Uint8Array; contentType: string; fileName: string | null }>;
  close(): Promise<void>;
}

type Fetch = (input: string, init?: RequestInit) => Promise<Response>;

export async function signInToDcs(email: string, password: string, fetcher: Fetch = fetch): Promise<DcsPortal> {
  const cookies = new Map<string, string>();
  const UA = 'Mozilla/5.0 (compatible; AlnmouthVillageGolfClub-CRM)';
  async function go(path: string, init: RequestInit = {}, hops = 0): Promise<{ url: string; html: string; response: Response }> {
    const url = new URL(path, `${DCS_BASE}/customer/`).toString();
    const response = await fetcher(url, {
      ...init, redirect: 'manual',
      headers: { 'User-Agent': UA, Cookie: [...cookies].map(([k, v]) => `${k}=${v}`).join('; '), ...(init.headers as Record<string, string> || {}) },
    });
    for (const line of (response.headers as any).getSetCookie?.() ?? []) {
      const [pair] = String(line).split(';');
      const at = pair.indexOf('=');
      if (at > 0) cookies.set(pair.slice(0, at).trim(), pair.slice(at + 1));
    }
    const location = response.headers.get('location');
    if (location && response.status >= 300 && response.status < 400) {
      if (hops > 6) throw new Error('The DCS portal kept redirecting');
      return go(new URL(location, url).toString(), {}, hops + 1);
    }
    return { url, html: '', response };
  }
  const page = async (path: string, init: RequestInit = {}) => {
    const result = await go(path, init);
    if (!result.response.ok) throw new Error(`The DCS portal answered ${result.response.status}`);
    return { url: result.url, html: await result.response.text() };
  };

  const start = await page('/customer/');
  const action = /id="pageForm"[^>]*action="([^"]+)"/i.exec(start.html)?.[1];
  if (!action) throw new Error('The DCS sign-in page has changed: its form was not found');
  const hidden = Object.fromEntries([...start.html.matchAll(/<input[^>]*type="hidden"[^>]*>/gi)]
    .map(match => [/name="([^"]+)"/.exec(match[0])?.[1], /value="([^"]*)"/.exec(match[0])?.[1] ?? ''] as const)
    .filter(([name]) => name && name !== 'password' && name !== 'formAction'));
  const home = await page(action.replace(/&amp;/g, '&'), {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Referer: `${DCS_BASE}/customer/` },
    body: new URLSearchParams({ ...hidden, formAction: 'login', useremail: email, pword: password, password }).toString(),
  });
  if (isSignInPage(home.html)) {
    const said = text(/<span class="errorsig">([\s\S]*?)<\/span>/i.exec(home.html)?.[1] || '');
    throw new StaffAdminError(`DCS did not accept the sign-in${said ? ` ("${said}")` : ''}. Check the address on this page and the password kept on the server.`);
  }
  const list = /href="(\/customer\/edocs\/([^/"]+)\/([^/"?]+))"/i.exec(home.html);
  const logoff = /href="(\/customer\/logoff\/[^"]+)"/i.exec(home.html)?.[1];
  if (!list) throw new Error('Signed in to DCS, but the documents page was not found');
  const [, listPath, session, client] = list;
  let attachmentPath: string | null = null;   // the address a View link uses, without its number

  return {
    async page(from) {
      const path = from ? `${listPath}?menu=PORTAL&submenu=CUSTOMER&edocs=YES&sessionGUID=${session}&clientguid=${client}&start=${from}` : listPath;
      const { html } = await page(path);
      if (isSignInPage(html)) throw new Error('DCS signed the CRM out part way through');
      const result = parseDocumentsPage(html);
      attachmentPath ??= result.docs[0]?.href.replace(/attachid=\d+.*$/, 'attachid=') ?? null;
      return result;
    },
    async download(attachId) {
      if (!attachmentPath) await this.page(0);
      if (!attachmentPath) throw new Error('There are no documents on the DCS portal to download');
      const { response } = await go(attachmentPath + encodeURIComponent(attachId));
      if (!response.ok) throw new Error(`DCS answered ${response.status} for that document`);
      const contentType = (response.headers.get('content-type') || '').split(';')[0].trim();
      const bytes = new Uint8Array(await response.arrayBuffer());
      if (contentType.includes('html') && isSignInPage(new TextDecoder().decode(bytes.slice(0, 20000)))) throw new Error('DCS signed the CRM out part way through');
      const fileName = /filename="?([^";]+)"?/i.exec(response.headers.get('content-disposition') || '')?.[1] ?? null;
      return { bytes, contentType, fileName };
    },
    async close() {
      if (logoff) await go(logoff).then(r => r.response.body?.cancel()).catch(() => {});
    },
  };
}

// ---- Recording and saving ----

export interface ReportStore {
  save(folder: string, name: string, bytes: Uint8Array, contentType: string): Promise<string>;
  read(path: string): Promise<Uint8Array | null>;
}

/** The SharePoint IT site, where the reports are kept. */
export function clubReportStore(env: any): ReportStore {
  const drive = sharePointDrive(env);
  return { save: (folder, name, bytes, type) => drive.upload(folder, name, bytes, type), read: path => drive.download(path) };
}

export interface DcsReport {
  attach_id: string; arrived_at: string; title: string; report_type: string; pay_date: string | null; tax_period: number | null; revision: number | null;
  pay_month: string | null; file_path: string | null; size: number | null; found_at: string; saved_at: string | null; error: string | null;
}

export interface SyncStatus { at: string; by: string; found: number; saved: number; failed: number; waiting: number; error: string | null }

export async function loadDcsEmail(db: any): Promise<string | null> {
  const row = await db.prepare(`SELECT value FROM app_settings WHERE key = ?`).bind(DCS_EMAIL_KEY).first() as { value: string } | null;
  return row?.value || null;
}

export async function saveDcsEmail(db: any, value: unknown): Promise<void> {
  const email = String(value ?? '').trim().toLowerCase();
  if (!/^[^\s@,;]+@[^\s@,;]+\.[^\s@,;]+$/.test(email)) throw new StaffAdminError('That email address does not look right.');
  await db.prepare(`INSERT INTO app_settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`).bind(DCS_EMAIL_KEY, email).run();
}

export async function loadSyncStatus(db: any): Promise<SyncStatus | null> {
  const row = await db.prepare(`SELECT value FROM app_settings WHERE key = ?`).bind(DCS_STATUS_KEY).first() as { value: string } | null;
  try { return row?.value ? JSON.parse(row.value) : null; } catch { return null; }
}

export async function listReports(db: any): Promise<DcsReport[]> {
  return ((await db.prepare(`SELECT * FROM dcs_reports ORDER BY arrived_at DESC, attach_id DESC`).all()).results || []) as DcsReport[];
}

export async function getReport(db: any, attachId: string): Promise<DcsReport | null> {
  return await db.prepare(`SELECT * FROM dcs_reports WHERE attach_id = ?`).bind(attachId).first() as DcsReport | null;
}

const extensionFor = (contentType: string, fileName: string | null) =>
  /pdf/i.test(contentType) ? 'pdf' : (/\.([a-z0-9]{2,5})$/i.exec(fileName || '')?.[1]?.toLowerCase() ?? 'pdf');

/**
 * Sign in, record any documents not seen before, and save up to `max` of those
 * not yet saved, newest first. The first run reads the whole list; after that
 * it stops at the first page with one it has seen. Safe to run at any time.
 */
export async function syncDcsReports(
  db: any, open: () => Promise<DcsPortal>, store: ReportStore, options: { by: string; max?: number; now?: Date },
): Promise<SyncStatus> {
  const now = options.now ?? new Date();
  const status: SyncStatus = { at: now.toISOString(), by: options.by, found: 0, saved: 0, failed: 0, waiting: 0, error: null };
  let portal: DcsPortal | null = null;
  try {
    portal = await open();
    const known = new Set((((await db.prepare(`SELECT attach_id FROM dcs_reports`).all()).results || []) as { attach_id: string }[]).map(row => row.attach_id));
    // Until the whole list has been read once, read it all (a first run cut short is finished next time)
    const firstRun = !(await db.prepare(`SELECT value FROM app_settings WHERE key = ?`).bind(DCS_LISTED_ALL_KEY).first());
    let readToEnd = false;
    let pagesRead = 0;
    for (let start = 0; pagesRead < 60;) {
      const { docs, total } = await portal.page(start);
      pagesRead++;
      const fresh = docs.filter(doc => !known.has(doc.attachId));
      if (fresh.length) {
        await db.batch(fresh.map(doc => {
          const about = describeReport(doc.title, doc.arrivedAt);
          known.add(doc.attachId);
          return db.prepare(
            `INSERT OR IGNORE INTO dcs_reports (attach_id, arrived_at, title, report_type, pay_date, tax_period, revision, pay_month, found_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
          ).bind(doc.attachId, doc.arrivedAt, doc.title, about.type, about.payDate, about.taxPeriod, about.revision, about.payMonth, now.toISOString());
        }));
        status.found += fresh.length;
      }
      start += docs.length;
      // Newest first, so once a page holds one already seen, the rest have been seen too
      if (!docs.length || start >= total) { readToEnd = true; break; }
      if (!firstRun && fresh.length < docs.length) break;
    }
    if (firstRun && readToEnd) {
      await db.prepare(`INSERT INTO app_settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`).bind(DCS_LISTED_ALL_KEY, now.toISOString()).run();
    }

    const room = Math.max(0, Math.floor((REQUEST_BUDGET - 6 - pagesRead) / 2));
    const waiting = ((await db.prepare(`SELECT * FROM dcs_reports WHERE file_path IS NULL ORDER BY arrived_at DESC, attach_id DESC LIMIT ?`)
      .bind(Math.min(options.max ?? DCS_PER_RUN, room)).all()).results || []) as DcsReport[];
    for (const report of waiting) {
      try {
        const file = await portal.download(report.attach_id);
        if (!file.bytes.length) throw new Error('DCS sent an empty file');
        const month = report.pay_month ?? report.arrived_at.slice(0, 7);
        const path = await store.save(`${DCS_FOLDER}/${month.slice(0, 4)}/${month}`, reportFileName(report, extensionFor(file.contentType, file.fileName)), file.bytes, file.contentType || 'application/pdf');
        await db.prepare(`UPDATE dcs_reports SET file_path = ?, size = ?, saved_at = ?, error = NULL WHERE attach_id = ?`)
          .bind(path, file.bytes.length, now.toISOString(), report.attach_id).run();
        status.saved++;
      } catch (e: any) {
        await db.prepare(`UPDATE dcs_reports SET error = ? WHERE attach_id = ?`).bind(String(e?.message || e).slice(0, 300), report.attach_id).run();
        status.failed++;
      }
    }
  } catch (e: any) {
    status.error = String(e?.message || e).slice(0, 400);
  } finally {
    await portal?.close().catch(() => {});
  }
  status.waiting = ((await db.prepare(`SELECT COUNT(*) AS n FROM dcs_reports WHERE file_path IS NULL`).first()) as { n: number }).n;
  await db.batch([
    db.prepare(`INSERT INTO app_settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`).bind(DCS_STATUS_KEY, JSON.stringify(status)),
    db.prepare(`INSERT INTO audit_log (user_email, action, entity_type, details) VALUES (?, 'dcs_reports_checked', 'dcs_reports', ?)`).bind(options.by, JSON.stringify(status)),
  ]);
  return status;
}

/** Sign in with the club's account: the address from the settings, the password from the server's secrets. */
export async function openClubPortal(db: any, env: any): Promise<DcsPortal> {
  const email = await loadDcsEmail(db);
  if (!email) throw new StaffAdminError('Enter the address the club signs in to DCS with on the DCS reports page.');
  if (!env?.DCS_PORTAL_PASSWORD) throw new StaffAdminError('The DCS password is not on the server yet (Pages secret DCS_PORTAL_PASSWORD).');
  return signInToDcs(email, env.DCS_PORTAL_PASSWORD);
}
