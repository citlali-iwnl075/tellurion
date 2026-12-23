-- Legacy and imported history has no reliable actor or transition times.
ALTER TABLE task ADD COLUMN created_by TEXT;
ALTER TABLE task ADD COLUMN batch_id TEXT;
ALTER TABLE task ADD COLUMN started_at INTEGER;
ALTER TABLE task ADD COLUMN completed_at INTEGER;
CREATE INDEX task_batch ON task(channel_id, batch_id);

-- All writers use the same revision clock, including goal automation and review.
-- Match collaboration_reads::canonical_status for migrated aliases.
CREATE TRIGGER task_progress_times AFTER UPDATE OF status ON task
WHEN NEW.status <> OLD.status
BEGIN
    UPDATE task SET
        started_at = CASE
            WHEN lower(trim(NEW.status)) IN ('in_progress','doing','running','claimed','active')
             AND lower(trim(OLD.status)) NOT IN ('in_progress','doing','running','claimed','active')
            THEN coalesce(OLD.started_at, NEW.updated_at)
            ELSE OLD.started_at END,
        completed_at = CASE
            WHEN lower(trim(NEW.status)) NOT IN ('completed','done','complete','closed','resolved') THEN NULL
            WHEN lower(trim(OLD.status)) IN ('completed','done','complete','closed','resolved') THEN OLD.completed_at
            ELSE NEW.updated_at END
    WHERE id = NEW.id;
END;
