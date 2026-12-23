-- S79 board actions: editable task metadata lives on task itself; imported_task stays untouched.
ALTER TABLE task ADD COLUMN description TEXT;
ALTER TABLE task ADD COLUMN blocked_by TEXT NOT NULL DEFAULT '[]';
ALTER TABLE task ADD COLUMN owner_id TEXT REFERENCES partner;
ALTER TABLE task ADD COLUMN created_at INTEGER NOT NULL DEFAULT 0;
ALTER TABLE task ADD COLUMN updated_at INTEGER NOT NULL DEFAULT 0;
UPDATE task SET
    description=(SELECT i.description FROM imported_task i WHERE i.task_id=task.id),
    blocked_by=(SELECT i.blocked_by FROM imported_task i WHERE i.task_id=task.id),
    owner_id=(SELECT i.owner_id FROM imported_task i WHERE i.task_id=task.id),
    created_at=COALESCE((SELECT i.created_at FROM imported_task i WHERE i.task_id=task.id),0),
    updated_at=COALESCE((SELECT i.updated_at FROM imported_task i WHERE i.task_id=task.id),0)
WHERE id IN (SELECT task_id FROM imported_task);
