-- S57 quote replies: optional pointer to the quoted message in the same channel.
ALTER TABLE message ADD COLUMN reply_to TEXT;
CREATE INDEX idx_message_reply_to ON message(reply_to) WHERE reply_to IS NOT NULL;
