// Fetch a member document's file from SharePoint with the club's app
// credentials, so it can be served to signed-in members by the website.
//
// The upload stores a SharePoint sharing link in member_documents.document_url.
// The tenant refuses "anyone with the link" links, so those links only open for
// people signed in to a club Microsoft 365 account. Members have no such
// account; the website resolves the link on their behalf instead.

export interface AzureAppEnv {
  AZURE_TENANT_ID?: string;
  AZURE_CLIENT_ID?: string;
  AZURE_CLIENT_SECRET?: string;
}

export type DocumentFetch =
  | { ok: true; body: ReadableStream<Uint8Array> | null; contentType: string }
  | { ok: false; detail: string };

const GRAPH = 'https://graph.microsoft.com/v1.0';

export function memberDocumentPath(id: number | string): string {
  return `/members/documents/view/${id}`;
}

export function isSharePointUrl(url: string): boolean {
  try {
    return new URL(url).hostname.toLowerCase().endsWith('.sharepoint.com');
  } catch {
    return false;
  }
}

// Graph's /shares API takes a sharing URL encoded as "u!" + unpadded base64url
export function encodeSharingUrl(url: string): string {
  const bytes = new TextEncoder().encode(url);
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return 'u!' + btoa(binary).replace(/=+$/, '').replace(/\//g, '_').replace(/\+/g, '-');
}

async function getAccessToken(env: AzureAppEnv): Promise<string> {
  const response = await fetch(
    `https://login.microsoftonline.com/${env.AZURE_TENANT_ID}/oauth2/v2.0/token`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        client_id: env.AZURE_CLIENT_ID || '',
        client_secret: env.AZURE_CLIENT_SECRET || '',
        scope: 'https://graph.microsoft.com/.default',
        grant_type: 'client_credentials',
      }),
    }
  );
  if (!response.ok) throw new Error(`token request failed (${response.status})`);
  const data = (await response.json()) as { access_token: string };
  return data.access_token;
}

async function failure(step: string, response: Response): Promise<string> {
  const text = await response.text().catch(() => '');
  return `${step}: ${response.status} ${text.slice(0, 300)}`;
}

export async function fetchSharedDocument(env: AzureAppEnv, sharingUrl: string): Promise<DocumentFetch> {
  if (!env.AZURE_TENANT_ID || !env.AZURE_CLIENT_ID || !env.AZURE_CLIENT_SECRET) {
    return { ok: false, detail: 'Azure app credentials are not configured' };
  }

  let token: string;
  try {
    token = await getAccessToken(env);
  } catch (e: any) {
    return { ok: false, detail: e?.message || 'token request failed' };
  }

  const headers = { Authorization: `Bearer ${token}` };
  const share = `${GRAPH}/shares/${encodeSharingUrl(sharingUrl)}/driveItem`;
  const problems: string[] = [];

  const served = (response: Response): DocumentFetch => ({
    ok: true,
    body: response.body,
    contentType: response.headers.get('Content-Type') || 'application/pdf',
  });

  // 1. Straight to the content of the shared item
  const direct = await fetch(`${share}/content`, { headers });
  if (direct.ok) return served(direct);
  problems.push(await failure('shares content', direct));

  // 2. Resolve the item first, then read it from its drive
  const item = await fetch(`${share}?$select=id,parentReference`, { headers });
  if (!item.ok) {
    problems.push(await failure('shares item', item));
    return { ok: false, detail: problems.join(' | ') };
  }
  const meta = (await item.json()) as { id?: string; parentReference?: { driveId?: string } };
  if (!meta.id || !meta.parentReference?.driveId) {
    problems.push('shares item: no drive item id returned');
    return { ok: false, detail: problems.join(' | ') };
  }
  const viaDrive = await fetch(`${GRAPH}/drives/${meta.parentReference.driveId}/items/${meta.id}/content`, { headers });
  if (viaDrive.ok) return served(viaDrive);
  problems.push(await failure('drive content', viaDrive));
  return { ok: false, detail: problems.join(' | ') };
}
