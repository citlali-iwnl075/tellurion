-- S76 priority for queued runs: promoted runs in a lane run before earlier queued ones.
ALTER TABLE run ADD COLUMN priority INTEGER NOT NULL DEFAULT 0;
