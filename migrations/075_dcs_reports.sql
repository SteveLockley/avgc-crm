-- The reports the payroll bureau (DCS) posts on its customer portal: six each pay
-- month (wages statement, payslips, payment listing, holiday, pension, payroll
-- reconciliation) and a monthly PAYE & NI summary. The CRM signs in once a day,
-- records any it has not seen, and saves each one in SharePoint; this is the list
-- the Staff > DCS reports page shows (Payroll group only). Run once.

CREATE TABLE IF NOT EXISTS dcs_reports (
    attach_id TEXT PRIMARY KEY,          -- the portal's number for the file
    arrived_at TEXT NOT NULL,            -- YYYY-MM-DD HH:MM, UK time, as the portal shows it
    title TEXT NOT NULL,                 -- as the portal shows it
    report_type TEXT NOT NULL,           -- e.g. Wages Statement, PAYE & NI Summary, PAYE & NI Payments, P60, Other
    pay_date TEXT,                       -- YYYY-MM-DD, from the title
    tax_period INTEGER,                  -- 1 (April) to 12 (March)
    revision INTEGER,                    -- when DCS reissues a month's reports: 1, 2, ...
    pay_month TEXT,                      -- YYYY-MM the report belongs to
    file_path TEXT,                      -- where it is saved in the SharePoint IT site, once saved
    size INTEGER,
    found_at TEXT NOT NULL,
    saved_at TEXT,
    error TEXT                           -- why it could not be saved, until it is
);
CREATE INDEX IF NOT EXISTS idx_dcs_reports_month ON dcs_reports (pay_month);
CREATE INDEX IF NOT EXISTS idx_dcs_reports_unsaved ON dcs_reports (file_path) WHERE file_path IS NULL;
