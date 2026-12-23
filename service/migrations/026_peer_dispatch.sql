-- 026 (S223): partner dispatch D1 (research/partner-dispatch.md §1.1/§2/§3).
-- peer_chain  : one row per chain (a user message, a cron wakeup or a cross-team wakeup);
--               `rounds` counts every partner run started in the chain (initial runs, dispatch
--               runs and report runs), capped at CHAIN_LIMIT_ROUNDS (12).
-- peer_dispatch: one row per run woken by a peer dispatch (`kind='dispatch'`) or by the
--               automatic report (`kind='report'`); `reported_at` records that the automatic
--               report step for the source run already ran, so it never fires twice.
-- peer_send   : every successful send_message call made by a run (per-run cap 4, and used to
--               check whether the dispatched partner already replied to the dispatcher).
ALTER TABLE run ADD COLUMN chain_id TEXT;
ALTER TABLE message ADD COLUMN peer_to TEXT;
ALTER TABLE message ADD COLUMN peer_chain_id TEXT;
ALTER TABLE message ADD COLUMN peer_report_to TEXT;

CREATE TABLE peer_chain (
    id TEXT PRIMARY KEY,
    channel_id TEXT NOT NULL,
    rounds INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    ended_at INTEGER,
    end_reason TEXT CHECK (end_reason IN ('limit', 'stopped'))
);
CREATE INDEX idx_peer_chain_channel ON peer_chain(channel_id);

CREATE TABLE peer_dispatch (
    run_id TEXT PRIMARY KEY,
    message_id TEXT NOT NULL,
    from_partner_id TEXT NOT NULL,
    to_partner_id TEXT NOT NULL,
    chain_id TEXT NOT NULL,
    depth INTEGER NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('dispatch', 'report')),
    reported_at INTEGER,
    created_at INTEGER NOT NULL
);
CREATE INDEX idx_peer_dispatch_chain ON peer_dispatch(chain_id);
CREATE INDEX idx_peer_dispatch_message ON peer_dispatch(message_id);
CREATE INDEX idx_peer_dispatch_pair ON peer_dispatch(from_partner_id, to_partner_id, created_at);
CREATE INDEX idx_peer_dispatch_created ON peer_dispatch(created_at);

CREATE TABLE peer_send (
    run_id TEXT NOT NULL,
    message_id TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (run_id, message_id)
);
