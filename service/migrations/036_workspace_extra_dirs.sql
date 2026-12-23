-- Explicit desktop choices belong to one team, never to a partner or an import.
ALTER TABLE team ADD COLUMN workspace_extra_dirs TEXT NOT NULL DEFAULT '[]'
    CHECK (json_valid(workspace_extra_dirs)
        AND json_type(workspace_extra_dirs) = 'array'
        AND json_array_length(workspace_extra_dirs) <= 8);
