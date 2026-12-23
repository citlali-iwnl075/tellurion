-- S325a: keep history and the roster intact. Only live channels can accept work.
ALTER TABLE team ADD COLUMN archived INTEGER NOT NULL DEFAULT 0 CHECK (archived IN (0, 1));
ALTER TABLE team ADD COLUMN revision INTEGER NOT NULL DEFAULT 1 CHECK (revision >= 1);
ALTER TABLE team ADD COLUMN resumed_at INTEGER;
CREATE VIEW live_channel AS
    SELECT c.* FROM channel c JOIN team t ON t.id=c.team_id WHERE t.archived=0;

-- A pause is not an attempted brief. Do not change the last delivery outcome.
ALTER TABLE cron_brief ADD COLUMN skip_through TEXT;
