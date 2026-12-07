// Sending a closed month's wages information sheet: saved in SharePoint and
// emailed from the person who sends it. SharePoint and email are stand-ins here.
import { describe, it, expect, beforeEach } from 'vitest';
import { getDocumentProxy } from 'unpdf';
import { fakeD1 } from './helpers/fake-d1';
import { staffDatabase } from './helpers/staff-db';
import { addClocking, closePeriod, saveHolidayPay, saveStaff, setRate } from '../src/lib/staff/admin';
import { loadPayrollEmail, printable, savePayrollEmail, sendSheet, sendStatus, senderFor, sheetPdf, type SheetSender } from '../src/lib/staff/sending';
import { payrollSheet } from '../src/lib/staff/admin';

const BY = 'treasurer@alnmouthvillage.golf';
const NOW = new Date('2026-12-07T10:00:00Z');
let db: any;

function stubSender(options: { uploadFails?: boolean; sendAsDenied?: boolean; emailFails?: boolean } = {}) {
  const state = {
    files: new Map<string, Uint8Array>(),
    emails: [] as any[],
    sender: null as unknown as SheetSender,
  };
  state.sender = {
    async upload(folder, name, bytes) {
      if (options.uploadFails) throw new Error('Saving failed (403): no access');
      state.files.set(`${folder}/${name}`, bytes);
      return `${folder}/${name}`;
    },
    async download(path) { return state.files.get(path) ?? null; },
    async email(message) {
      if (options.emailFails) return { success: false, error: 'SendMail failed (500): server error' };
      if (options.sendAsDenied && message.from) return { success: false, error: 'SendMail failed (403): ErrorSendAsDenied' };
      state.emails.push(message);
      return { success: true };
    },
  };
  return state;
}

async function closedNovember() {
  const holly = await saveStaff(db, { first_name: 'Holly', surname: 'Baker', department: 'Bar' });
  await setRate(db, holly, { effective_from: '2026-01-01', pay_basis: 'hourly', hourly_rate: '12.50' }, BY);
  await addClocking(db, { staffId: holly, date: '2026-11-03', in: '10:00', out: '16:00' }, BY);
  await saveHolidayPay(db, '2026-11', [{ staffId: holly, amount: '40' }], BY);
  await closePeriod(db, '2026-11', '2026-10-19', '2026-11-22', BY, NOW);
}

async function pdfText(bytes: Uint8Array) {
  const pdf = await getDocumentProxy(bytes);
  const content = await (await pdf.getPage(1)).getTextContent();
  return (content.items as any[]).map(item => item.str).join(' ');
}

beforeEach(async () => {
  db = fakeD1(staffDatabase());
  await savePayrollEmail(db, 'Payroll@Example.org');
});

describe('the address and the sender', () => {
  it('keeps the bureau\'s address as a setting and checks it', async () => {
    expect(await loadPayrollEmail(db)).toBe('payroll@example.org');
    await expect(savePayrollEmail(db, 'not an address')).rejects.toThrow('does not look right');
  });

  it('sends from the signed-in person\'s club address, or the manager\'s', () => {
    expect(senderFor('Treasurer@AlnmouthVillage.golf')).toBe('treasurer@alnmouthvillage.golf');
    expect(senderFor('someone@gmail.com')).toBe('manager@alnmouthvillage.golf');
    expect(senderFor(null)).toBe('manager@alnmouthvillage.golf');
  });
});

describe('the sheet as a PDF', () => {
  it('lays out the rate, hours and holiday pay', async () => {
    await closedNovember();
    const sheet = await payrollSheet(db, '2026-10-19', '2026-11-22', { withPay: true, month: '2026-11' });
    const text = await pdfText(await sheetPdf(sheet, false));
    for (const piece of ['Wages information for November 2026', 'Holly Baker', '12.50', '6', 'Plus £40 of Holiday Pay']) expect(text).toContain(piece);
    expect(text).not.toContain('PRACTICE');
    expect(await pdfText(await sheetPdf(sheet, true))).toContain('PRACTICE');
  });

  it('prints names the standard font has no letters for', () => {
    expect(printable('Zoë Łukasz “Bob” – O’Neil £5')).toBe('Zoë Lukasz "Bob" - O\'Neil £5');
  });
});

describe('sending', () => {
  it('only sends a month that has been closed', async () => {
    await expect(sendSheet(db, '2026-11', stubSender().sender, { practice: false, by: BY })).rejects.toThrow('Close the month first');
  });

  it('saves the sheet in SharePoint and emails it with the PDF attached, from the sender', async () => {
    await closedNovember();
    const stub = stubSender();
    const outcome = await sendSheet(db, '2026-11', stub.sender, { practice: false, by: BY, now: NOW });
    expect(outcome).toEqual({ file: 'Payroll/Wages information/2026/Wages information November 2026.pdf', emailedTo: 'payroll@example.org', errors: [] });
    const [email] = stub.emails;
    expect(email).toMatchObject({ to: 'payroll@example.org', from: BY, subject: 'Alnmouth Village Golf Club: wages information for November 2026' });
    expect(email.attachments[0]).toMatchObject({ name: 'Wages information November 2026.pdf', contentType: 'application/pdf' });
    expect(atob(email.attachments[0].contentBytes).startsWith('%PDF-')).toBe(true);
    expect(email.html).toContain('Monday 19 October 2026');
    expect(await sendStatus(db, '2026-11')).toEqual({
      sheet_file: outcome.file, emailed_to: 'payroll@example.org', emailed_at: NOW.toISOString(), send_error: null,
    });
  });

  it('marks practice, and keeps practice sheets in their own folder', async () => {
    await closedNovember();
    const stub = stubSender();
    const outcome = await sendSheet(db, '2026-11', stub.sender, { practice: true, by: BY, now: NOW });
    expect(outcome.file).toBe('Payroll/Practice/Wages information November 2026 (practice).pdf');
    expect(stub.emails[0].subject).toBe('PRACTICE: Alnmouth Village Golf Club: wages information for November 2026');
    expect(stub.emails[0].html).toContain('Please do not process it');
  });

  it('falls back to the club\'s usual mailbox when it may not send as the person, and says so', async () => {
    await closedNovember();
    const stub = stubSender({ sendAsDenied: true });
    const outcome = await sendSheet(db, '2026-11', stub.sender, { practice: false, by: BY, now: NOW });
    expect(outcome.emailedTo).toBe('payroll@example.org');
    expect(stub.emails[0].from).toBeUndefined();
    expect(outcome.errors[0]).toContain('not yet allowed to send as treasurer@alnmouthvillage.golf');
  });

  it('records what went wrong, keeps the month closed, and sends again', async () => {
    await closedNovember();
    const failing = await sendSheet(db, '2026-11', stubSender({ uploadFails: true, emailFails: true }).sender, { practice: false, by: BY, now: NOW });
    expect(failing.file).toBeNull();
    expect(failing.emailedTo).toBeNull();
    const status = await sendStatus(db, '2026-11');
    expect(status!.send_error).toContain('not saved in SharePoint');
    expect(status!.send_error).toContain('not emailed');

    const again = await sendSheet(db, '2026-11', stubSender().sender, { practice: false, by: BY, now: NOW });
    expect(again.errors).toEqual([]);
    expect((await sendStatus(db, '2026-11'))!.send_error).toBeNull();
  });

  it('says when there is no address to send to', async () => {
    await closedNovember();
    await savePayrollEmail(db, '');
    const stub = stubSender();
    const outcome = await sendSheet(db, '2026-11', stub.sender, { practice: false, by: BY, now: NOW });
    expect(stub.emails).toEqual([]);
    expect(outcome.file).not.toBeNull();
    expect(outcome.errors[0]).toContain('no address to email it to');
  });
});
