-- Absence means inherit the existing team setting. A decision applies to one
-- member of one team, never to a provider globally or a future workspace.
ALTER TABLE membership ADD COLUMN permission TEXT
  CHECK (permission IS NULL OR permission IN ('ask','auto-edit','full-auto'));
ALTER TABLE membership ADD COLUMN permission_until INTEGER
  CHECK (permission_until IS NULL OR (permission IS 'full-auto' AND permission_until > 0));

CREATE TRIGGER reset_member_permission AFTER INSERT ON hidden_member
BEGIN
  UPDATE membership SET permission='ask',permission_until=NULL
    WHERE team_id=NEW.team_id AND partner_id=NEW.partner_id AND permission IS NOT NULL;
END;
CREATE TRIGGER reset_workspace_permission AFTER UPDATE OF workspace_dir ON team
WHEN OLD.workspace_dir IS NOT NEW.workspace_dir
BEGIN
  UPDATE membership SET permission='ask',permission_until=NULL
    WHERE team_id=NEW.id AND permission IS NOT NULL;
END;
CREATE TRIGGER reset_removed_permission AFTER INSERT ON partner_access
WHEN NEW.state='removed'
BEGIN
  UPDATE membership SET permission='ask',permission_until=NULL
    WHERE partner_id=NEW.partner_id AND permission IS NOT NULL;
END;
CREATE TRIGGER reset_paused_removed_permission AFTER UPDATE OF state ON partner_access
WHEN NEW.state='removed'
BEGIN
  UPDATE membership SET permission='ask',permission_until=NULL
    WHERE partner_id=NEW.partner_id AND permission IS NOT NULL;
END;
