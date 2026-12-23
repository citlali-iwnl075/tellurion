-- 021 (S147): per-team workspace folder and CLI file permission mode.
-- workspace_dir: absolute folder the team's partners may read/write (NULL = not set yet).
-- file_policy: 'ask' (every file edit and command asks) | 'auto-edit' (edits allowed, commands still ask).
ALTER TABLE team ADD COLUMN workspace_dir TEXT CHECK (workspace_dir IS NULL OR (length(workspace_dir) BETWEEN 1 AND 4096));
ALTER TABLE team ADD COLUMN file_policy TEXT NOT NULL DEFAULT 'ask' CHECK (file_policy IN ('ask', 'auto-edit'));
