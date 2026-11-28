import { describe, it, expect, beforeAll, vi } from 'vitest';
import { experimental_AstroContainer as AstroContainer } from 'astro/container';
import Database from 'better-sqlite3';

vi.mock('../../src/lib/email', () => ({ sendEmail: vi.fn(async () => ({ success: true })) }));

import SignIn from '../../src/pages/members/verify/signin/[token].astro';

function wrapDatabase(db: Database.Database) {
  const prep = (query: string) => {
    const stmt = db.prepare(query);
    let bound: unknown[] = [];
    const api = {
      bind(...values: unknown[]) { bound = values; return api; },
      first<T>() { return (stmt.get(...bound) as T) ?? null; },
      all<T>() { return { results: stmt.all(...bound) as T[] }; },
      run() { const r = stmt.run(...bound); return { meta: { changes: r.changes } }; },
    };
    return api;
  };
  return { prepare: prep } as any;
}

let raw: Database.Database;
let db: any;
beforeAll(() => {
  raw = new Database(':memory:');
  raw.exec(`
    CREATE TABLE members (id INTEGER PRIMARY KEY AUTOINCREMENT, first_name TEXT, surname TEXT, email TEXT, deleted_at TEXT);
    CREATE TABLE member_login_tokens (id INTEGER PRIMARY KEY AUTOINCREMENT, member_id INTEGER NOT NULL, token TEXT UNIQUE NOT NULL, expires_at TEXT NOT NULL, used INTEGER DEFAULT 0, created_at TEXT DEFAULT (datetime('now')));
    CREATE TABLE member_sessions (id INTEGER PRIMARY KEY AUTOINCREMENT, member_id INTEGER NOT NULL, session_token TEXT UNIQUE NOT NULL, expires_at TEXT NOT NULL, last_used TEXT, created_at TEXT DEFAULT (datetime('now')));
    INSERT INTO members (first_name, surname, email) VALUES ('Ann', 'Member', 'ann@example.org');
  `);
  raw.prepare(`INSERT INTO member_login_tokens (member_id, token, expires_at) VALUES (1, 'goodtoken', ?)`).run(new Date(Date.now() + 600_000).toISOString());
  raw.prepare(`INSERT INTO member_login_tokens (member_id, token, expires_at) VALUES (1, 'oldtoken', ?)`).run(new Date(Date.now() - 600_000).toISOString());
  db = wrapDatabase(raw);
});

async function respond(Component: any, path: string, params: Record<string, string> = {}) {
  const container = await AstroContainer.create();
  return container.renderToResponse(Component, {
    request: new Request(`http://localhost${path}`),
    params,
    locals: { runtime: { env: { DB: db } } },
  });
}

// Pages that render the public layout are checked on the preview instead: the
// layout needs Astro.site, which the test container does not provide.
describe('emailed sign-in link landing page', () => {
  it('signs in from a good link and goes on to the page asked for', async () => {
    const res = await respond(SignIn, '/members/verify/signin/goodtoken?next=/members/documents/view/13', { token: 'goodtoken' });
    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toBe('/members/documents/view/13');
    // The container does not surface Set-Cookie; the cookie options are covered in member-login-link.test.ts
    expect(raw.prepare('SELECT COUNT(*) AS n FROM member_sessions').get()).toEqual({ n: 1 });
  });

  it('does not sign in from an expired link', async () => {
    const before = raw.prepare('SELECT COUNT(*) AS n FROM member_sessions').get();
    await respond(SignIn, '/members/verify/signin/oldtoken', { token: 'oldtoken' }).catch(() => null);
    expect(raw.prepare('SELECT COUNT(*) AS n FROM member_sessions').get()).toEqual(before);
  });

  it('goes to the Members home when the link names nowhere, or somewhere unsafe', async () => {
    const res = await respond(SignIn, '/members/verify/signin/goodtoken?next=//evil', { token: 'goodtoken' });
    expect(res.headers.get('location')).toBe('/members');
  });
});
