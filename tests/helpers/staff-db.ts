// An in-memory database with the staff tables (migrations 071 to 073), the
// permission tables 071 adds its Payroll group to, and the tables the wages
// code writes to besides its own.
import Database from 'better-sqlite3';
import * as fs from 'fs';
import * as path from 'path';

export function staffDatabase(): Database.Database {
  const raw = new Database(':memory:');
  raw.exec(`
    CREATE TABLE permission_groups (id INTEGER PRIMARY KEY AUTOINCREMENT, key TEXT UNIQUE NOT NULL, name TEXT NOT NULL, description TEXT, mail_group TEXT);
    CREATE TABLE permission_group_capabilities (group_id INTEGER NOT NULL REFERENCES permission_groups(id) ON DELETE CASCADE, capability TEXT NOT NULL, PRIMARY KEY (group_id, capability));
    CREATE TABLE admin_permission_groups (email TEXT NOT NULL, group_id INTEGER NOT NULL REFERENCES permission_groups(id) ON DELETE CASCADE, added_at TEXT NOT NULL DEFAULT (datetime('now')), added_by TEXT, PRIMARY KEY (email, group_id));
    CREATE TABLE app_settings (key TEXT PRIMARY KEY, value TEXT);
    CREATE TABLE audit_log (id INTEGER PRIMARY KEY AUTOINCREMENT, user_email TEXT, action TEXT NOT NULL, entity_type TEXT, entity_id INTEGER, details TEXT, created_at TEXT DEFAULT (datetime('now')));
  `);
  for (const file of ['071_staff_time.sql', '072_staff_wages.sql', '073_staff_payroll_numbers.sql', '074_staff_sheet_sending.sql', '075_dcs_reports.sql']) {
    raw.exec(fs.readFileSync(path.join(__dirname, '..', '..', 'migrations', file), 'utf8'));
  }
  return raw;
}

/** The practice database: the same tables, plus the pretend Sage (migrations/practice/000_practice_base.sql). */
export function practiceDatabase(): Database.Database {
  const raw = staffDatabase();
  raw.exec(fs.readFileSync(path.join(__dirname, '..', '..', 'migrations', 'practice', '000_practice_base.sql'), 'utf8'));
  return raw;
}
