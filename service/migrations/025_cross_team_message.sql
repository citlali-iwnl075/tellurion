-- S216 (#123 B2): cross-team messages (design research/cross-team-message.md §2.4).
-- One row per `message.kind = 'cross_team'` message. The message itself stays in `message`
-- (unchanged columns); this table keeps the snapshots taken at send time (team / partner
-- display names), the wake target and the chain/hop numbers used for the loop guard and the
-- sliding-window rate limits. All columns are written once and never updated.
CREATE TABLE cross_team_message (
    message_id TEXT PRIMARY KEY,
    source_run_id TEXT,
    source_channel_id TEXT NOT NULL,
    source_team_id TEXT NOT NULL,
    source_team_name TEXT NOT NULL,
    source_partner_id TEXT NOT NULL,
    source_partner_name TEXT NOT NULL,
    target_team_id TEXT NOT NULL,
    target_channel_id TEXT NOT NULL,
    target_partner_id TEXT,
    chain_id TEXT NOT NULL,
    hop INTEGER NOT NULL,
    created_at INTEGER NOT NULL
);
CREATE INDEX idx_cross_team_pair ON cross_team_message(source_team_id, target_team_id, created_at);
CREATE INDEX idx_cross_team_source ON cross_team_message(source_team_id, created_at);
CREATE INDEX idx_cross_team_run ON cross_team_message(source_run_id);
CREATE INDEX idx_cross_team_chain ON cross_team_message(chain_id);
