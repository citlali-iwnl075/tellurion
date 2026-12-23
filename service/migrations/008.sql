CREATE TABLE memory_version (
    team_id TEXT NOT NULL REFERENCES team(id),
    partner_id TEXT NOT NULL REFERENCES partner(id),
    version INTEGER NOT NULL CHECK(version > 0),
    forgotten_at INTEGER NOT NULL,
    PRIMARY KEY (team_id, partner_id)
) STRICT;

CREATE TABLE memory_cutoff (
    channel_id TEXT NOT NULL REFERENCES channel(id),
    partner_id TEXT NOT NULL REFERENCES partner(id),
    channel_seq INTEGER NOT NULL CHECK(channel_seq >= 0),
    PRIMARY KEY (channel_id, partner_id)
) STRICT;

CREATE TABLE forget_receipt (
    request_id TEXT PRIMARY KEY REFERENCES event(request_id),
    body TEXT NOT NULL
) STRICT;
