-- Wages in Sage: which Sage heading each department's pay goes under, the
-- month's figures from the payroll bureau, and the payments recorded in Sage.
-- Additive only: safe to run more than once. Needs 071_staff_time.sql first.

-- Department -> Sage ledger account. Wages are split between the clubhouse
-- and the course; cleaners have their own heading.
CREATE TABLE IF NOT EXISTS staff_wage_headings (
    department TEXT PRIMARY KEY,         -- as on the staff record
    nominal_code INTEGER NOT NULL,
    ledger_name TEXT NOT NULL,
    staff_only INTEGER NOT NULL DEFAULT 1   -- 1: every payment under it should be to someone on the staff list. 0: suppliers use it too
);
INSERT OR IGNORE INTO staff_wage_headings (department, nominal_code, ledger_name, staff_only) VALUES
    ('Bar', 7000, 'Club house Wages', 1),
    ('Kitchen', 7000, 'Club house Wages', 1),
    ('Office', 7000, 'Club house Wages', 1),
    ('Greens', 7010, 'Course Wages', 1),
    ('Cleaning', 7810, 'Cleaning', 0);

-- One row per person per pay month, from the bureau's payroll report. Pence.
-- The heading is fixed when the figures are entered, so a later change of
-- department does not move a month that has already been paid.
CREATE TABLE IF NOT EXISTS staff_wage_figures (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    pay_month TEXT NOT NULL,             -- YYYY-MM
    staff_id INTEGER NOT NULL REFERENCES staff(id),
    net_pence INTEGER NOT NULL DEFAULT 0,       -- paid to the person
    tax_pence INTEGER NOT NULL DEFAULT 0,       -- their share of the payment to HMRC (tax and NI, employer's included)
    pension_pence INTEGER NOT NULL DEFAULT 0,   -- their share of the payment to the pension provider
    nominal_code INTEGER NOT NULL,
    entered_by TEXT,
    entered_at TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_staff_wage_figures ON staff_wage_figures(pay_month, staff_id);

-- A payment recorded in Sage (or, for an advance, waiting to be). The unique
-- indexes are what stop a month being run twice: one pay per person per
-- month, one HMRC payment and one pension payment per month.
CREATE TABLE IF NOT EXISTS staff_wage_payments (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    pay_month TEXT NOT NULL,             -- the payroll month it belongs to
    kind TEXT NOT NULL,                  -- 'pay' | 'advance' | 'hmrc' | 'pension'
    staff_id INTEGER REFERENCES staff(id),
    pay_date TEXT NOT NULL,              -- the day the money left the bank
    amount_pence INTEGER NOT NULL,
    reference TEXT NOT NULL,
    lines TEXT NOT NULL,                 -- JSON: [{ nominal_code, pence }]
    note TEXT,
    created_by TEXT,
    created_at TEXT NOT NULL,
    claimed_at TEXT,                     -- set while it is being sent to Sage
    sage_role TEXT,                      -- 'test' | 'live'
    sage_id TEXT,
    matched INTEGER NOT NULL DEFAULT 0,  -- 1 = Sage already held it; linked, not created
    posted_at TEXT,
    posted_by TEXT,
    error TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_staff_wage_pay_once ON staff_wage_payments(pay_month, staff_id) WHERE kind = 'pay';
CREATE UNIQUE INDEX IF NOT EXISTS idx_staff_wage_dues_once ON staff_wage_payments(pay_month, kind) WHERE kind IN ('hmrc', 'pension');
CREATE INDEX IF NOT EXISTS idx_staff_wage_payments_month ON staff_wage_payments(pay_month);
