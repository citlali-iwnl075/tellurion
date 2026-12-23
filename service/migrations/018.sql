-- 018: 伙伴共享记忆本 (S112). One book per team, written only by the user, read into
-- `Job.memories` for team-channel dispatches. Writes are idempotent through
-- `team_memory_receipt` (like cron receipts) instead of adding an EventKind.
CREATE TABLE team_memory (
    id TEXT PRIMARY KEY,
    team_id TEXT NOT NULL REFERENCES team ON DELETE CASCADE,
    text TEXT NOT NULL CHECK (length(text) BETWEEN 1 AND 200),
    source_message_id TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    revision INTEGER NOT NULL DEFAULT 1 CHECK (revision > 0)
) STRICT;
CREATE INDEX team_memory_team ON team_memory(team_id, created_at);
CREATE TABLE team_memory_receipt (
    request_id TEXT PRIMARY KEY,
    digest BLOB NOT NULL,
    body TEXT NOT NULL
) STRICT;
