import { useEffect, useState } from 'react';
import { useI18n } from '@/i18n';
import { useAllPartners } from '@/lib/customPartners';
import { openSettingsSection } from '@/lib/settingsNav';
import { skillsBridge } from '@/lib/skills';
import { createTeam, openTeam } from '@/lib/teams';
import type { PendingProposal } from '../../../shared/appTools/tool';
import { NewTeamDialog } from './NewTeamDialog';
import { SaveSkillDialog } from './SaveSkillDialog';

// Skill drafts, new teams and settings changes a partner proposed (S262, S418). Nothing happens
// until the user acts here. The notification carries no content. Read only via main-window IPC, including after a reload.
export function SkillDraftNotice() {
  const { t } = useI18n();
  const partners = useAllPartners();
  const bridge = skillsBridge();
  const [proposal, setProposal] = useState<PendingProposal | null>(null);
  const [creating, setCreating] = useState(false);
  const [editing, setEditing] = useState(false);
  const [error, setError] = useState(false);

  useEffect(() => {
    if (!bridge?.pendingDraft || !bridge.dismissDraft || !bridge.onDraftChanged) return;
    const read = bridge.pendingDraft;
    let seq = 0;
    const refresh = async () => {
      const current = ++seq;
      const result = await read().catch(() => null);
      if (current === seq && result?.ok) {
        setProposal(result.data);
        setError(false);
      }
    };
    const unsubscribe = bridge.onDraftChanged(() => void refresh());
    void refresh();
    return () => { ++seq; unsubscribe(); };
  }, [bridge]);

  if (!proposal) return null;
  const dismiss = async () => {
    const id = proposal.id;
    setEditing(false);
    const result = await bridge?.dismissDraft?.(id).catch(() => null);
    if (result?.ok) setProposal(current => current?.id === id ? null : current);
    else setError(true);
  };
  const partner = partners.find(p => p.id === proposal.partnerId)?.nickname ?? proposal.partnerId;
  const title = proposal.kind === 'skill' ? t('skills.proposed', { partner, name: proposal.draft.name })
    : proposal.kind === 'conversation' ? t('proposal.conversation', { partner, name: proposal.title })
    : proposal.kind === 'team' ? t('proposal.team', { partner, name: proposal.team.name })
      : t('proposal.settings', { partner, name: proposal.note });
  const open = async () => {
    if (proposal.kind === 'conversation') {
      // Like a fresh one-partner chat from Home. Reuse the proposal UUID
      // for idempotent retries; no history, auto-send or folder override.
      if (creating) return;
      setCreating(true);
      setError(false);
      try {
        const result = await createTeam(proposal.id, proposal.title, [proposal.partnerId], null);
        if (!result.ok) return setError(true);
        await dismiss();
        openTeam(result.data.team.id);
      } catch { setError(true); }
      finally { setCreating(false); }
      return;
    }
    if (proposal.kind !== 'settings') return setEditing(true);
    openSettingsSection(proposal.page);
    void dismiss();
  };
  if (editing && proposal.kind === 'skill') {
    return <SaveSkillDialog key={proposal.id} text={proposal.draft.content} initial={proposal.draft} onClose={dismiss} />;
  }
  if (editing && proposal.kind === 'team') {
    return <NewTeamDialog key={proposal.id} initial={proposal.team} onClose={() => setEditing(false)}
      onCreated={team => { void dismiss(); openTeam(team.id); }} />;
  }
  return (
    <aside className="rb-wrap" aria-label={title}>
      <div className="rb-card rb-session">
        <span className="rb-title" role="status" title={title}>{title}</span>
        <button className="btn sm" type="button" disabled={creating} onClick={open}>{t(proposal.kind === 'conversation' ? 'proposal.openConversation' : proposal.kind === 'skill' ? 'skills.reviewDraft' : proposal.kind === 'team' ? 'proposal.viewTeam' : 'proposal.openSettings')}</button>
        <button className="btn sm" type="button" disabled={creating} onClick={dismiss}>{t('skills.discardDraft')}</button>
      </div>
      {error && <span role="alert">{t('skills.draftError')}</span>}
    </aside>
  );
}
