import { describe, it, expect, beforeAll } from 'vitest';
import { experimental_AstroContainer as AstroContainer } from 'astro/container';
import Database from 'better-sqlite3';
import * as fs from 'fs';
import * as path from 'path';
import Page from '../../src/pages/admin/content/documents.astro';

function wrapDatabase(db: Database.Database) {
  const prep = (query: string) => {
    const stmt = db.prepare(query);
    let bound: unknown[] = [];
    const api = {
      bind(...values: unknown[]) { bound = values; return api; },
      first<T>() { return (stmt.get(...bound) as T) ?? null; },
      all<T>() { return { results: stmt.all(...bound) as T[], success: true, meta: { changes: 0 } }; },
      run() { const r = stmt.run(...bound); return { results: [], success: true, meta: { changes: r.changes, last_row_id: Number(r.lastInsertRowid) } }; },
    };
    return api;
  };
  return { prepare: prep };
}

let raw: Database.Database;
let db: any;
beforeAll(() => {
  raw = new Database(':memory:');
  for (const f of ['001_initial', '017_member_documents', '025_sent_emails']) {
    raw.exec(fs.readFileSync(path.join(__dirname, '..', '..', 'migrations', `${f}.sql`), 'utf8'));
  }
  db = wrapDatabase(raw);
});

const OFFER = 'Email members about these minutes?';

function request(query: string, form?: Record<string, string>) {
  const url = `http://localhost/admin/content/documents${query}`;
  if (!form) return new Request(url);
  return new Request(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(form).toString(),
  });
}

async function respond(req: Request) {
  const container = await AstroContainer.create();
  return container.renderToResponse(Page, {
    request: req,
    locals: { runtime: { env: { DB: db } }, user: { email: 'admin@alnmouthvillage.golf', name: 'T', role: 'admin' } },
  });
}

async function create(form: Record<string, string>) {
  const res = await respond(request('?action=new', { _action: 'create', ...form }));
  expect(res.status).toBe(302);
  const location = res.headers.get('location') || '';
  expect(location).toMatch(/^\/admin\/content\/documents\?saved=\d+$/);
  return location.slice(location.indexOf('?'));
}

describe('documents page: offer to email members', () => {
  it('offers the email after published committee minutes are uploaded', async () => {
    const query = await create({
      title: 'Committee Minutes - November 2026', category: 'Committee',
      document_url: 'https://example.org/nov.pdf', document_date: '2026-11-24', published: 'on',
    });
    const html = await (await respond(request(query))).text();
    expect(html).toContain('Committee Minutes - November 2026 saved and published.');
    expect(html).toContain(OFFER);
    const id = query.split('=')[1];
    expect(html).toMatch(new RegExp(`class="btn btn-primary notify-btn"[^>]*data-id="${id}"`));
    expect(html).toContain('id="notify-dialog"');   // the offer button opens the existing dialog
  });

  it('does not offer it for a draft, and says members cannot see it', async () => {
    const query = await create({
      title: 'Committee Minutes - Draft', category: 'Committee',
      document_url: 'https://example.org/draft.pdf', document_date: '2026-10-27',
    });
    const html = await (await respond(request(query))).text();
    expect(html).toContain('saved as a draft');
    expect(html).not.toContain(OFFER);
  });

  it('does not offer it for a general document', async () => {
    const query = await create({
      title: 'Course map', category: 'General',
      document_url: 'https://example.org/map.pdf', document_date: '2026-11-01', published: 'on',
    });
    const html = await (await respond(request(query))).text();
    expect(html).toContain('Course map saved and published.');
    expect(html).not.toContain(OFFER);
  });

  it('offers it when draft minutes are published from the list', async () => {
    const draft = raw.prepare(`SELECT id FROM member_documents WHERE title = 'Committee Minutes - Draft'`).get() as { id: number };
    const html = await (await respond(request('', { _action: 'toggle_publish', id: String(draft.id), current_published: '0' }))).text();
    expect(html).toContain('Document published.');
    expect(html).toContain(OFFER);
    expect(html).toMatch(new RegExp(`notify-btn"[^>]*data-id="${draft.id}"`));
  });

  it('stops offering once members have been emailed about the document', async () => {
    const doc = raw.prepare(`SELECT id FROM member_documents WHERE title = 'Committee Minutes - November 2026'`).get() as { id: number };
    raw.prepare(`INSERT INTO members (first_name, surname) VALUES ('A', 'Member')`).run();
    raw.prepare(`INSERT INTO sent_emails (member_id, email_type, email_address, year, status) VALUES (1, ?, 'a@example.org', 2026, 'sent')`)
      .run(`document_notice_${doc.id}`);
    const html = await (await respond(request(`?saved=${doc.id}`))).text();
    expect(html).not.toContain(OFFER);
  });

  it('shows no offer on a plain visit to the list', async () => {
    const html = await (await respond(request(''))).text();
    expect(html).not.toContain(OFFER);
  });
});
