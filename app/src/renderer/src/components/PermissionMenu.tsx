import { useEffect, useId, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useI18n } from '@/i18n';
import { serviceBridge, withRetry } from '@/lib/service';
import { teamDisplayName, teamsChanged } from '@/lib/teams';
import type { Partner } from '@/mock/data';
import type { Channel, TeamMember } from '../../../../../protocol/index';
import { isPermission, permissionFor, permissionModes, workspaceAgent, type Duration, type PermissionChoice } from '../../../shared/memberPermission';
import { isApiToolPartner } from '../../../shared/toolDelivery/types';
import { CommandHistory } from './CommandAccess';
import { PartnerBadge } from './Partner';

type Props = { team: Channel; partners: Partner[]; only?: string };

function MemberRow({ team, member, partner, now }: { team: Channel; member: TeamMember; partner: Partner; now: number }) {
  const { t } = useI18n();
  const name = teamDisplayName(team, partner);
  const mode = permissionFor(team, member, now);
  const current = !isPermission(member.permission) ? 'inherit' : mode;
  const [choice, select] = useState<PermissionChoice>(current);
  const [duration, setDuration] = useState<Duration>('hour');
  const [status, setStatus] = useState<'idle'|'saving'|'failed'|'done'>('idle');
  const busy = status === 'saving';
  const save = async () => {
    const api = serviceBridge();
    if (!api?.setMemberPermission || team.revision == null) { setStatus('failed'); return; }
    const request = crypto.randomUUID();
    setStatus('saving');
    try {
      const result = await withRetry(() => api.setMemberPermission!(
        team.teamId, request, partner.id, choice, choice === 'full-auto' ? duration : 'none', team.revision!,
      ));
      setStatus(result.ok ? 'done' : 'failed');
      teamsChanged();
    } catch { setStatus('failed'); }
  };
  return <section className="permission-row">
    <div className="permission-identity">
      <PartnerBadge partner={partner} />
      <strong>{name}</strong>
      <span>{t('memberPerm.now', { mode: t(`memberPerm.${mode}`) })}</span>
      {mode === 'full-auto' && <small>{member.permissionUntil
        ? t('memberPerm.until', { time: new Date(member.permissionUntil).toLocaleString() }) : t('memberPerm.always')}</small>}
    </div>
    <div className="permission-controls">
      <select aria-label={name} value={choice} disabled={busy} onChange={e => {
        select(e.target.value as PermissionChoice); setDuration('hour'); setStatus('idle');
      }}>
        <option value="inherit">{t('memberPerm.inherit')}</option>
        {permissionModes.map(m => <option key={m} value={m}>{t(`memberPerm.${m}`)}</option>)}
      </select>
      {choice === 'full-auto' && <select aria-label={t('memberPerm.duration')} value={duration} disabled={busy}
        onChange={e => {setDuration(e.target.value as Duration); setStatus('idle');}}>
        {(['hour','today','always'] as const).map(d => <option key={d} value={d}>{t(`memberPerm.${d}`)}</option>)}
      </select>}
      <button type="button" className="btn primary sm" disabled={busy || (choice === current && choice !== 'full-auto')}
        onClick={() => void save()}>{t('memberPerm.save')}</button>
    </div>
    {isApiToolPartner(partner.id) ? <p>{t('memberPerm.api')}</p>
      : choice === 'full-auto' && <p>{t('memberPerm.limit')}</p>}
    {status === 'failed' && <p role="alert">{t('memberPerm.failed')}</p>}
    {status === 'done' && <span role="status">{t('memberPerm.done')}</span>}
  </section>;
}

export function PermissionMenu({ team, partners, only }: Props) {
  const { t } = useI18n();
  const title = useId();
  const ref = useRef<HTMLDialogElement>(null);
  const [open, setOpen] = useState(false);
  const [now, setNow] = useState(Date.now);
  const rows = (team.members ?? []).flatMap(member => {
    const partner = partners.find(p => p.id === member.partnerId);
    return partner && workspaceAgent(partner.id) && (!only || only === partner.id) ? [{ member, partner }] : [];
  });
  const chatOnly = partners.filter(p => (!only || only === p.id) && !workspaceAgent(p.id) &&
    team.members?.some(m => m.partnerId === p.id));
  const deadline = Math.min(...rows.map(r => r.member.permissionUntil ?? Infinity).filter(time => time > now));
  useEffect(() => {
    if (!Number.isFinite(deadline)) return;
    const id = setTimeout(() => setNow(Date.now()), Math.min(60000, Math.max(1, deadline - Date.now())));
    return () => clearTimeout(id);
  }, [deadline, now]);
  useEffect(() => {
    const dialog = ref.current;
    if (!open || !dialog || dialog.open) return;
    if (dialog.showModal) dialog.showModal();
    else dialog.setAttribute('open','');
  }, [open]);
  if (only && !workspaceAgent(only)) return <small className="permission-info">{t('memberPerm.chatOnly')}</small>;
  const modes = new Set(rows.map(r => permissionFor(team, r.member, now)));
  const label = modes.size === 1 ? t(`memberPerm.${[...modes][0]}`) : t('memberPerm.mixed');
  const entryLabel = team.workspaceDir && rows.length ? t('memberPerm.entry', { mode: label }) : t('memberPerm.title');
  return <>
    <button type="button" className="btn ghost sm permission-entry" aria-haspopup="dialog" title={entryLabel}
      onClick={() => { setNow(Date.now()); setOpen(true); }}>
      {entryLabel}
    </button>
    {open && createPortal(<dialog ref={ref} className="permission-panel" aria-labelledby={title}
      onClose={() => setOpen(false)} onCancel={() => setOpen(false)}>
      <header><h2 id={title}>{t('memberPerm.title')}</h2>
        <button type="button" className="btn ghost sm" onClick={() => setOpen(false)}>{t('memberPerm.close')}</button>
      </header>
      <div className="permission-team">{team.name}</div>
      {chatOnly.map(p => <p key={p.id}><strong>{teamDisplayName(team,p)}</strong> · {t('memberPerm.chatOnly')}</p>)}
      {!rows.length ? (!chatOnly.length && <p>{t('memberPerm.unsupported')}</p>) : !team.workspaceDir ? <p>{t('memberPerm.noFolder')}</p> :
        rows.map(({member, partner}) => <MemberRow key={JSON.stringify([team.id, partner.id, member.permission, member.permissionUntil, permissionFor(team,member,now)])}
          team={team} member={member} partner={partner} now={now} />)}
      <CommandHistory team={team} partners={partners} />
    </dialog>, document.body)}
  </>;
}
