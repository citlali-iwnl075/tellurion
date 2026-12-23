-- A destination change starts a new history even on A -> B -> A.
-- Keep pre-upgrade custom replies visible, but never infer their destination.
ALTER TABLE partner_setting ADD COLUMN endpoint_version INTEGER NOT NULL DEFAULT 1;
ALTER TABLE run_result ADD COLUMN endpoint_version INTEGER;
ALTER TABLE run_result ADD COLUMN provider TEXT;
UPDATE run_result SET provider=(SELECT avatar FROM message WHERE id=run_result.reply_id)
WHERE run_id IN (SELECT r.id FROM run r JOIN partner_setting s ON s.partner_id=r.partner_id);
