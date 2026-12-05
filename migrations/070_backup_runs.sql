-- Record of every database backup (nightly, manual, or taken before a restore),
-- so the Database page can show when the last good one was and flag a missed night.
-- Additive only: safe to run more than once.

CREATE TABLE IF NOT EXISTS backup_runs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    started_at TEXT NOT NULL,
    finished_at TEXT,
    source TEXT NOT NULL,              -- 'scheduled' | 'manual' | 'pre-restore'
    actor TEXT,                        -- admin email for manual runs
    status TEXT NOT NULL,              -- 'running' | 'success' | 'failed'
    folder TEXT,                       -- backup folder name in SharePoint
    table_count INTEGER,
    row_count INTEGER,
    byte_count INTEGER,
    part_count INTEGER,
    pruned_count INTEGER,              -- old backups removed by the retention rule
    error TEXT
);

CREATE INDEX IF NOT EXISTS idx_backup_runs_status ON backup_runs(status, id);
