import { useEffect, useRef, useState } from 'react';
import { useI18n } from '@/i18n';
import type { Partner, QuotaWindow } from '@/mock/data';
import type { Channel } from '../../../../../protocol/index';
import { usePulse } from '@/lib/host';
import { quotaWindowsOf } from '@/lib/partnerSettings';
import { teamMembers } from '@/lib/teams';
import { TeamCover } from './HomeSidebar';
import { readPins, TeamRowMenu, togglePin } from './TeamRowMenu';
import { PartnerBadge } from './Partner';
import { MeteredLabel } from './MeteredLabel';
import { TeamResources } from './TeamResources';

const PREF = 'tellurion.teamListCollapsed';
export function useTeamList(tablet: boolean, phone: boolean) {
  const [collapsed, setCollapsed] = useState(() => {
    try { return localStorage.getItem(PREF) === '1'; } catch { return false; }
  });
  const [overlay, setOverlay] = useState(false);
  useEffect(() => { if (!tablet || phone) setOverlay(false); }, [tablet, phone]);
  const open = !phone && (tablet ? overlay : !collapsed);
  const change = (show: boolean) => {
    if (tablet) return setOverlay(show);
    setCollapsed(!show);
    try { localStorage.setItem(PREF, show ? '0' : '1'); } catch { /* Session only. */ }
  };
  return { open, change };
}

// The local service reserves home for the seed team. Only Housemates imports
// use the stable hm-<64 hex> namespace. Never infer provenance from the name.
export function teamTags(teams: Channel[], t: ReturnType<typeof useI18n>['t']) {
  const tags = new Map<string, string>();
  const groups = new Map<string, Channel[]>();
  for (const team of teams) {
    const name = team.name.trim().normalize('NFC');
    if (!groups.has(name)) groups.set(name, []);
    groups.get(name)!.push(team);
  }
  for (const group of groups.values()) {
    if (group.length < 2) continue;
    const counts = new Map<string, number>();
    for (const team of group.sort((a, b) => a.id.localeCompare(b.id))) {
      const label = t(team.teamId === 'home' ? 'team.listSeed'
        : /^hm-[a-f0-9]{64}$/.test(team.teamId) ? 'team.listImported' : 'team.listLocal');
      const n = (counts.get(label) ?? 0) + 1;
      counts.set(label, n);
      tags.set(team.id, n === 1 ? label : label + ' ' + n);
    }
  }
  return tags;
}

function WindowUsage({ quota, label, short }: { quota: QuotaWindow; label: string; short: string }) {
  const { t } = useI18n();
  const used = quota.staleMinutes === undefined ? quota.usedPercent : null;
  const title = used !== null ? t('team.quotaUsed', { window: label, percent: used })
    : t(quota.staleMinutes !== undefined ? 'team.quotaStale' : 'team.quotaNoData', { window: label });
  return <span className="tl-used" title={title} aria-label={title} data-low={used !== null && used >= 90}>
    <span>{short}</span><b>{used !== null ? used + '%' : '—'}</b>
  </span>;
}

function TeamListQuotas({ partners }: { partners: Partner[] }) {
  const { t } = useI18n();
  const pulse = usePulse();
  const now = Date.now();
  if (!partners.length) return null;
  return <section className="tl-quotas" aria-label={t('home.quota')}>
    <h3>{t('home.quota')}</h3>
    <ul>
      {partners.map(p => {
        const pair = quotaWindowsOf(p.id, p.quota, pulse?.quota ?? [], now);
        return <li key={p.id} data-partner-id={p.id}>
          <PartnerBadge partner={p} size="md" />
          <bdi title={p.nickname}>{p.nickname}</bdi>
          {p.quota.kind === 'metered' ? <span className="tl-metered"><MeteredLabel provider={p.provider} /></span> : <>
            <WindowUsage quota={pair.h5} label={t('team.quotaH5')} short="5h" />
            <WindowUsage quota={pair.week} label={t('team.quotaWeek')} short={t('team.weekShort')} />
          </>}
        </li>;
      })}
    </ul>
  </section>;
}

interface Props {
  teams: Channel[];
  active: string;
  tags: Map<string, string>;
  partners: Partner[];
  tablet: boolean;
  close: () => void;
  select: (id: string) => void;
  create: () => void;
  edit: (team: Channel) => void;
}

export function TeamList({ teams, active, tags, partners, tablet, close, select, create, edit }: Props) {
  const { t } = useI18n();
  const panel = useRef<HTMLDialogElement>(null);
  const chosen = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    const dialog = panel.current;
    if (tablet && dialog && !dialog.open) dialog.showModal?.();
    return () => { if (dialog?.open) dialog.close?.(); };
  }, [tablet]);
  useEffect(() => {
    // Keep the channel's independent search/quote scroll position intact.
    const button = chosen.current;
    const list = button?.closest('ul');
    if (!button || !list) return;
    const row = button.getBoundingClientRect();
    const area = list.getBoundingClientRect();
    if (row.top < area.top) list.scrollTop += row.top - area.top;
    else if (row.bottom > area.bottom) list.scrollTop += row.bottom - area.bottom;
  }, [active, tablet]);
  const [pins, setPins] = useState(readPins);
  const rank = (team: Channel) => { const i = pins.indexOf(team.teamId); return i < 0 ? pins.length : i; };
  const ordered = [...teams].sort((a, b) => rank(a) - rank(b));
  const list = <aside className="tl-pane" id="team-list" aria-label={t('team.pick')}>
    <div className="tl-actions">
      <strong>{t('nav.team')}</strong>
      <button className="btn sm tl-new" type="button" onClick={create} aria-label={t('home.newTeam')}>
        <span aria-hidden="true">＋</span>{t('home.newTeam')}
      </button>
      {tablet && <button className="btn ghost sm" type="button" aria-label={t('team.listClose')} onClick={close}>×</button>}
    </div>
    <ul className="tl-rooms home-side-list">
      {ordered.map(team => {
        const members = teamMembers(team, partners);
        const tag = tags.get(team.id);
        const selected = team.id === active;
        const pinned = pins.includes(team.teamId);
        return <li key={team.id} className="tl-row">
          <button type="button" ref={selected ? chosen : undefined} className={'hs-item' + (selected ? ' active' : '')}
            aria-current={selected ? 'page' : undefined} data-room-id={team.id} title={tag ? team.name + ' · ' + tag : team.name}
            onClick={() => select(team.id)}>
            <TeamCover name={team.name} members={members} />
            <span className="tl-caption">
              <bdi>{pinned && <svg className="tl-pin" viewBox="0 0 24 24" role="img" aria-label={t('team.menu.pinned')}><path d="M9 4h6l-1 6 3 3H7l3-3-1-6Zm3 9v7"/></svg>}{team.name}</bdi>
              <small>{t('team.listCount', { n: team.memberIds?.length ?? members.length })}{tag && <em>{tag}</em>}</small>
            </span>
          </button>
          <TeamRowMenu team={team} pinned={pinned} onPin={() => setPins(togglePin(team.teamId))} onEdit={() => edit(team)} />
        </li>;
      })}
    </ul>
    <TeamListQuotas partners={partners} />
    <TeamResources />
  </aside>;
  return tablet ? <dialog className="tl-dialog" ref={panel} aria-label={t('team.pick')}
    onCancel={close} onClick={e => { if (e.target === panel.current) close(); }}>{list}</dialog> : list;
}
