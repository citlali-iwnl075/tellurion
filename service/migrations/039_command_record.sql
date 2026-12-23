-- Only the authorisation is recorded. The ephemeral permission never goes into SQLite.
CREATE TABLE command_record (
    id INTEGER PRIMARY KEY,
    run_id TEXT NOT NULL REFERENCES run(id) ON DELETE CASCADE,
    command TEXT NOT NULL,
    allowed_at INTEGER NOT NULL
) STRICT;
CREATE INDEX command_record_run ON command_record(run_id);
