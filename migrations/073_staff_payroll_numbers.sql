-- The payroll bureau's number for each person, so its wages statement can be
-- matched to the staff list without reading names. Set when a statement is
-- taken in. Additive only: safe to run more than once. Needs 071_staff_time.sql first.

CREATE TABLE IF NOT EXISTS staff_payroll_numbers (
    payroll_number TEXT PRIMARY KEY,     -- as printed on the bureau's statement
    staff_id INTEGER NOT NULL REFERENCES staff(id) ON DELETE CASCADE,
    set_by TEXT,
    set_at TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_staff_payroll_numbers_staff ON staff_payroll_numbers(staff_id);
