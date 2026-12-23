-- Membership removal hides, but never deletes, an existing private thread.
CREATE TABLE hidden_member (
 team_id TEXT NOT NULL, partner_id TEXT NOT NULL, PRIMARY KEY(team_id,partner_id),
 FOREIGN KEY(team_id,partner_id) REFERENCES membership
) STRICT;
CREATE VIEW active_member AS SELECT team_id,partner_id FROM membership
 EXCEPT SELECT team_id,partner_id FROM hidden_member;
CREATE TABLE team_receipt (request_id TEXT PRIMARY KEY REFERENCES event(request_id), body TEXT NOT NULL) STRICT;
CREATE TABLE run_result (
 run_id TEXT PRIMARY KEY REFERENCES run, reply_id TEXT UNIQUE REFERENCES message,
 model TEXT, billing TEXT, input INTEGER, output INTEGER, cache_read INTEGER, completed_at INTEGER NOT NULL
) STRICT;
CREATE INDEX run_lane ON run(partner_id,status,message_id);
CREATE INDEX latest_lane ON event(channel_id,partner_id,seq) WHERE kind='activityChanged';
CREATE TABLE imported_answer (id TEXT PRIMARY KEY REFERENCES imported_card, reply TEXT) STRICT;
