-- 020 (S129): partner submissions parsed from the 【提交】 fence in team-channel replies.
-- Rows are append-only deliverables; the same (channel_id, title) gets the next version.
-- 001's asset/artifact/revision/submission tables stay untouched for future binary artifacts.
CREATE TABLE submission_report (
    id TEXT PRIMARY KEY,
    channel_id TEXT NOT NULL REFERENCES channel,
    partner_id TEXT NOT NULL REFERENCES partner,
    task_id TEXT REFERENCES task,
    title TEXT NOT NULL,
    summary TEXT NOT NULL,
    commit_ref TEXT,
    files_json TEXT,
    state TEXT NOT NULL DEFAULT 'submitted' CHECK(state IN ('submitted', 'accepted', 'returned')),
    version INTEGER NOT NULL CHECK(version > 0),
    source_message_id TEXT,
    review_note TEXT,
    reviewed_at INTEGER,
    created_at INTEGER NOT NULL,
    UNIQUE(channel_id, title, version)
) STRICT;

CREATE INDEX submission_report_channel ON submission_report(channel_id, created_at);
