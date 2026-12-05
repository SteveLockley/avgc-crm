/// <reference path="../.astro/types.d.ts" />
/// <reference types="astro/client" />

type D1Database = import('@cloudflare/workers-types').D1Database;

interface Env {
  DB: D1Database;
  // Azure AD credentials for email sending via Microsoft Graph API
  AZURE_TENANT_ID?: string;
  AZURE_CLIENT_ID?: string;
  AZURE_CLIENT_SECRET?: string;
  // Service account credentials (for sending via shared mailbox)
  // The service account must have "Send As" permission on the shared mailbox
  AZURE_SERVICE_USER?: string;
  AZURE_SERVICE_PASSWORD?: string;
  // Sage Business Cloud Accounting OAuth credentials
  SAGE_CLIENT_ID?: string;
  SAGE_CLIENT_SECRET?: string;
  SAGE_REDIRECT_URI?: string;
  // AES-256 key (base64, 32 bytes) for credentials in the online accounts register
  ACCOUNTS_VAULT_KEY?: string;
  // TouchOffice Web back-office login (till reports)
  TOUCHOFFICE_USERNAME?: string;
  TOUCHOFFICE_PASSWORD?: string;
  // Bearer secret for scheduled callers (daily takings cron, Google hours)
  CRON_SECRET?: string;
  // Bearer secret for the nightly database backup (cron/nightly-backup)
  BACKUP_SECRET?: string;
}

type Runtime = import('@astrojs/cloudflare').Runtime<Env>;

declare namespace App {
  interface Locals extends Runtime {
    user?: {
      email: string;
      name: string;
      role: string;
    };
    member?: {
      id: number;
      firstName: string;
      surname: string;
      email: string;
      isCommittee?: boolean;
    };
  }
}
