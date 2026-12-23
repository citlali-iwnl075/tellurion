-- Historical data has no executable authority. Preserve old state separately.
CREATE UNIQUE INDEX one_direct_thread ON channel(team_id,partner_id) WHERE kind='direct';
CREATE TABLE imported_task (
    task_id TEXT PRIMARY KEY REFERENCES task, description TEXT, owner_id TEXT REFERENCES partner,
    blocked_by TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
) STRICT;
CREATE TABLE imported_card (
    id TEXT PRIMARY KEY, channel_id TEXT NOT NULL REFERENCES channel, partner_id TEXT REFERENCES partner,
    kind TEXT NOT NULL CHECK(kind IN ('ask','summary','todo')), body TEXT NOT NULL,
    state TEXT NOT NULL, created_at INTEGER NOT NULL
) STRICT;
CREATE TABLE imported_mail (
    id TEXT PRIMARY KEY, team_id TEXT NOT NULL REFERENCES team,
    sender_id TEXT REFERENCES partner, recipient_id TEXT REFERENCES partner,
    body TEXT NOT NULL, delivery_kind TEXT, created_at INTEGER NOT NULL
) STRICT;
CREATE INDEX imported_mail_by_team ON imported_mail(team_id,created_at);
CREATE INDEX imported_card_by_channel ON imported_card(channel_id,created_at);
CREATE TABLE import_receipt (
    request_id TEXT PRIMARY KEY REFERENCES import_batch, fingerprint BLOB NOT NULL,
    result_json TEXT NOT NULL
) STRICT;
