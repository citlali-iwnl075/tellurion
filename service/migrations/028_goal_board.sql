-- S231: goal board (research/goal-board.md §1-§3, §5).
-- task: tree (parent_id, position), checklist JSON, review workflow, auto-assign bookkeeping.
ALTER TABLE task ADD COLUMN parent_id TEXT;
ALTER TABLE task ADD COLUMN position INTEGER NOT NULL DEFAULT 0;
ALTER TABLE task ADD COLUMN checklist TEXT;
ALTER TABLE task ADD COLUMN needs_review INTEGER NOT NULL DEFAULT 1;
ALTER TABLE task ADD COLUMN review_state TEXT NOT NULL DEFAULT 'none';
ALTER TABLE task ADD COLUMN reviewer_id TEXT;
ALTER TABLE task ADD COLUMN review_round INTEGER NOT NULL DEFAULT 0;
ALTER TABLE task ADD COLUMN review_note TEXT;
ALTER TABLE task ADD COLUMN submission_note TEXT;
ALTER TABLE task ADD COLUMN assign_run_id TEXT;
ALTER TABLE task ADD COLUMN review_run_id TEXT;
ALTER TABLE task ADD COLUMN fail_streak INTEGER NOT NULL DEFAULT 0;
ALTER TABLE task ADD COLUMN auto_hold INTEGER NOT NULL DEFAULT 0;

-- channel: goal title + autopilot switch (team channels; default on).
ALTER TABLE channel ADD COLUMN goal_title TEXT;
ALTER TABLE channel ADD COLUMN autopilot INTEGER NOT NULL DEFAULT 1;

-- question: card kind + JSON payload (e.g. task_change proposal).
ALTER TABLE question ADD COLUMN kind TEXT NOT NULL DEFAULT 'question';
ALTER TABLE question ADD COLUMN payload TEXT;
