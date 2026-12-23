-- 023 (1b #20): which teammate edited which workspace file (collision warnings).
-- path is stored relative to the workspace root, '/' separated, NFC;
-- path_key is the lower-cased path used for comparisons on Windows.
CREATE TABLE file_edit (
  id TEXT PRIMARY KEY,
  channel_id TEXT NOT NULL,
  run_id TEXT NOT NULL,
  partner_id TEXT NOT NULL,
  path TEXT NOT NULL,
  path_key TEXT NOT NULL,
  edited_at INTEGER NOT NULL
);
CREATE INDEX file_edit_channel_path ON file_edit(channel_id, path_key, edited_at);
