// An in-memory database with the staff tables (migration 071) and the
// permission tables that migration adds its Payroll group to.
import Database from 'better-sqlite3';
import * as fs from 'fs';
import * as path from 'path';

export function staffDatabase(): Database.Database {
  const raw = new Database(':memory:');
  raw.exec(`
    CREATE TABLE permission_groups (id INTEGER PRIMARY KEY AUTOINCREMENT, key TEXT UNIQUE NOT NULL, name TEXT NOT NULL, description TEXT, mail_group TEXT);
    CREATE TABLE permission_group_capabilities (group_id INTEGER NOT NULL REFERENCES permission_groups(id) ON DELETE CASCADE, capability TEXT NOT NULL, PRIMARY KEY (group_id, capability));
    CREATE TABLE admin_permission_groups (email TEXT NOT NULL, group_id INTEGER NOT NULL REFERENCES permission_groups(id) ON DELETE CASCADE, added_at TEXT NOT NULL DEFAULT (datetime('now')), added_by TEXT, PRIMARY KEY (email, group_id));
  `);
  raw.exec(fs.readFileSync(path.join(__dirname, '..', '..', 'migrations', '071_staff_time.sql'), 'utf8'));
  return raw;
}
