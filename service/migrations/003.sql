-- Preserve existing IDs, including 'direct' in old demo profiles.
INSERT INTO channel(id,team_id,kind,partner_id,name)
SELECT 'dm-' || lower(hex(randomblob(16))),m.team_id,'direct',m.partner_id,p.name
FROM membership m JOIN partner p ON p.id=m.partner_id
WHERE NOT EXISTS (
    SELECT 1 FROM channel c WHERE c.kind='direct' AND c.team_id=m.team_id AND c.partner_id=m.partner_id
);

CREATE INDEX run_pending ON run(status,message_id);
CREATE TABLE activity_snapshot (
    seq INTEGER PRIMARY KEY REFERENCES event,
    channel_id TEXT NOT NULL REFERENCES channel,
    body TEXT NOT NULL
) STRICT;
CREATE INDEX latest_activity ON activity_snapshot(channel_id,seq);
