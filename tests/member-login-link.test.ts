import { describe, it, expect, beforeEach, vi } from 'vitest';
import Database from 'better-sqlite3';

const sent: { to: string; subject: string; html: string }[] = [];
let emailWorks = true;
vi.mock('../src/lib/email', () => ({
  sendEmail: vi.fn(async (message: any) => {
    if (!emailWorks) return { success: false, error: 'mail down' };
    sent.push(message);
    return { success: true };
  }),
}));

import {
  requestLoginLink,
  signInWithLoginLink,
  validateSession,
  safeNextPath,
  memberSessionCookieOptions,
} from '../src/lib/member-auth';
import { POST } from '../src/pages/api/member-auth';

function wrapDatabase(db: Database.Database) {
  const prep = (query: string) => {
    const stmt = db.prepare(query);
    let bound: unknown[] = [];
    const api = {
      bind(...values: unknown[]) { bound = values; return api; },
      first<T>() { return (stmt.get(...bound) as T) ?? null; },
      all<T>() { return { results: stmt.all(...bound) as T[] }; },
      run() { const r = stmt.run(...bound); return { meta: { changes: r.changes, last_row_id: Number(r.lastInsertRowid) } }; },
    };
    return api;
  };
  return { prepare: prep } as any;
}

let raw: Database.Database;
let db: any;
const BASE = 'https://www.alnmouthvillage.golf';

beforeEach(() => {
  sent.length = 0;
  emailWorks = true;
  raw = new Database(':memory:');
  // Same shape as migrations 011 (tokens, sessions) with the member columns sign-in uses
  raw.exec(`
    CREATE TABLE members (id INTEGER PRIMARY KEY AUTOINCREMENT, first_name TEXT, surname TEXT, email TEXT, password_hash TEXT, is_committee INTEGER DEFAULT 0, deleted_at TEXT);
    CREATE TABLE member_login_tokens (id INTEGER PRIMARY KEY AUTOINCREMENT, member_id INTEGER NOT NULL, token TEXT UNIQUE NOT NULL, expires_at TEXT NOT NULL, used INTEGER DEFAULT 0, created_at TEXT DEFAULT (datetime('now')));
    CREATE TABLE member_sessions (id INTEGER PRIMARY KEY AUTOINCREMENT, member_id INTEGER NOT NULL, session_token TEXT UNIQUE NOT NULL, expires_at TEXT NOT NULL, last_used TEXT, created_at TEXT DEFAULT (datetime('now')));
    INSERT INTO members (first_name, surname, email) VALUES ('Ann', 'Member', 'Ann.Member@Example.org ');
    INSERT INTO members (first_name, surname, email, deleted_at) VALUES ('Old', 'Member', 'old@example.org', '2025-01-01');
  `);
  db = wrapDatabase(raw);
});

const linkFrom = (html: string) => /href="([^"]+)"/.exec(html)![1];
const tokenFrom = (link: string) => /\/members\/verify\/signin\/([0-9a-f]{64})/.exec(link)![1];

describe('emailed sign-in link', () => {
  it('emails a link to a member, matching the address whatever its case or spacing', async () => {
    const result = await requestLoginLink('  ann.member@example.org', db, {}, BASE, '/members/documents/view/13');
    expect(result.success).toBe(true);
    expect(sent).toHaveLength(1);
    expect(sent[0].to).toBe('Ann.Member@Example.org');
    expect(sent[0].html).toContain('Hi Ann,');
    const link = linkFrom(sent[0].html);
    expect(link).toMatch(/^https:\/\/www\.alnmouthvillage\.golf\/members\/verify\/signin\/[0-9a-f]{64}\?next=%2Fmembers%2Fdocuments%2Fview%2F13$/);
  });

  it('leaves next off the link when there is nowhere particular to go, and drops unsafe values', async () => {
    await requestLoginLink('ann.member@example.org', db, {}, BASE, 'https://evil.example/');
    expect(linkFrom(sent[0].html)).toMatch(/\/members\/verify\/signin\/[0-9a-f]{64}$/);
    expect(safeNextPath('//evil')).toBe('/members');   // a browser would read this as another site
    expect(safeNextPath('/members/documents/view/13')).toBe('/members/documents/view/13');
    expect(safeNextPath('/members?x=1')).toBe('/members');
    expect(safeNextPath(undefined)).toBe('/members');
  });

  it('signs the member in from the link, and the link still works if opened twice', async () => {
    await requestLoginLink('ann.member@example.org', db, {}, BASE);
    const token = tokenFrom(linkFrom(sent[0].html));

    const first = await signInWithLoginLink(token, db);   // e.g. a mail scanner
    const second = await signInWithLoginLink(token, db);  // the member
    expect(first.success).toBe(true);
    expect(second.success).toBe(true);
    expect(second.sessionToken).not.toBe(first.sessionToken);

    const session = await validateSession(second.sessionToken!, db);
    expect(session.valid).toBe(true);
    expect(session.member?.firstName).toBe('Ann');
  });

  it('refuses an expired or unknown link', async () => {
    await requestLoginLink('ann.member@example.org', db, {}, BASE);
    const token = tokenFrom(linkFrom(sent[0].html));
    // 31 minutes later, still the same day: must be refused
    raw.prepare(`UPDATE member_login_tokens SET expires_at = ?`).run(new Date(Date.now() - 60_000).toISOString());
    expect((await signInWithLoginLink(token, db)).success).toBe(false);
    expect((await signInWithLoginLink('f'.repeat(64), db)).success).toBe(false);
  });

  it('tells a non-member, or a deleted member, that the address is not held', async () => {
    for (const email of ['nobody@example.org', 'old@example.org']) {
      const result = await requestLoginLink(email, db, {}, BASE);
      expect(result.success).toBe(false);
      expect(result.error).toContain('We do not hold that email address');
    }
    expect(sent).toHaveLength(0);
  });

  it('sends at most one email a minute', async () => {
    await requestLoginLink('ann.member@example.org', db, {}, BASE);
    const again = await requestLoginLink('ann.member@example.org', db, {}, BASE);
    expect(again.success).toBe(true);
    expect(sent).toHaveLength(1);
  });

  it('reports a failed send and lets the member try again straight away', async () => {
    emailWorks = false;
    const failed = await requestLoginLink('ann.member@example.org', db, {}, BASE);
    expect(failed.success).toBe(false);
    expect(failed.error).toContain('could not send');
    emailWorks = true;
    expect((await requestLoginLink('ann.member@example.org', db, {}, BASE)).success).toBe(true);
    expect(sent).toHaveLength(1);
  });

  it('uses a lax session cookie so links from email arrive signed in', () => {
    const options = memberSessionCookieOptions();
    expect(options.sameSite).toBe('lax');
    expect(options.httpOnly).toBe(true);
  });
});

describe('member-auth API', () => {
  function cookieJar(initial: Record<string, string> = {}) {
    const written: Record<string, { value: string; options: any }> = {};
    return {
      written,
      get: (name: string) => (initial[name] ? { value: initial[name] } : undefined),
      set: (name: string, value: string, options: any) => { written[name] = { value, options }; },
      delete: () => {},
    } as any;
  }
  const post = (body: unknown, cookies: any) =>
    POST({
      request: new Request(`${BASE}/api/member-auth`, { method: 'POST', body: JSON.stringify(body) }),
      locals: { runtime: { env: { DB: db } } },
      cookies,
    } as any) as Promise<Response>;

  it('request-link sends the email and builds the link on the site the member is using', async () => {
    const res = await post({ action: 'request-link', email: 'ann.member@example.org', next: '/members/documents/minutes' }, cookieJar());
    expect(res.status).toBe(200);
    expect((await res.json()).success).toBe(true);
    expect(linkFrom(sent[0].html)).toContain(`${BASE}/members/verify/signin/`);
    expect(linkFrom(sent[0].html)).toContain('?next=%2Fmembers%2Fdocuments%2Fminutes');
  });

  it('request-link explains when the address is not a member\'s', async () => {
    const res = await post({ action: 'request-link', email: 'nobody@example.org' }, cookieJar());
    expect(res.status).toBe(400);
    expect((await res.json()).error).toContain('We do not hold that email address');
  });

  it('session reports a signed-in member and re-issues the cookie as lax', async () => {
    await requestLoginLink('ann.member@example.org', db, {}, BASE);
    const { sessionToken } = await signInWithLoginLink(tokenFrom(linkFrom(sent[0].html)), db);
    const jar = cookieJar({ avgc_member_session: sessionToken! });
    const res = await post({ action: 'session' }, jar);
    expect((await res.json()).signedIn).toBe(true);
    expect(jar.written.avgc_member_session.value).toBe(sessionToken);
    expect(jar.written.avgc_member_session.options.sameSite).toBe('lax');
  });

  it('session reports signed out without a valid cookie', async () => {
    expect((await (await post({ action: 'session' }, cookieJar())).json()).signedIn).toBe(false);
    const jar = cookieJar({ avgc_member_session: 'not-a-session' });
    expect((await (await post({ action: 'session' }, jar)).json()).signedIn).toBe(false);
    expect(jar.written.avgc_member_session).toBeUndefined();
  });
});
