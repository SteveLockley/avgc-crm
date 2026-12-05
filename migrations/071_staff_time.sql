-- Staff time: who works at the club, their rota, and when they clocked in and out.
-- Additive only: safe to run more than once.

CREATE TABLE IF NOT EXISTS staff (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    first_name TEXT NOT NULL,
    surname TEXT NOT NULL DEFAULT '',
    email TEXT NOT NULL,                 -- stored lower-case; sign-in codes go here
    role TEXT,                           -- e.g. Bar Staff, Chef
    active INTEGER NOT NULL DEFAULT 1,
    calendar_token TEXT NOT NULL,        -- secret in this person's calendar links
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_staff_email ON staff(email);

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
