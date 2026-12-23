-- S228: quota-exhausted partner holds, and peer actor for task updates.
CREATE TABLE partner_limit (
    partner_id TEXT PRIMARY KEY REFERENCES partner,
    limited_until INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
) STRICT;

ALTER TABLE task ADD COLUMN updated_by TEXT;
