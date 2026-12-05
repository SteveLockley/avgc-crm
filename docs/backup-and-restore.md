# Database backup and restore

## What happens

- Every night at 02:15 UTC the `avgc-nightly-backup-cron` Worker calls `POST /api/backup`.
  The CRM copies every table to the club's SharePoint IT site, folder `Backups/`.
- Each backup is a folder, `avgc-backup-<UTC date and time>/`, of `part-0001.json …`
  files and a `manifest.json`. The manifest is written last; a folder without one is
  an unfinished backup.
- The last 30 daily and 12 monthly backups are kept. Older ones are removed after each
  successful backup (they go to the SharePoint recycle bin). Nothing under 48 hours old
  is ever removed.
- Every run is recorded in the `backup_runs` table. CRM > Database shows the last good
  backup, warns if there has been none for 36 hours, and lists recent runs. A failed
  nightly run also emails an admin.

Code: `src/lib/backup/`, `src/pages/api/backup.ts`, `src/pages/api/restore.ts`,
`cron/nightly-backup/`. Tests: `tests/backup-restore.test.ts`.

## Setting it up (once, on production)

```bash
# 1. The record of runs
npx wrangler d1 execute alnmouth-golf-db --remote --file=migrations/070_backup_runs.sql

# 2. One secret, set to the same value in both places (make up a long random string)
printf '%s' THE_SECRET | npx wrangler pages secret put BACKUP_SECRET --project-name alnmouth-golf-crm
cd cron/nightly-backup
npx wrangler deploy
printf '%s' THE_SECRET | npx wrangler secret put BACKUP_SECRET

# 3. Deploy the CRM, then press Backup on CRM > Database to check it works
```

The Azure app registration needs the Microsoft Graph application permission
`Sites.ReadWrite.All`, which the earlier backup and the document uploads already rely on.

## Restoring

CRM > Database > Restore, signed in as a backup admin.

1. Choose a backup. The page compares it with the live database and lists, table by
   table, how many rows would be put back, corrected or removed. Nothing is written yet.
2. Confirm. The page first takes a backup of the database as it is, then makes the
   database match the chosen backup, then compares again to prove it does.

Restore only writes rows that differ, in small requests. If it is interrupted (browser
closed, network drop), choose the same backup again: it carries on from where it stopped.
Tables created since the backup was taken are left alone. The `backup_runs` table is
never restored.

For a mistake made in the last 30 days, Cloudflare's own point-in-time recovery is an
alternative that needs no backup file:
`npx wrangler d1 time-travel restore alnmouth-golf-db --timestamp=<unix time>`.

## If the database itself is lost

The backup holds the schema as well as the rows.

1. Download `manifest.json` from the newest backup folder in SharePoint.
2. Create a database and give it the schema:
   ```bash
   npx wrangler d1 create alnmouth-golf-db
   node scripts/backup-schema-sql.mjs manifest.json > schema.sql
   npx wrangler d1 execute alnmouth-golf-db --remote --file=schema.sql
   ```
3. Put the new database id in `wrangler.toml`, deploy the CRM, and use
   CRM > Database > Restore with the same backup. Every row is put back.

The rows are not loaded from a SQL file because some rows are larger than D1 accepts
in a single SQL statement; Restore sends them as bound values, which have a higher limit.
