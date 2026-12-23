-- S14 device pairing: active binding metadata, key/fingerprint lookups and audit.
-- Existing pairing rows stay; new bindings always fill paired_at and fingerprint.
ALTER TABLE pairing ADD COLUMN paired_at INTEGER;
ALTER TABLE pairing ADD COLUMN fingerprint TEXT;
CREATE UNIQUE INDEX pairing_public_key ON pairing(public_key);
CREATE UNIQUE INDEX pairing_fingerprint ON pairing(fingerprint) WHERE fingerprint IS NOT NULL;
CREATE INDEX remote_session_device_open ON remote_session(device_id, ended_at);
CREATE INDEX grant_session_open ON "grant"(session_id, ended_at);
