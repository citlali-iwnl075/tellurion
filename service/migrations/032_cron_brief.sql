-- Responder briefs are never partner-addressed cron_job rows. Retain the
-- last local date across deletion/recreation so one day cannot be billed twice.
CREATE TABLE cron_brief (
    channel_id TEXT PRIMARY KEY REFERENCES channel(id) ON DELETE CASCADE,
    time TEXT NOT NULL,
    template TEXT NOT NULL DEFAULT '',
    enabled INTEGER NOT NULL,
    revision TEXT NOT NULL,
    removed INTEGER NOT NULL DEFAULT 0,
    last_date TEXT,
    last_outcome TEXT,
    last_at INTEGER,
    queued_day TEXT,
    retry_at INTEGER NOT NULL DEFAULT 0,
    claim_id TEXT UNIQUE,
    responder TEXT
);
