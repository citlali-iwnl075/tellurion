-- S97: why a summary job ended without a summary.
-- Empty for pending/completed rows; stable reason codes otherwise:
--   provider_failed            dispatch reported phase=failed
--   interrupted                dispatch reported phase=interrupted, or queued/running interrupted across a restart
--   partner_removed_from_team  the chosen partner was removed by PatchTeam while summarizing
--   partner_forgotten          the chosen partner was forgotten while summarizing
ALTER TABLE summary_job ADD COLUMN failure_reason TEXT NOT NULL DEFAULT '';
