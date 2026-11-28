import { describe, it, expect, afterEach, vi } from 'vitest';
import { encodeSharingUrl, isSharePointUrl, memberDocumentPath } from '../src/lib/member-document';
import { generateDocumentNoticeEmail } from '../src/lib/document-notice-email';
import { GET } from '../src/pages/members/documents/view/[id]';

const SHARE_URL = 'https://example.sharepoint.com/:b:/s/IT/ABC123';
const DOCS: Record<number, any> = {
  1: { id: 1, title: 'Committee Minutes - November 2026', document_url: SHARE_URL, published: 1 },
  2: { id: 2, title: 'Committee Minutes - Draft', document_url: SHARE_URL, published: 0 },
  3: { id: 3, title: 'Course map', document_url: 'https://www.example.org/map.pdf', published: 1 },
};
const db = {
  prepare: () => ({ bind: (id: number) => ({ first: async () => DOCS[id] ?? null }) }),
};
const env = { DB: db, AZURE_TENANT_ID: 't', AZURE_CLIENT_ID: 'c', AZURE_CLIENT_SECRET: 's' };
const member = { id: 7, isCommittee: false };
const committee = { id: 8, isCommittee: true };
const admin = { email: 'admin@example.org' };

const call = (id: string, who: { user?: any; member?: any }) =>
  GET({ params: { id }, locals: { runtime: { env }, ...who } } as any) as Promise<Response>;

// Answers Graph by URL; anything not listed is a 403
function stubGraph(routes: Record<string, () => Response>) {
  const calls: string[] = [];
  vi.stubGlobal('fetch', vi.fn(async (input: any) => {
    const url = String(input);
    calls.push(url);
    if (url.includes('login.microsoftonline.com')) return Response.json({ access_token: 'tok' });
    for (const [fragment, respond] of Object.entries(routes)) if (url.includes(fragment)) return respond();
    return new Response('accessDenied', { status: 403 });
  }));
  return calls;
}
const pdf = () => new Response('%PDF-1.7 minutes', { headers: { 'Content-Type': 'application/pdf' } });

afterEach(() => vi.unstubAllGlobals());

describe('sharing link helpers', () => {
  it('encodes a sharing URL the way Graph /shares expects', () => {
    // Microsoft's documented example
    expect(encodeSharingUrl('https://onedrive.live.com/redir?resid=1231244193912!12&authKey=1201919!12921!1'))
      .toBe('u!aHR0cHM6Ly9vbmVkcml2ZS5saXZlLmNvbS9yZWRpcj9yZXNpZD0xMjMxMjQ0MTkzOTEyITEyJmF1dGhLZXk9MTIwMTkxOSExMjkyMSEx');
  });

  it('recognises SharePoint links only', () => {
    expect(isSharePointUrl(SHARE_URL)).toBe(true);
    expect(isSharePointUrl('https://www.example.org/sharepoint.com/x.pdf')).toBe(false);
    expect(isSharePointUrl('not a url')).toBe(false);
  });
});

describe('members-only document route', () => {
  it('sends anyone without a session to sign in', async () => {
    const res = await call('1', {});
    expect(res.status).toBe(302);
    expect(res.headers.get('Location')).toBe('/members/login');
  });

  it('serves the PDF to a signed-in member without exposing the SharePoint link', async () => {
    const calls = stubGraph({ '/driveItem/content': pdf });
    const res = await call('1', { member });
    expect(res.status).toBe(200);
    expect(res.headers.get('Content-Type')).toBe('application/pdf');
    expect(res.headers.get('Content-Disposition')).toBe('inline; filename="Committee Minutes - November 2026.pdf"');
    expect(res.headers.get('Cache-Control')).toBe('private, no-store');
    expect(await res.text()).toBe('%PDF-1.7 minutes');
    expect(calls[1]).toBe(`https://graph.microsoft.com/v1.0/shares/${encodeSharingUrl(SHARE_URL)}/driveItem/content`);
  });

  it('falls back to reading the item from its drive', async () => {
    stubGraph({
      '/driveItem?$select': () => Response.json({ id: 'item9', parentReference: { driveId: 'drive5' } }),
      '/drives/drive5/items/item9/content': pdf,
    });
    const res = await call('1', { member });
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('%PDF-1.7 minutes');
  });

  it('hides drafts from ordinary members but not from the committee or admins', async () => {
    stubGraph({ '/driveItem/content': pdf });
    expect((await call('2', { member })).status).toBe(404);
    expect((await call('2', { member: committee })).status).toBe(200);
    expect((await call('2', { user: admin })).status).toBe(200);
  });

  it('returns 404 for unknown or malformed ids', async () => {
    expect((await call('99', { member })).status).toBe(404);
    expect((await call('abc', { member })).status).toBe(404);
  });

  it('redirects to documents that are not in SharePoint', async () => {
    const res = await call('3', { member });
    expect(res.status).toBe(302);
    expect(res.headers.get('Location')).toBe('https://www.example.org/map.pdf');
  });

  it('shows the Graph error to admins only when SharePoint refuses', async () => {
    stubGraph({});
    const forMember = await call('1', { member });
    expect(forMember.status).toBe(502);
    expect(await forMember.text()).not.toContain('accessDenied');
    const forAdmin = await call('1', { user: admin });
    expect(forAdmin.status).toBe(502);
    const text = await forAdmin.text();
    expect(text).toContain('shares content: 403 accessDenied');
    expect(text).toContain('shares item: 403 accessDenied');
  });
});

describe('document notice email', () => {
  it('links to the members-only route, not to SharePoint', () => {
    const html = generateDocumentNoticeEmail({
      id: 13, title: 'Committee Minutes - November 2026', category: 'Committee',
      document_url: SHARE_URL, document_date: '2026-11-24',
    });
    expect(memberDocumentPath(13)).toBe('/members/documents/view/13');
    expect(html).toContain('href="https://www.alnmouthvillage.golf/members/documents/view/13"');
    expect(html).not.toContain('sharepoint.com');
    expect(html).toContain('Tuesday 24 November 2026');
    expect(html).toContain('we will email you a link that signs you in');
  });
});
