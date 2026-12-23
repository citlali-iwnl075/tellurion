-- The billing window depends on dispatch, not enqueue or completion.
ALTER TABLE run_result ADD COLUMN started_at INTEGER;
-- Previous versions persisted busySince in the running snapshots. Recover it
-- once without scanning the full activity stream on every ledger refresh.
UPDATE run_result AS z SET started_at = history.started_at
FROM (
    SELECT e.entity_id AS run_id, min(json_extract(s.body, '$.busySince')) AS started_at
    FROM activity_snapshot s JOIN event e ON e.seq = s.seq
    WHERE e.kind = 'activityChanged' AND json_extract(s.body, '$.phase') = 'running'
    GROUP BY e.entity_id
) AS history
WHERE z.run_id = history.run_id;
