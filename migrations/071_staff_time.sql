-- Staff time: who works at the club, their rota, and when they clocked in and out.
-- Additive only: safe to run more than once.

CREATE TABLE IF NOT EXISTS staff (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    first_name TEXT NOT NULL,
    surname TEXT NOT NULL DEFAULT '',
    email TEXT,                          -- stored lower-case; sign-in codes can go here
    mobile TEXT,                         -- digits with country code, e.g. 447700900123; sign-in codes can go here by WhatsApp
    bank_names TEXT,                     -- how their payments read on the bank statement, comma-separated, e.g. "H BAKER"
    department TEXT,                     -- Bar | Kitchen | Greens | Cleaning | Office
    role TEXT,                           -- e.g. Bar Supervisor, Chef
    employment TEXT NOT NULL DEFAULT 'payroll',   -- 'payroll' (paid through the payroll bureau) | 'self-employed' (invoices the club)
    payroll_ref TEXT,                    -- the bureau's employee number
    contracted_hours REAL,               -- per week
    holiday_days REAL,                   -- entitlement per holiday year
    start_date TEXT,
    leave_date TEXT,
    notes TEXT,
    active INTEGER NOT NULL DEFAULT 1,
    calendar_token TEXT NOT NULL,        -- secret in this person's calendar links
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_staff_email ON staff(email);
CREATE UNIQUE INDEX IF NOT EXISTS idx_staff_mobile ON staff(mobile);

-- Pay, kept apart from the staff record and dated, so a rate change in April
-- does not rewrite what earlier hours cost. Read only by the Payroll group.
CREATE TABLE IF NOT EXISTS staff_pay_rates (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    staff_id INTEGER NOT NULL REFERENCES staff(id) ON DELETE CASCADE,
    effective_from TEXT NOT NULL,        -- YYYY-MM-DD
    pay_basis TEXT NOT NULL,             -- 'hourly' | 'salaried'
    hourly_rate REAL,
    annual_salary REAL,
    set_by TEXT,
    set_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_staff_pay_rates ON staff_pay_rates(staff_id, effective_from);

-- A pay month whose hours have gone to the payroll bureau. Staff are paid
-- before the month ends, so its hours run from the day after the last month's
-- cut-off to this month's. Once a period is here its clockings can no longer
-- be edited, and the month cannot be sent again.
CREATE TABLE IF NOT EXISTS staff_pay_periods (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    pay_month TEXT NOT NULL,             -- YYYY-MM: the month the pay is for
    from_date TEXT NOT NULL,             -- YYYY-MM-DD, inclusive
    to_date TEXT NOT NULL,               -- YYYY-MM-DD, inclusive
    sent_at TEXT NOT NULL,
    sent_by TEXT NOT NULL,
    total_hours REAL,
    sheet TEXT                           -- the sheet as sent (CSV), for the record
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_staff_pay_periods_from ON staff_pay_periods(from_date);
CREATE UNIQUE INDEX IF NOT EXISTS idx_staff_pay_periods_month ON staff_pay_periods(pay_month);

-- Holiday pay to add to a person's pay for a month, as an amount: the figure
-- the manager gives the payroll bureau alongside the hours. Whole pence.
CREATE TABLE IF NOT EXISTS staff_holiday_pay (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    pay_month TEXT NOT NULL,             -- YYYY-MM
    staff_id INTEGER NOT NULL REFERENCES staff(id) ON DELETE CASCADE,
    pence INTEGER NOT NULL,
    entered_by TEXT,
    entered_at TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_staff_holiday_pay ON staff_holiday_pay(pay_month, staff_id);

-- One phone per person. The first phone a person signs in on is accepted; any
-- other waits for a manager, so a sign-in code passed to a colleague is no use.
CREATE TABLE IF NOT EXISTS staff_devices (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    staff_id INTEGER NOT NULL REFERENCES staff(id) ON DELETE CASCADE,
    token_hash TEXT NOT NULL UNIQUE,     -- SHA-256 of the cookie held by the phone
    label TEXT,                          -- e.g. "iPhone, Safari"
    status TEXT NOT NULL,                -- 'pending' | 'active' | 'revoked'
    created_at TEXT NOT NULL,
    decided_at TEXT,
    decided_by TEXT,
    last_used_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_staff_devices_staff ON staff_devices(staff_id, status);

CREATE TABLE IF NOT EXISTS staff_login_codes (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    staff_id INTEGER NOT NULL REFERENCES staff(id) ON DELETE CASCADE,
    code_hash TEXT NOT NULL,
    device_hash TEXT NOT NULL,           -- the code only works on the phone that asked for it
    expires_at TEXT NOT NULL,
    attempts INTEGER NOT NULL DEFAULT 0,
    used INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_staff_login_codes_staff ON staff_login_codes(staff_id, created_at);

-- The rota. Times are UTC, ISO 8601.
CREATE TABLE IF NOT EXISTS staff_shifts (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    staff_id INTEGER NOT NULL REFERENCES staff(id) ON DELETE CASCADE,
    starts_at TEXT NOT NULL,
    ends_at TEXT NOT NULL,
    kind TEXT NOT NULL DEFAULT 'shift',  -- 'shift' | 'holiday'
    note TEXT,
    created_by TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_staff_shifts_staff ON staff_shifts(staff_id, starts_at);
CREATE INDEX IF NOT EXISTS idx_staff_shifts_start ON staff_shifts(starts_at);

-- Time actually worked. Location is kept only as a verdict and a distance from
-- the club, never as coordinates.
CREATE TABLE IF NOT EXISTS staff_clockings (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    staff_id INTEGER NOT NULL REFERENCES staff(id) ON DELETE CASCADE,
    shift_id INTEGER REFERENCES staff_shifts(id) ON DELETE SET NULL,
    clock_in_at TEXT NOT NULL,
    clock_out_at TEXT,
    in_location TEXT,                    -- 'ok' | 'out-of-range' | 'no-location' | 'unchecked'
    in_distance_m INTEGER,
    in_accuracy_m INTEGER,
    out_location TEXT,
    out_distance_m INTEGER,
    out_accuracy_m INTEGER,
    out_method TEXT,                     -- 'now' | 'on-time' | 'earlier' | 'later' | 'manager'
    staying_later_at TEXT,               -- when they last said they were working past the shift end
    note TEXT,
    edited_by TEXT,
    edited_at TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_staff_clockings_staff ON staff_clockings(staff_id, clock_in_at);
CREATE INDEX IF NOT EXISTS idx_staff_clockings_open ON staff_clockings(clock_out_at);

-- Places a clock-in counts as "at the club": the clubhouse, and others if needed.
CREATE TABLE IF NOT EXISTS staff_sites (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    lat REAL NOT NULL,
    lng REAL NOT NULL,
    radius_m INTEGER NOT NULL DEFAULT 150
);

-- Who may see pay rates and prepare the payroll sheet: the manager, secretary
-- and treasurer. These are Cloudflare Access sign-in addresses.
INSERT OR IGNORE INTO permission_groups (key, name, description, mail_group)
VALUES (
  'payroll',
  'Payroll',
  'Can see and change staff pay rates and prepare the hours sheet for the payroll bureau. Everyone else sees staff, rotas and hours, but not pay.',
  NULL
);

INSERT OR IGNORE INTO permission_group_capabilities (group_id, capability)
SELECT id, 'staff.pay' FROM permission_groups WHERE key = 'payroll';

INSERT OR IGNORE INTO admin_permission_groups (email, group_id, added_by)
SELECT e.email, g.id, 'migration 071'
  FROM permission_groups g,
       (SELECT 'manager@alnmouthvillage.golf' AS email
         UNION ALL SELECT 'secretary@alnmouthvillage.golf'
         UNION ALL SELECT 'treasurer@alnmouthvillage.golf') e
 WHERE g.key = 'payroll';
