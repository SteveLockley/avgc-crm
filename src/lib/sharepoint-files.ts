// Saving a file in the club's SharePoint IT site with the club's Azure app
// (application permission Sites.ReadWrite.All, as the backups use). Folders in
// the path are made as needed; a file of the same name is replaced.

const GRAPH = 'https://graph.microsoft.com/v1.0';
const SHAREPOINT_HOST = 'alnmouthvillagegolf.sharepoint.com';
const SHAREPOINT_SITE_PATH = '/sites/IT';
const SIMPLE_UPLOAD_MAX = 4_000_000;   // Graph's limit for a single PUT

interface AzureAppEnv { AZURE_TENANT_ID?: string; AZURE_CLIENT_ID?: string; AZURE_CLIENT_SECRET?: string }

async function failure(what: string, response: Response): Promise<Error> {
  const text = await response.text().catch(() => '');
  return new Error(`${what} failed (${response.status}): ${text.slice(0, 300)}`);
}

/** Folder and file names as SharePoint allows them: nothing that would end up as another path. */
const segment = (name: string) => {
  const clean = name.replace(/["*:<>?/\\|#%]/g, '').trim();
  if (!clean || clean === '.' || clean === '..') throw new Error(`Not a usable file or folder name: ${name}`);
  return encodeURIComponent(clean);
};

async function graphAuth(env: AzureAppEnv): Promise<{ auth: Record<string, string>; drive: string }> {
  const { AZURE_TENANT_ID, AZURE_CLIENT_ID, AZURE_CLIENT_SECRET } = env;
  if (!AZURE_TENANT_ID || !AZURE_CLIENT_ID || !AZURE_CLIENT_SECRET) throw new Error('Azure app credentials are not configured, so SharePoint cannot be reached');
  const token = await fetch(`https://login.microsoftonline.com/${AZURE_TENANT_ID}/oauth2/v2.0/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ client_id: AZURE_CLIENT_ID, client_secret: AZURE_CLIENT_SECRET, scope: 'https://graph.microsoft.com/.default', grant_type: 'client_credentials' }),
  });
  if (!token.ok) throw await failure('Microsoft sign-in', token);
  const auth = { Authorization: `Bearer ${((await token.json()) as { access_token: string }).access_token}` };
  const site = await fetch(`${GRAPH}/sites/${SHAREPOINT_HOST}:${SHAREPOINT_SITE_PATH}?$select=id`, { headers: auth });
  if (!site.ok) throw await failure('Finding the SharePoint IT site', site);
  return { auth, drive: `${GRAPH}/sites/${((await site.json()) as { id: string }).id}/drive/root` };
}

/** Save and read files in the IT site's documents, signing in to Microsoft once however many files are saved. */
export function sharePointDrive(env: AzureAppEnv) {
  let signedIn: ReturnType<typeof graphAuth> | null = null;
  const session = () => (signedIn ??= graphAuth(env));
  return {
    /** Save `bytes` as folder/name; returns the path it was saved under, for reading it back. */
    async upload(folder: string, name: string, bytes: Uint8Array, contentType: string): Promise<string> {
      if (bytes.length > SIMPLE_UPLOAD_MAX) throw new Error('The file is too large to save in one go');
      const { auth, drive } = await session();
      const parts = [...folder.split('/').filter(Boolean), name];
      const put = await fetch(`${drive}:/${parts.map(segment).join('/')}:/content?@microsoft.graph.conflictBehavior=replace`, {
        method: 'PUT', headers: { ...auth, 'Content-Type': contentType }, body: bytes,
      });
      if (!put.ok) throw await failure(`Saving ${name} in SharePoint`, put);
      return parts.join('/');
    },
    /** Read back a saved file by its path. Null if it is no longer there. */
    async download(path: string): Promise<Uint8Array | null> {
      const { auth, drive } = await session();
      const response = await fetch(`${drive}:/${path.split('/').filter(Boolean).map(segment).join('/')}:/content`, { headers: auth });
      if (response.status === 404) return null;
      if (!response.ok) throw await failure('Reading the file from SharePoint', response);
      return new Uint8Array(await response.arrayBuffer());
    },
  };
}

/** Save `bytes` as folder/name in the IT site's documents; returns the path it was saved under, for reading it back. */
export const uploadToSharePoint = (env: AzureAppEnv, folder: string, name: string, bytes: Uint8Array, contentType: string) =>
  sharePointDrive(env).upload(folder, name, bytes, contentType);

/** Read back a file saved with uploadToSharePoint, by its path. Null if it is no longer there. */
export const downloadFromSharePoint = (env: AzureAppEnv, path: string) => sharePointDrive(env).download(path);
