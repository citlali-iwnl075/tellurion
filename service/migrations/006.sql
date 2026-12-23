-- One custom API partner setting per partner row. The partner row keeps the
-- ID, name, avatar and default model/effort; this table keeps the API brand,
-- normalized base URL, offered model/effort lists, revision and soft-delete
-- marker. No secret material is stored here.
CREATE TABLE partner_setting (
    partner_id TEXT PRIMARY KEY REFERENCES partner(id),
    brand TEXT NOT NULL,
    base_url TEXT NOT NULL,
    models TEXT NOT NULL,
    efforts TEXT NOT NULL,
    revision INTEGER NOT NULL CHECK(revision > 0),
    deleted INTEGER NOT NULL DEFAULT 0 CHECK(deleted IN (0, 1))
) STRICT;
CREATE TABLE partner_receipt (
    request_id TEXT PRIMARY KEY REFERENCES event(request_id),
    body TEXT NOT NULL
) STRICT;
