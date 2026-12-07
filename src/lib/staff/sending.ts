// Sending a month's wages information sheet to the payroll bureau, from the
// club address of the person who sends it.
//
// When a pay month is closed, the sheet (everyone's rate, hours and holiday
// pay for the period) is made into a PDF, saved in the Payroll folder of the
// club's SharePoint IT site, and emailed to the bureau's address, which is a
// setting on the Hours & payroll page (not in the code: the repository is
// public). Either can fail without undoing the close; the page then says what
// went wrong and offers to send again.
//
// In practice the same happens, marked as practice: the PDF goes to
// Payroll/Practice and the email's subject starts PRACTICE. The practice copy
// keeps its own address setting, so practice sheets never go to the bureau
// unless that address is set to it.
//
// The saved copy is read back through the CRM (Hours & payroll, Payroll group
// only), so nobody needs access to the SharePoint folder to open it.

import { PDFDocument, StandardFonts, rgb } from 'pdf-lib';
import { sendEmail } from '../email';
import { downloadFromSharePoint, uploadToSharePoint } from '../sharepoint-files';
import { StaffAdminError, hoursNumber, payMonth, payrollSheet, type Sheet } from './admin';
import { longDate, monthLabel } from './time';

export const PAYROLL_EMAIL_KEY = 'staff_payroll_email';
/** The sheet goes from the person who sends it (their club address), so the bureau's replies go to them; failing that, from the manager. */
export const PAYROLL_FROM = 'manager@alnmouthvillage.golf';
export const senderFor = (signedIn: string | null | undefined) =>
  /^[^\s@]+@alnmouthvillage\.golf$/i.test(signedIn || '') ? signedIn!.toLowerCase() : PAYROLL_FROM;

export async function loadPayrollEmail(db: any): Promise<string | null> {
  const row = await db.prepare(`SELECT value FROM app_settings WHERE key = ?`).bind(PAYROLL_EMAIL_KEY).first() as { value: string } | null;
  return row?.value || null;
}

export async function savePayrollEmail(db: any, value: unknown): Promise<void> {
  const email = String(value ?? '').trim().toLowerCase();
  if (email && !/^[^\s@,;]+@[^\s@,;]+\.[^\s@,;]+$/.test(email)) throw new StaffAdminError('That email address does not look right.');
  await db.prepare(`INSERT INTO app_settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`)
    .bind(PAYROLL_EMAIL_KEY, email).run();
}

// ---- The sheet as a PDF ----

/** Text the standard PDF font can print: accents kept where it has them, anything else as close as it gets. */
export function printable(text: string): string {
  const plain: Record<string, string> = { Ł: 'L', ł: 'l', Đ: 'D', đ: 'd', ı: 'i', Ħ: 'H', ħ: 'h' };
  return text.replace(/[‘’]/g, "'").replace(/[“”]/g, '"').replace(/[–—]/g, '-').replace(/[ŁłĐđıĦħ]/g, c => plain[c])
    .replace(/[^\x20-\x7e\xa0-\xff£]/g, c => c.normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^\x20-\x7e]/g, '?'));
}

const pounds = (pence: number) =>
  '£' + (pence / 100).toLocaleString('en-GB', pence % 100 ? { minimumFractionDigits: 2, maximumFractionDigits: 2 } : { maximumFractionDigits: 0 });

export const sheetFileName = (month: string, practice: boolean) => `Wages information ${monthLabel(month, 'long')}${practice ? ' (practice)' : ''}.pdf`;

/** The sheet laid out as the club has always sent it: name, pay per hour, hours worked, holiday pay. */
export async function sheetPdf(sheet: Sheet, practice: boolean): Promise<Uint8Array> {
  const pdf = await PDFDocument.create();
  const title = `Wages information for ${monthLabel(sheet.month!, 'long')}`;
  pdf.setTitle(printable(`Alnmouth Village Golf Club: ${title}`));
  const font = await pdf.embedFont(StandardFonts.Helvetica);
  const bold = await pdf.embedFont(StandardFonts.HelveticaBold);
  const SIZE = 11;
  const columns = { name: 50, rate: 330, hours: 420, holiday: 440 };   // rate and hours are right edges
  let page = pdf.addPage([595, 842]);
  let y = 790;
  const at = (text: string, x: number, options: { font?: typeof font; size?: number; red?: boolean } = {}) =>
    page.drawText(printable(text), { x, y, size: options.size ?? SIZE, font: options.font ?? font, color: options.red ? rgb(0.64, 0.15, 0.12) : rgb(0, 0, 0) });
  const right = (text: string, edge: number, f = font) => at(text, edge - f.widthOfTextAtSize(printable(text), SIZE), { font: f });
  const centre = (text: string, f = font, size = SIZE) => at(text, (595 - f.widthOfTextAtSize(printable(text), size)) / 2, { font: f, size });
  const head = () => {
    if (practice) { at('PRACTICE: MADE IN THE CRM PRACTICE. NOT REAL HOURS OR PAY.', 50, { font: bold, red: true }); y -= 24; }
    centre(`Alnmouth Village Golf Club      ${title}`, bold, 13); y -= 18;
    centre(`Hours worked from ${longDate(sheet.from)} to ${longDate(sheet.to)}`); y -= 30;
    right('Pay per hour', columns.rate, bold); right('Hours worked', columns.hours, bold); at('Holiday Pay', columns.holiday, { font: bold }); y -= 20;
  };
  head();

  let group = '';
  let salariedHead = false;
  for (const line of sheet.lines) {
    if (y < 60) { page = pdf.addPage([595, 842]); y = 790; head(); }
    const salaried = line.basis === 'salaried';
    const key = salaried ? 'salaried' : `${line.department}|${line.rate}`;
    if (group && key !== group) y -= 10;
    group = key;
    if (salaried && !salariedHead) { right('Per annum', columns.rate); y -= 16; salariedHead = true; }
    at(line.span ? `${line.name} (${line.span})` : line.name, columns.name, { font: bold });
    if (salaried) { right(pounds(Math.round((line.rate || 0) * 100)), columns.rate); right('Salary', columns.hours); }
    else { if (line.rate != null) right(line.rate.toFixed(2), columns.rate); right(hoursNumber(line.hours), columns.hours); }
    if (line.holidayPence) at(`Plus ${pounds(line.holidayPence)} of Holiday Pay`, columns.holiday);
    y -= 16;
  }
  return pdf.save();
}

// ---- Saving and emailing ----

export interface SheetSender {
  /** Save a file in the club's SharePoint; the path it was saved under. */
  upload(folder: string, name: string, bytes: Uint8Array): Promise<string>;
  /** Read a saved file back, so the CRM can show it without anyone needing SharePoint access. */
  download(path: string): Promise<Uint8Array | null>;
  email(message: { to: string; from?: string; subject: string; html: string; attachments: { name: string; contentType: string; contentBytes: string }[] }): Promise<{ success: boolean; error?: string }>;
}

export function liveSender(env: any): SheetSender {
  return {
    upload: (folder, name, bytes) => uploadToSharePoint(env, folder, name, bytes, 'application/pdf'),
    download: path => downloadFromSharePoint(env, path),
    email: message => sendEmail(message, env),
  };
}

export function base64(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(binary);
}

export interface SendStatus { sheet_file: string | null; emailed_to: string | null; emailed_at: string | null; send_error: string | null }

export async function sendStatus(db: any, month: string): Promise<SendStatus | null> {
  return await db.prepare(`SELECT sheet_file, emailed_to, emailed_at, send_error FROM staff_pay_periods WHERE pay_month = ?`).bind(month).first() as SendStatus | null;
}

export interface SendOutcome { file: string | null; emailedTo: string | null; errors: string[] }

const escapeHtml = (text: string) => text.replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]!));

/** Save a closed month's sheet in SharePoint and email it to the bureau. Can be run again; each run saves and sends afresh. */
export async function sendSheet(
  db: any, month: string, sender: SheetSender, options: { practice: boolean; by: string; now?: Date },
): Promise<SendOutcome> {
  const now = options.now ?? new Date();
  const pay = await payMonth(db, month);
  if (!pay.closed) throw new StaffAdminError('Close the month first: the sheet is sent once its hours are fixed.');
  const sheet = await payrollSheet(db, pay.from, pay.to, { withPay: true, month });
  const bytes = await sheetPdf(sheet, options.practice);
  const name = sheetFileName(month, options.practice);
  const long = monthLabel(month, 'long');
  const outcome: SendOutcome = { file: null, emailedTo: null, errors: [] };

  try {
    outcome.file = await sender.upload(options.practice ? 'Payroll/Practice' : `Payroll/Wages information/${month.slice(0, 4)}`, name, bytes);
  } catch (e: any) {
    outcome.errors.push(`It was not saved in SharePoint: ${String(e?.message || e).slice(0, 300)}`);
  }

  const to = await loadPayrollEmail(db);
  if (!to) outcome.errors.push('There is no address to email it to. Enter the payroll bureau\'s address on this page, then send it again.');
  else {
    const message = {
      to, from: senderFor(options.by),
      subject: `${options.practice ? 'PRACTICE: ' : ''}Alnmouth Village Golf Club: wages information for ${long}`,
      html: `<!DOCTYPE html><html lang="en"><head><meta charset="UTF-8"></head>
<body style="margin:0;padding:16px;font-family:Arial,Helvetica,sans-serif;font-size:15px;line-height:1.6;color:#222;">
${options.practice ? '<p style="color:#a3261e;font-weight:bold;">This is a practice run from the club\'s CRM. The hours and pay in it are not real. Please do not process it.</p>' : ''}
<p>Hello,</p>
<p>Attached is the wages information for ${escapeHtml(long)}: everyone's rate of pay, the hours they worked from ${escapeHtml(longDate(pay.from))} to ${escapeHtml(longDate(pay.to))}, and any holiday pay to add. ${sheet.lines.length} ${sheet.lines.length === 1 ? 'line' : 'lines'}, ${escapeHtml(hoursNumber(sheet.totalHours))} hours in all.</p>
<p>Please reply to this email with any questions.</p>
<p>Alnmouth Village Golf Club</p>
</body></html>`,
      attachments: [{ name, contentType: 'application/pdf', contentBytes: base64(bytes) }],
    };
    let sent = await sender.email(message);
    // Until the club's mail account is allowed to send as the manager, it goes from the usual club mailbox
    if (!sent.success && /SendAs|send as|ErrorSendAsDenied|\(403\)/i.test(sent.error || '')) {
      sent = await sender.email({ ...message, from: undefined });
      if (sent.success) outcome.errors.push(`It was emailed from the club's usual mailbox, not ${message.from}: the CRM's mail account is not yet allowed to send as ${message.from}. That is set in the Exchange admin centre (the mailbox's Send as delegation).`);
    }
    if (sent.success) outcome.emailedTo = to;
    else outcome.errors.push(`It was not emailed: ${String(sent.error || 'the email could not be sent').slice(0, 300)}`);
  }

  await db.batch([
    db.prepare(
      `UPDATE staff_pay_periods SET sheet_file = COALESCE(?, sheet_file), emailed_to = COALESCE(?, emailed_to),
         emailed_at = CASE WHEN ? IS NULL THEN emailed_at ELSE ? END, send_error = ? WHERE pay_month = ?`
    ).bind(outcome.file, outcome.emailedTo, outcome.emailedTo, now.toISOString(), outcome.errors.join(' ') || null, month),
    db.prepare(`INSERT INTO audit_log (user_email, action, entity_type, entity_id, details) VALUES (?, 'payroll_sheet_sent', 'staff_pay_period', ?, ?)`)
      .bind(options.by, pay.closed.id, JSON.stringify({ month, emailed_to: outcome.emailedTo, saved: !!outcome.file, errors: outcome.errors.length })),
  ]);
  return outcome;
}
