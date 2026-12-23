-- 022 (S160a #16): an interrupted run keeps the reply text it had already produced.
-- interrupted=1 marks a reply message that was cut short by the user: it is a normal
-- text reply that ended early, neither a failure nor a completed answer.
ALTER TABLE message ADD COLUMN interrupted INTEGER NOT NULL DEFAULT 0;
