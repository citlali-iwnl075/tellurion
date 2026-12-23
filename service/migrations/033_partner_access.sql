-- S287. An absent preference means enabled, including on an existing profile.
-- Keep the identity, old memberships, author snapshots and cost records intact.
CREATE TABLE partner_access (
    partner_id TEXT PRIMARY KEY REFERENCES partner(id),
    state TEXT NOT NULL CHECK(state IN ('paused','removed'))
) STRICT;
CREATE INDEX partner_changes ON event(partner_id,seq) WHERE kind='partnersChanged';

CREATE VIEW available_partner AS
 SELECT p.id FROM partner p
 WHERE NOT EXISTS (SELECT 1 FROM partner_access a WHERE a.partner_id=p.id)
   AND NOT EXISTS (SELECT 1 FROM partner_setting s WHERE s.partner_id=p.id AND s.deleted=1);
DROP VIEW active_member;
CREATE VIEW active_member AS
 SELECT m.team_id,m.partner_id FROM membership m
 JOIN available_partner p ON p.id=m.partner_id
 WHERE NOT EXISTS (SELECT 1 FROM hidden_member h
                   WHERE h.team_id=m.team_id AND h.partner_id=m.partner_id);
