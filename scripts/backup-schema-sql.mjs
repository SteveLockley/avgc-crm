// Print the SQL that recreates an empty copy of the database from a backup's
// manifest. Used only when the database itself has been lost (see
// docs/backup-and-restore.md): the rows are then put back with Restore on the
// CRM Database page.
//
//   node scripts/backup-schema-sql.mjs path/to/manifest.json > schema.sql
import fs from 'node:fs';

const path = process.argv[2];
if (!path) {
  console.error('Usage: node scripts/backup-schema-sql.mjs <manifest.json>');
  process.exit(1);
}
const manifest = JSON.parse(fs.readFileSync(path, 'utf8'));
if (manifest.format !== 2 || !Array.isArray(manifest.schema)) {
  console.error('Not a backup manifest this script understands.');
  process.exit(1);
}
console.log(`-- Schema of ${manifest.name}, taken ${manifest.createdAt}`);
// Tables come first in the manifest, then search indexes, indexes, views and triggers
for (const object of manifest.schema) console.log(object.sql.trim() + ';\n');
