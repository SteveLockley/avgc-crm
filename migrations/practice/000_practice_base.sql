-- The practice database (alnmouth-golf-practice, bound as PRACTICE_DB).
--
-- A copy of the staff and wages tables where a whole pay month can be tried
-- out: staff, clock-ins, the sheet for the payroll bureau, its statement back,
-- and the payments, recorded in a pretend Sage. Nothing in it is real and
-- nothing in it reaches the club's database or Sage.
--
-- Set up a new practice database with, in order:
--   migrations/practice/000_practice_base.sql   (this file)
--   migrations/071_staff_time.sql
--   migrations/072_staff_wages.sql
--   migrations/073_staff_payroll_numbers.sql
-- Additive only: safe to run more than once.

-- The tables the staff migrations and code expect beside their own. 071 adds
-- its Payroll group to the permission tables; here that is unused (who may use
-- the practice is decided by the real database).
CREATE TABLE IF NOT EXISTS permission_groups (id INTEGER PRIMARY KEY AUTOINCREMENT, key TEXT UNIQUE NOT NULL, name TEXT NOT NULL, description TEXT, mail_group TEXT);
CREATE TABLE IF NOT EXISTS permission_group_capabilities (group_id INTEGER NOT NULL REFERENCES permission_groups(id) ON DELETE CASCADE, capability TEXT NOT NULL, PRIMARY KEY (group_id, capability));
CREATE TABLE IF NOT EXISTS admin_permission_groups (email TEXT NOT NULL, group_id INTEGER NOT NULL REFERENCES permission_groups(id) ON DELETE CASCADE, added_at TEXT NOT NULL DEFAULT (datetime('now')), added_by TEXT, PRIMARY KEY (email, group_id));
CREATE TABLE IF NOT EXISTS app_settings (key TEXT PRIMARY KEY, value TEXT);
CREATE TABLE IF NOT EXISTS audit_log (id INTEGER PRIMARY KEY AUTOINCREMENT, user_email TEXT, action TEXT NOT NULL, entity_type TEXT, entity_id INTEGER, details TEXT, created_at TEXT DEFAULT (datetime('now')));

-- The pretend Sage: Other Payments recorded by Wages in Sage during practice,
-- kept in the shape Sage sends them back.
CREATE TABLE IF NOT EXISTS practice_sage_payments (
    id TEXT PRIMARY KEY,
    date TEXT NOT NULL,
    body TEXT NOT NULL,          -- the payment as Sage would return it (JSON)
    created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_practice_sage_payments_date ON practice_sage_payments(date);
