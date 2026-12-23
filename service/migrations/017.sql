-- Scheduled cron jobs (S104). The Rust service fires each due job as a message
-- from the owner with kind='cron', routed through the normal send path.
CREATE TABLE cron_job (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    expr TEXT NOT NULL,
    channel_id TEXT NOT NULL REFERENCES channel,
    recipient_ids TEXT,
    text TEXT NOT NULL,
    enabled INTEGER NOT NULL DEFAULT 1 CHECK(enabled IN (0,1)),
    on_missed TEXT NOT NULL DEFAULT 'skip' CHECK(on_missed IN ('skip','run_once')),
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    next_run_at INTEGER NOT NULL,
    last_run_at INTEGER,
    last_status TEXT CHECK(last_status IN ('ok','error','missed','skipped')),
    last_error TEXT NOT NULL DEFAULT '',
    last_run_id TEXT,
    run_count INTEGER NOT NULL DEFAULT 0,
    fail_count INTEGER NOT NULL DEFAULT 0
) STRICT;
CREATE INDEX cron_job_due ON cron_job(next_run_at) WHERE enabled=1;

-- Idempotent replies for cron CRUD (same shape as team_receipt, without an event).
CREATE TABLE cron_receipt (
    request_id TEXT PRIMARY KEY,
    digest BLOB NOT NULL,
    body TEXT NOT NULL
) STRICT;
