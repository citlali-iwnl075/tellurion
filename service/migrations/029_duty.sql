-- S236: duty model (team responder) server state, design in research/partner-dispatch.md §2b 1-5.
-- Only the service writes these tables; the main process polls triggers and calls the internal
-- /v1/internal/duty/* routes when it wakes the duty model.
CREATE TABLE duty_state (
    team_id TEXT PRIMARY KEY REFERENCES team(id) ON DELETE CASCADE,
    wait_until INTEGER,
    wait_set_at INTEGER NOT NULL DEFAULT 0,
    last_wake_id TEXT,
    last_wake_at INTEGER,
    updated_at INTEGER NOT NULL DEFAULT 0
) STRICT;

CREATE TABLE duty_wake (
    id TEXT PRIMARY KEY,
    team_id TEXT NOT NULL REFERENCES team(id) ON DELETE CASCADE,
    started_at INTEGER NOT NULL,
    actions INTEGER NOT NULL DEFAULT 0,
    result TEXT NOT NULL DEFAULT 'none'
) STRICT;
CREATE INDEX duty_wake_team ON duty_wake(team_id, started_at);

CREATE TABLE duty_action (
    id TEXT PRIMARY KEY,
    wake_id TEXT NOT NULL REFERENCES duty_wake(id) ON DELETE CASCADE,
    team_id TEXT NOT NULL REFERENCES team(id) ON DELETE CASCADE,
    kind TEXT NOT NULL CHECK (kind IN ('wake','reassign','notify_user','wait')),
    summary TEXT NOT NULL,
    created_at INTEGER NOT NULL
) STRICT;
CREATE INDEX duty_action_wake ON duty_action(wake_id);

CREATE TABLE duty_event (
    id TEXT PRIMARY KEY,
    team_id TEXT NOT NULL REFERENCES team(id) ON DELETE CASCADE,
    kind TEXT NOT NULL CHECK (kind IN ('limit_hit','reset_due','waiting_limited','auto_assign_failed')),
    channel_id TEXT,
    partner_id TEXT,
    item_id TEXT,
    note TEXT NOT NULL DEFAULT '',
    created_at INTEGER NOT NULL,
    consumed_at INTEGER
) STRICT;
CREATE INDEX duty_event_pending ON duty_event(team_id, consumed_at, created_at);
