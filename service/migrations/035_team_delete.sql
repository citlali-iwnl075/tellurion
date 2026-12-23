-- S325b. Keep the answer for a retried DELETE and a high-water mark per
-- team. Housemates imports intentionally reuse stable ids, including channel ids.
CREATE TABLE team_delete_receipt (
    request_id TEXT PRIMARY KEY,
    digest BLOB NOT NULL,
    team_id TEXT NOT NULL,
    revision INTEGER NOT NULL,
    body TEXT NOT NULL,
    UNIQUE(team_id, revision)
) STRICT;
CREATE TRIGGER reimport_team AFTER INSERT ON team
WHEN EXISTS (SELECT 1 FROM team_delete_receipt WHERE team_id=NEW.id)
BEGIN
    UPDATE team SET revision=(SELECT MAX(revision)+1 FROM team_delete_receipt WHERE team_id=NEW.id)
    WHERE id=NEW.id;
END;

-- A receipt without the former reply. No names, prompts, messages, or paths.
-- Request ids are unique per API namespace, not across cron/memory/event.
CREATE TABLE retired_request (
    scope TEXT NOT NULL,
    request_id TEXT NOT NULL,
    digest BLOB NOT NULL,
    PRIMARY KEY(scope, request_id)
) STRICT;

-- Manual responder summaries have no run row. Only a live start request
-- takes a lease. Historical summaries and timer-owned briefs do not.
ALTER TABLE responder_summary ADD COLUMN active_until INTEGER;

-- Content changes invisible to a simple edit counter must invalidate an open
-- delete confirmation. Channel updates cover public + direct events (including
-- drafts, messages, tasks and history import). Global team changes and writes
-- which publish no event are tracked separately. Never rely on clock precision.
CREATE TRIGGER team_content_channel AFTER UPDATE ON channel BEGIN
    UPDATE team SET revision=revision+1 WHERE id=NEW.team_id;
END;
CREATE TRIGGER team_content_global AFTER INSERT ON event
WHEN NEW.channel_id IS NULL AND NEW.kind IN ('overrideChanged','memoryCleared')
BEGIN
    UPDATE team SET revision=revision+1 WHERE id=NEW.entity_id;
END;
CREATE TRIGGER team_content_memory_add AFTER INSERT ON team_memory BEGIN
    UPDATE team SET revision=revision+1 WHERE id=NEW.team_id;
END;
CREATE TRIGGER team_content_memory_edit AFTER UPDATE ON team_memory BEGIN
    UPDATE team SET revision=revision+1 WHERE id=NEW.team_id;
END;
CREATE TRIGGER team_content_memory_remove AFTER DELETE ON team_memory BEGIN
    UPDATE team SET revision=revision+1 WHERE id=OLD.team_id;
END;
CREATE TRIGGER team_content_cron_add AFTER INSERT ON cron_job BEGIN
    UPDATE team SET revision=revision+1 WHERE id=(SELECT team_id FROM channel WHERE id=NEW.channel_id);
END;
CREATE TRIGGER team_content_cron_edit AFTER UPDATE ON cron_job BEGIN
    UPDATE team SET revision=revision+1 WHERE id IN
        (SELECT team_id FROM channel WHERE id IN (NEW.channel_id,OLD.channel_id));
END;
CREATE TRIGGER team_content_cron_remove AFTER DELETE ON cron_job BEGIN
    UPDATE team SET revision=revision+1 WHERE id=(SELECT team_id FROM channel WHERE id=OLD.channel_id);
END;
CREATE TRIGGER team_content_brief_add AFTER INSERT ON cron_brief BEGIN
    UPDATE team SET revision=revision+1 WHERE id=(SELECT team_id FROM channel WHERE id=NEW.channel_id);
END;
CREATE TRIGGER team_content_brief_edit AFTER UPDATE OF revision,last_outcome ON cron_brief BEGIN
    UPDATE team SET revision=revision+1 WHERE id=(SELECT team_id FROM channel WHERE id=NEW.channel_id);
END;

-- The original rate windows still apply outside a removed team. Keep only
-- the dimensions of those counters, never bodies or the receiving channels.
CREATE TABLE retired_cross (
    source_run_id TEXT,
    source_team_id TEXT NOT NULL,
    target_team_id TEXT NOT NULL,
    created_at INTEGER NOT NULL
) STRICT;
CREATE VIEW cross_usage AS
    SELECT source_run_id,source_team_id,target_team_id,created_at FROM cross_team_message
    UNION ALL SELECT source_run_id,source_team_id,target_team_id,created_at FROM retired_cross;
CREATE TABLE retired_peer (
    from_partner_id TEXT NOT NULL,
    to_partner_id TEXT NOT NULL,
    created_at INTEGER NOT NULL
) STRICT;
CREATE VIEW peer_usage AS
    SELECT from_partner_id,to_partner_id,created_at FROM peer_dispatch WHERE kind='dispatch'
    UNION ALL SELECT from_partner_id,to_partner_id,created_at FROM retired_peer;
CREATE TABLE retired_wake (started_at INTEGER NOT NULL) STRICT;
CREATE VIEW wake_usage AS
    SELECT started_at FROM duty_wake UNION ALL SELECT started_at FROM retired_wake;
