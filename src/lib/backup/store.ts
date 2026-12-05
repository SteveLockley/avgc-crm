// Where backups are kept: the Backups folder of the club's SharePoint IT site.
// The backup and restore code only sees the BackupStore interface, so tests
// (and the offline tools) can use a folder on disk or memory instead.

import { isBackupName } from './format';

export interface StoredItem {
  name: string;
  isFolder: boolean;
  size: number;
  modified: string;
}

export interface BackupStore {
  /** Everything in the Backups folder, in no particular order. */
  list(): Promise<StoredItem[]>;
  createFolder(name: string): Promise<void>;
  put(folder: string, file: string, content: string): Promise<void>;
  /** A file inside a backup folder; null if it is not there. */
  get(folder: string, file: string): Promise<string | null>;
  /** Remove a whole backup (folder or old single file). */
  remove(name: string): Promise<void>;
}

export interface AzureAppEnv {
  AZURE_TENANT_ID?: string;
  AZURE_CLIENT_ID?: string;
  AZURE_CLIENT_SECRET?: string;
}

const GRAPH = 'https://graph.microsoft.com/v1.0';
const SHAREPOINT_HOST = 'alnmouthvillagegolf.sharepoint.com';
const SHAREPOINT_SITE_PATH = '/sites/IT';
const BACKUP_FOLDER = 'Backups';
const FILE_PATTERN = /^[A-Za-z0-9._-]+$/;

async function graphError(what: string, response: Response): Promise<Error> {
  const text = await response.text().catch(() => '');
  return new Error(`${what} failed (${response.status}): ${text.slice(0, 300)}`);
}

export class SharePointBackupStore implements BackupStore {
  private token: string | null = null;
  private driveRoot: string | null = null;

  constructor(private env: AzureAppEnv) {}

  private async headers(extra: Record<string, string> = {}): Promise<Record<string, string>> {
    if (!this.token) {
      const { AZURE_TENANT_ID, AZURE_CLIENT_ID, AZURE_CLIENT_SECRET } = this.env;
      if (!AZURE_TENANT_ID || !AZURE_CLIENT_ID || !AZURE_CLIENT_SECRET) {
        throw new Error('Azure app credentials are not configured, so SharePoint cannot be reached');
      }
      const response = await fetch(`https://login.microsoftonline.com/${AZURE_TENANT_ID}/oauth2/v2.0/token`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          client_id: AZURE_CLIENT_ID,
          client_secret: AZURE_CLIENT_SECRET,
          scope: 'https://graph.microsoft.com/.default',
          grant_type: 'client_credentials',
        }),
      });
      if (!response.ok) throw await graphError('Microsoft sign-in', response);
      this.token = ((await response.json()) as { access_token: string }).access_token;
    }
    return { Authorization: `Bearer ${this.token}`, ...extra };
  }

  /** https://graph…/sites/{id}/drive/root — the IT site's document library. */
  private async root(): Promise<string> {
    if (!this.driveRoot) {
      const response = await fetch(`${GRAPH}/sites/${SHAREPOINT_HOST}:${SHAREPOINT_SITE_PATH}?$select=id`, {
        headers: await this.headers(),
      });
      if (!response.ok) {
        throw await graphError('Finding the SharePoint IT site (the app needs Sites.ReadWrite.All)', response);
      }
      const site = (await response.json()) as { id: string };
      this.driveRoot = `${GRAPH}/sites/${site.id}/drive/root`;
    }
    return this.driveRoot;
  }

  private static checkName(name: string) {
    if (!isBackupName(name)) throw new Error(`Not a backup name: ${name}`);
  }

  private static checkFile(file: string) {
    if (!FILE_PATTERN.test(file) || file.includes('..')) throw new Error(`Not a backup file name: ${file}`);
  }

  async list(): Promise<StoredItem[]> {
    const root = await this.root();
    const items: StoredItem[] = [];
    let url: string | undefined =
      `${root}:/${BACKUP_FOLDER}:/children?$select=name,size,lastModifiedDateTime,folder&$top=200`;
    for (let page = 0; url && page < 10; page++) {
      const response: Response = await fetch(url, { headers: await this.headers() });
      if (response.status === 404) return [];   // no Backups folder yet
      if (!response.ok) throw await graphError('Listing the Backups folder', response);
      const data = (await response.json()) as {
        value?: { name: string; size?: number; lastModifiedDateTime?: string; folder?: unknown }[];
        '@odata.nextLink'?: string;
      };
      for (const item of data.value || []) {
        items.push({
          name: item.name,
          isFolder: !!item.folder,
          size: item.size || 0,
          modified: item.lastModifiedDateTime || '',
        });
      }
      url = data['@odata.nextLink'];
    }
    return items;
  }

  async createFolder(name: string): Promise<void> {
    SharePointBackupStore.checkName(name);
    const root = await this.root();
    const body = (folder: string) =>
      JSON.stringify({ name: folder, folder: {}, '@microsoft.graph.conflictBehavior': 'fail' });
    const headers = await this.headers({ 'Content-Type': 'application/json' });

    let response = await fetch(`${root}:/${BACKUP_FOLDER}:/children`, { method: 'POST', headers, body: body(name) });
    if (response.status === 404) {
      // First ever backup: make the Backups folder itself, then try again
      const made = await fetch(`${root}/children`, { method: 'POST', headers, body: body(BACKUP_FOLDER) });
      if (!made.ok && made.status !== 409) throw await graphError('Creating the Backups folder', made);
      response = await fetch(`${root}:/${BACKUP_FOLDER}:/children`, { method: 'POST', headers, body: body(name) });
    }
    if (!response.ok) throw await graphError(`Creating backup folder ${name}`, response);
  }

  async put(folder: string, file: string, content: string): Promise<void> {
    SharePointBackupStore.checkName(folder);
    SharePointBackupStore.checkFile(file);
    const root = await this.root();
    const response = await fetch(`${root}:/${BACKUP_FOLDER}/${folder}/${file}:/content`, {
      method: 'PUT',
      headers: await this.headers({ 'Content-Type': 'application/json' }),
      body: content,
    });
    if (!response.ok) throw await graphError(`Uploading ${file}`, response);
  }

  async get(folder: string, file: string): Promise<string | null> {
    SharePointBackupStore.checkName(folder);
    SharePointBackupStore.checkFile(file);
    const root = await this.root();
    const response = await fetch(`${root}:/${BACKUP_FOLDER}/${folder}/${file}:/content`, {
      headers: await this.headers(),
    });
    if (response.status === 404) return null;
    if (!response.ok) throw await graphError(`Downloading ${file}`, response);
    return response.text();
  }

  async remove(name: string): Promise<void> {
    SharePointBackupStore.checkName(name);
    const root = await this.root();
    const response = await fetch(`${root}:/${BACKUP_FOLDER}/${name}`, {
      method: 'DELETE',
      headers: await this.headers(),
    });
    // Deleted items go to the site's recycle bin. Already gone is fine.
    if (!response.ok && response.status !== 404) throw await graphError(`Removing ${name}`, response);
  }
}
