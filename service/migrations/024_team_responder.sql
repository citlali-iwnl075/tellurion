-- 024 (S159): per-team responder model for progress questions and summaries.
-- responder: 'auto' (default) | 'off' | 'deepseek' | 'claude' | 'codex' | 'gemini'
ALTER TABLE team ADD COLUMN responder TEXT NOT NULL DEFAULT 'auto' CHECK (responder IN ('auto', 'off', 'deepseek', 'claude', 'codex', 'gemini'));

-- S159: one row per POST /v1/channels/{c}/summaries/responder request.
-- Keeps the response so a replay with the same requestId returns the same round/version/prompt.
CREATE TABLE responder_summary (
    request_id TEXT PRIMARY KEY,
    channel_id TEXT NOT NULL,
    round_id TEXT NOT NULL,
    version INTEGER NOT NULL,
    range_start_seq INTEGER NOT NULL,
    range_end_seq INTEGER NOT NULL,
    request_message_id TEXT NOT NULL,
    created_at INTEGER NOT NULL
);
