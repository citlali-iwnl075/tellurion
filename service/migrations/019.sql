-- 019: 伙伴提问的选项与来源 (S126). `options` holds a JSON array of the 2-6 option strings
-- carried by the reply's 【提问】 fence (NULL for free-form questions and old rows);
-- `source_message_id` points at the partner reply that carried the fence (NULL for old rows).
ALTER TABLE question ADD COLUMN options TEXT;
ALTER TABLE question ADD COLUMN source_message_id TEXT;
