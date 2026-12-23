import { useLayoutEffect, useRef, useState } from 'react';
import type { Channel, ImportTeam } from '../../../../../protocol/index';
import { useI18n } from '@/i18n';
import { serviceBridge } from '@/lib/service';
import { setTeamWorkspace, useTeams } from '@/lib/teams';
import { isLegacyTempFolder, teamFilePolicy, workspaceBridge, workspaceErrorKey } from '@/lib/workspace';
import './legacyFolderNotice.css';

function needsFolder(team: Channel) {
  return team.kind === 'team' && !!team.workspaceDir && isLegacyTempFolder(team.workspaceDir);
}

function settings(team: Channel) {
  return JSON.stringify([team.workspaceDir, teamFilePolicy(team), team.workspaceExtraDirs ?? []]);
}

export function LegacyFolderNotice({ team, label }: { team: Channel; label?: string }) {
  if (!needsFolder(team)) return null;
  return <FolderChoice key={team.teamId + ':' + settings(team)} team={team} label={label} />;
}

function FolderChoice({ team, label }: { team: Channel; label?: string }) {
  const { t } = useI18n();
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const active = useRef(false);
  useLayoutEffect(() => {
    active.current = true;
    return () => { active.current = false; };
  }, []);

  const choose = async () => {
    if (saving) return;
    setSaving(true);
    setError('');
    try {
      const picker = workspaceBridge();
      if (!picker?.pickTeamFolder) return setError('OFFLINE');
      const picked = await picker.pickTeamFolder(team.teamId, false);
      if (!active.current) return;
      if (!picked.ok) return setError(picked.code);
      const dir = picked.data;
      if (!dir || dir === team.workspaceDir) return;
      if (team.workspaceExtraDirs?.includes(dir)) return setError('WORKSPACE_DUPLICATE');

      // The user may have changed rooms or permissions while the system picker was open.
      const channels = await serviceBridge()?.channels();
      if (!active.current) return;
      if (!channels?.ok) return setError('OFFLINE');
      const latest = channels.data.items.find(c => c.kind === 'team' && c.teamId === team.teamId);
      if (!latest || settings(latest) !== settings(team)) return setError('WORKSPACE_RESELECT');
      const extra = latest.workspaceExtraDirs;
      const result = await setTeamWorkspace(team.teamId, crypto.randomUUID(), dir,
        teamFilePolicy(latest), extra?.length ? extra : undefined);
      if (!result.ok && active.current) setError(result.code);
    } catch {
      if (active.current) setError('OFFLINE');
    } finally {
      if (active.current) setSaving(false);
    }
  };

  return <div className="legacy-folder-notice">
    <div>
      {label && <strong>{label}</strong>}
      <span>{t('newTeam.legacyFolder')}</span>
      {teamFilePolicy(team) === 'auto-edit' && <small>{t('newTeam.policy')} · {t('newTeam.policyAuto')}</small>}
      {error && <span role="alert">{t(workspaceErrorKey(error))}</span>}
    </div>
    <button type="button" className="btn sm" disabled={saving} onClick={choose}>
      {t('newTeam.folderPick')}
    </button>
  </div>;
}

// Import receipts do not expose folders. Only request live channels on the completion screen.
export function ImportedFolderNotices({ imported }: { imported: ImportTeam[] }) {
  const { teams } = useTeams();
  const ids = new Set(imported.map(t => t.teamId));
  const pending = teams?.filter(team => ids.has(team.teamId) && needsFolder(team));
  if (!pending?.length) return null;
  const names = new Set<string>();
  const duplicate = new Set<string>();
  for (const team of pending) {
    if (names.has(team.name)) duplicate.add(team.name);
    names.add(team.name);
  }
  return <div className="legacy-folder-list" role="list">
    {pending.map(team => <div role="listitem" key={team.teamId}>
      <LegacyFolderNotice team={team} label={duplicate.has(team.name)
        ? team.name + ' #' + team.teamId.slice(-8) : team.name} />
    </div>)}
  </div>;
}
