-- S247: goal flow guard rails (高1/高3/高4).
-- 高3: review pass must match the revision that was sent for review.
ALTER TABLE task ADD COLUMN review_base_updated_at INTEGER;
-- 高1: minimum back-off before the same item is sent out for review again.
ALTER TABLE task ADD COLUMN retry_after INTEGER;

-- 高4: 自动分配由 goal_flow::tick_tx 只在「已设目标标题且 autopilot=1」时执行；
-- 升级前的旧频道没有 goal_title，旧任务不会自己开工（不改已提交的 028 默认值）。

-- 高3: in-flight reviews from before the upgrade snapshot their current revision.
UPDATE task SET review_base_updated_at=updated_at
 WHERE review_state='reviewing' AND review_run_id IS NOT NULL;
