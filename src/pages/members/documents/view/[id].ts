// Members-only document delivery.
// GET /members/documents/view/{id}
// The middleware only lets signed-in members (or admins) reach /members/*, so
// anyone following a link from an email is sent to sign in first and brought
// back here. The file is read from SharePoint with the club's app credentials
// and streamed to the member, who needs no Microsoft account.

import type { APIRoute } from 'astro';
import { fetchSharedDocument, isSharePointUrl } from '../../../../lib/member-document';

const page = (status: number, heading: string, text: string) =>
  new Response(
    `<!DOCTYPE html><html lang="en"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>${heading}</title></head>
<body style="font-family:Arial,Helvetica,sans-serif;max-width:560px;margin:60px auto;padding:0 16px;line-height:1.6;color:#222;">
<h1 style="font-size:22px;">${heading}</h1><p>${text}</p>
<p><a href="/members/documents/minutes">Back to Meeting Minutes</a></p></body></html>`,
    { status, headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' } }
  );

const escapeHtml = (text: string) =>
  text.replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c] as string));

export const GET: APIRoute = async ({ params, locals }) => {
  const env = (locals as any).runtime?.env;
  const user = (locals as any).user;
  const member = (locals as any).member;

  // The middleware should already have turned away anyone else
  if (!user && !member) return new Response(null, { status: 302, headers: { Location: '/members/login' } });

  const id = Number(params.id);
  if (!env?.DB || !Number.isInteger(id) || id <= 0) return page(404, 'Document not found', 'This document does not exist.');

  const doc = await env.DB.prepare(
    `SELECT id, title, document_url, published FROM member_documents WHERE id = ?`
  ).bind(id).first() as { id: number; title: string; document_url: string; published: number } | null;

  // Drafts are for admins and the committee only
  const canSeeDrafts = !!user || !!member?.isCommittee;
  if (!doc || (!doc.published && !canSeeDrafts)) {
    return page(404, 'Document not found', 'This document does not exist or is no longer available.');
  }

  // Anything not held in the club's SharePoint is a plain web link
  if (!isSharePointUrl(doc.document_url)) {
    return new Response(null, { status: 302, headers: { Location: doc.document_url } });
  }

  const result = await fetchSharedDocument(env, doc.document_url);
  if (!result.ok) {
    console.error(`Member document ${doc.id} could not be fetched: ${result.detail}`);
    return page(
      502,
      'Sorry, this document could not be opened',
      'Please try again later, or contact the club if the problem continues.' +
        (user ? `<br><br><small>Admin detail: ${escapeHtml(result.detail)}</small>` : '')
    );
  }

  const filename = doc.title.replace(/\.pdf$/i, '').replace(/[^A-Za-z0-9 ._-]/g, '').trim() || `document-${doc.id}`;
  const isPdf = result.contentType.toLowerCase().includes('pdf');
  return new Response(result.body, {
    headers: {
      'Content-Type': result.contentType,
      'Content-Disposition': `inline; filename="${filename}${isPdf ? '.pdf' : ''}"`,
      'Cache-Control': 'private, no-store',
      'X-Robots-Tag': 'noindex',
    },
  });
};
