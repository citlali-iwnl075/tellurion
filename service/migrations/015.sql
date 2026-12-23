-- 015: round summary: who/when/where + read state + range, and summary marking on messages/runs.

ALTER TABLE round_summary ADD COLUMN created_at INTEGER NOT NULL DEFAULT 0;
ALTER TABLE round_summary ADD COLUMN author_partner_id TEXT;
ALTER TABLE round_summary ADD COLUMN message_id TEXT;
ALTER TABLE round_summary ADD COLUMN read_at INTEGER;
ALTER TABLE round_summary ADD COLUMN range_start_seq INTEGER NOT NULL DEFAULT 0;
ALTER TABLE round_summary ADD COLUMN range_end_seq INTEGER NOT NULL DEFAULT 0;

CREATE INDEX round_summary_unread ON round_summary(channel_id, read_at);

-- A message is a message: normal / summary_request (the "请某某总结" trigger line) / summary (the partner's reply).
ALTER TABLE message ADD COLUMN kind TEXT NOT NULL DEFAULT 'text';

-- A run is either a normal reply to a message or a summary job.
ALTER TABLE run ADD COLUMN kind TEXT NOT NULL DEFAULT 'reply';

-- Pending summary job: records the round/range chosen at request time, so completion can write
-- round_summary even if more messages arrived while the partner was writing (dispatch is async).
CREATE TABLE summary_job (
  run_id TEXT PRIMARY KEY REFERENCES run(id),
  channel_id TEXT NOT NULL REFERENCES channel,
  round_id TEXT NOT NULL,
  version INTEGER NOT NULL,
  author_partner_id TEXT NOT NULL,
  range_start_seq INTEGER NOT NULL,
  range_end_seq INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  outcome TEXT NOT NULL DEFAULT ''
) STRICT;

CREATE INDEX summary_job_channel ON summary_job(channel_id, outcome);
