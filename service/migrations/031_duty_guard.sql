-- S248: duty guard rails (中7 / 中9 / 中10).
-- 中7: every quota hold carries a version; an explicit wake may only release the exact
-- hold it observed when the wake started, and never before the reset time.
ALTER TABLE partner_limit ADD COLUMN version INTEGER NOT NULL DEFAULT 0;
UPDATE partner_limit SET version=1;
-- 中7: snapshot of partner_limit versions captured when this wake started.
ALTER TABLE duty_wake ADD COLUMN limit_snapshot TEXT;
-- 中10: close marker. Once a wake is ended (reported, expired or recovered after a restart)
-- it cannot run more actions or have its result rewritten.
ALTER TABLE duty_wake ADD COLUMN ended_at INTEGER;
UPDATE duty_wake SET ended_at=started_at WHERE ended_at IS NULL;
