// S201: collapsible left sidebar on the home screen (desktop + tablet only).
// Two groups: partners (avatar + nickname + online dot, opens the existing PartnerCard)
// and recent teams (sorted by last activity, opens the team screen via openTeam).

import { useEffect, useMemo, useRef, useState, type MouseEvent } from 'react';
import { createPortal } from 'react-dom';
import { useI18n } from '@/i18n';
import type { Partner } from '@/mock/data';
import { openTeam, setTeamArchived, teamMembers, useArchivedTeams, useLatestMessages, useTeams } from '@/lib/teams';
import { PartnerBadge } from '@/components/Partner';
import { PartnerStatusDot } from '@/components/PartnerStatus';
import { PartnerCard } from '@/components/PartnerCard';

/** localStorage key for the collapsed state ('1' = collapsed, anything else = expanded). */
export const HOME_SIDE_KEY = 'tellurion.homeSideCollapsed';
/** At most this many recent teams are listed. */
export const HOME_SIDE_RECENT_LIMIT = 8;

function readCollapsed(): boolean {
  try {
    return localStorage.getItem(HOME_SIDE_KEY) === '1';
  } catch {
    return false;
  }
}

function writeCollapsed(collapsed: boolean): void {
  try {
    localStorage.setItem(HOME_SIDE_KEY, collapsed ? '1' : '0');
  } catch {
    // Storage unavailable: keep the in-memory state only.
  }
}

export const HOME_SIDE_WIDTH_KEY = 'tellurion.homeSideWidth';
const MIN_WIDTH = 180;
const DEFAULT_WIDTH = 220;
const MAX_WIDTH = 360;

// Keep the composer and two quota columns usable on the narrowest tablet.
function widthLimit(): number {
  return Math.min(MAX_WIDTH, Math.max(MIN_WIDTH, window.innerWidth - 520));
}

function readWidth(): number {
  try {
    const value = Number(localStorage.getItem(HOME_SIDE_WIDTH_KEY));
    if (Number.isInteger(value) && value >= MIN_WIDTH && value <= MAX_WIDTH) return value;
  } catch {
    // Storage is optional.
  }
  return DEFAULT_WIDTH;
}

export function useHomeSidebar() {
  const [collapsed, setCollapsed] = useState(readCollapsed);
  return {
    collapsed,
    toggle: () => {
      writeCollapsed(!collapsed);
      setCollapsed(!collapsed);
    },
  };
}

export function HomeSidebarToggle({ collapsed, toggle }: ReturnType<typeof useHomeSidebar>) {
  const { t } = useI18n();
  const label = t(collapsed ? 'home.sideExpand' : 'home.sideCollapse');
  return (
    <button
      type="button"
      className="home-side-toggle"
      aria-label={label}
      aria-expanded={!collapsed}
      aria-controls="home-side"
      title={label}
      onClick={toggle}
    >
      <SideToggleIcon collapsed={collapsed} />
    </button>
  );
}

function useSidebarWidth() {
  const { t } = useI18n();
  const [preferred, setPreferred] = useState(readWidth);
  const [limit, setLimit] = useState(widthLimit);
  const [preview, setPreview] = useState<number | null>(null);
  const drag = useRef<{ id: number; x: number; width: number } | null>(null);
  const width = Math.min(preview ?? preferred, limit);
  const clamp = (value: number) => Math.max(MIN_WIDTH, Math.min(limit, Math.round(value)));

  useEffect(() => {
    const resize = () => setLimit(widthLimit());
    window.addEventListener('resize', resize);
    return () => window.removeEventListener('resize', resize);
  }, []);

  const save = (value: number) => {
    setPreferred(value);
    try {
      localStorage.setItem(HOME_SIDE_WIDTH_KEY, String(value));
    } catch {
      // A blocked storage write must not disable resizing.
    }
  };
  const cancel = () => {
    drag.current = null;
    setPreview(null);
  };
  const handle = (
    <div
      className="home-side-resize"
      role="separator"
      tabIndex={0}
      aria-orientation="vertical"
      aria-controls="home-side-body"
      aria-label={t('home.sideResize')}
      aria-valuenow={width}
      aria-valuemin={MIN_WIDTH}
      aria-valuemax={limit}
      title={t('home.sideResizeHint')}
      onPointerDown={(e) => {
        if (e.button !== 0 || drag.current) return;
        e.currentTarget.setPointerCapture(e.pointerId);
        drag.current = { id: e.pointerId, x: e.clientX, width };
      }}
      onPointerMove={(e) => {
        const start = drag.current;
        if (start?.id === e.pointerId) setPreview(clamp(start.width + e.clientX - start.x));
      }}
      onPointerUp={(e) => {
        const start = drag.current;
        if (start?.id !== e.pointerId) return;
        if (e.clientX !== start.x) save(clamp(start.width + e.clientX - start.x));
        cancel();
      }}
      onLostPointerCapture={cancel}
      onPointerCancel={cancel}
      onDoubleClick={() => save(DEFAULT_WIDTH)}
      onKeyDown={(e) => {
        if (e.key === 'Escape') cancel();
        else if (e.key === 'ArrowLeft') save(clamp(width - 10));
        else if (e.key === 'ArrowRight') save(clamp(width + 10));
        else if (e.key === 'Home') save(MIN_WIDTH);
        else if (e.key === 'End') save(limit);
        else if (e.key === 'Enter') save(DEFAULT_WIDTH);
        else return;
        e.preventDefault();
      }}
    />
  );
  return { width, handle };
}

interface SideCard {
  id: string;
  left: number;
  top: number;
}

function SideToggleIcon({ collapsed }: { collapsed: boolean }) {
  return (
    <svg
      width="18"
      height="18"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <rect x="3" y="4" width="18" height="16" rx="3" />
      <path d="M9 4v16" />
      {collapsed ? <path d="M13 9l3 3-3 3" /> : <path d="M16 9l-3 3 3 3" />}
    </svg>
  );
}

/** First character of the team name, used as the team's sidebar glyph (S203). */
export function teamGlyph(name: string): string {
  const first = [...name.trim()][0];
  return (first ?? '#').toUpperCase();
}

/** At most this many member badges are stacked on a team cover. */
export const TEAM_COVER_MAX = 2;

/**
 * S326: a team's cover is its members' badges (brand logo, or the AI娘 face when the user chose
 * character avatars in Settings → 外观), up to TEAM_COVER_MAX overlapping; a team with no
 * members yet (e.g. imported with 「稍后自己选」) keeps the first-character glyph.
 */
export function TeamCover({ name, members }: { name: string; members: Partner[] }) {
  const shown = members.slice(0, TEAM_COVER_MAX);
  if (shown.length === 0) {
    return (
      <span className="hs-ico hs-ico-team" aria-hidden="true">
        {teamGlyph(name)}
      </span>
    );
  }
  return (
    <span className={`hs-ico hs-ico-cover n${shown.length}`} aria-hidden="true">
      {shown.map((p) => (
        <PartnerBadge key={p.id} partner={p} />
      ))}
    </span>
  );
}

/** S325: archived teams, folded under the recent list; each can be restored. Hidden when none. */
function ArchivedTeams() {
  const { t } = useI18n();
  const archived = useArchivedTeams();
  const [busy, setBusy] = useState<string | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  if (archived.length === 0) return null;
  const restore = async (teamId: string) => {
    setBusy(teamId);
    setFailed(null);
    const res = await setTeamArchived(teamId, crypto.randomUUID(), false);
    setBusy(null);
    if (!res.ok) setFailed(teamId);
  };
  return (
    <details className="home-side-archived">
      <summary>{t('home.sideArchived', { count: archived.length })}</summary>
      <ul className="home-side-list">
        {archived.map((team) => (
          <li key={team.id} className="hs-archived-row" data-team-id={team.teamId}>
            <span className="hs-name" title={team.name}>
              {team.name}
            </span>
            <button type="button" className="btn ghost sm" disabled={busy !== null} onClick={() => void restore(team.teamId)}>
              {t('home.sideRestore')}
            </button>
            {failed === team.teamId ? (
              <span className="composer-error" role="alert">
                {t('home.sideRestoreFailed')}
              </span>
            ) : null}
          </li>
        ))}
      </ul>
    </details>
  );
}

type SidebarPartners = { partners: Partner[]; waiting: Record<string, number> };

export function HomeSidebar({ collapsed, partners, waiting }: SidebarPartners & { collapsed: boolean }) {
  const { t } = useI18n();
  const { width, handle } = useSidebarWidth();
  return (
    <aside
      id="home-side"
      className="home-side"
      hidden={collapsed}
      style={{ width }}
      aria-label={t('home.sideLabel')}
    >
      {!collapsed && <SidebarContent partners={partners} waiting={waiting} />}
      {handle}
    </aside>
  );
}

function SidebarContent({ partners, waiting }: SidebarPartners) {
  const { t } = useI18n();
  const [card, setCard] = useState<SideCard | null>(null);
  const { teams } = useTeams();
  const latest = useLatestMessages(teams?.map((c) => c.id) ?? []);
  const recent = useMemo(() => {
    if (!teams) return [];
    return [...teams]
      .sort((a, b) => (latest[b.id]?.createdAt ?? 0) - (latest[a.id]?.createdAt ?? 0))
      .slice(0, HOME_SIDE_RECENT_LIMIT);
  }, [teams, latest]);

  const openPartnerCard = (p: Partner, e: MouseEvent<HTMLButtonElement>) => {
    if (card?.id === p.id) {
      setCard(null);
      return;
    }
    const r = e.currentTarget.getBoundingClientRect();
    const top = Math.max(8, Math.min(r.top, window.innerHeight - 440));
    setCard({ id: p.id, left: r.right + 10, top });
  };

  const cardPartner = card ? partners.find((p) => p.id === card.id) ?? null : null;

  return (
    <>
      <div id="home-side-body" className="home-side-scroll" onScroll={() => setCard(null)}>
        <div className="home-side-group" role="group" aria-label={t('home.sidePartners')}>
          <h2 className="home-side-title">{t('home.sidePartners')}</h2>
          <ul className="home-side-list">
            {partners.map((p) => {
              const open = card?.id === p.id;
              return (
                <li key={p.id}>
                  <button
                    type="button"
                    className={`hs-item${open ? ' active' : ''}`}
                    data-partner-id={p.id}
                    aria-label={t('home.sidePartner', { name: p.nickname })}
                    aria-haspopup="dialog"
                    aria-expanded={open}
                    title={p.nickname}
                    onClick={(e) => openPartnerCard(p, e)}
                  >
                    <span className="hs-ico hs-ico-partner">
                      <PartnerBadge partner={p} />
                    </span>
                    <span className="hs-name">{p.nickname}</span>
                    <PartnerStatusDot status={p.status} waiting={waiting[p.id] ?? 0} />
                  </button>
                </li>
              );
            })}
          </ul>
        </div>
        <div className="home-side-group" role="group" aria-label={t('home.sideRecent')}>
          <h2 className="home-side-title">{t('home.sideRecent')}</h2>
          <ul className="home-side-list">
            {recent.map((team) => (
              <li key={team.id}>
                <button
                  type="button"
                  className="hs-item hs-item-team"
                  data-team-id={team.id}
                  title={team.name}
                  onClick={() => openTeam(team.id)}
                >
                  <TeamCover name={team.name} members={teamMembers(team, partners)} />
                  <span className="hs-name">{team.name}</span>
                </button>
              </li>
            ))}
          </ul>
          <ArchivedTeams />
        </div>
      </div>
      {cardPartner && card
        ? createPortal(
            <div className="home-side-pop" style={{ left: card.left, top: card.top }}>
              <PartnerCard
                partner={cardPartner}
                waiting={waiting[cardPartner.id] ?? 0}
                choices={partners}
                onSwitch={(id) => setCard((cur) => (cur ? { ...cur, id } : cur))}
                onClose={() => setCard(null)}
              />
            </div>,
            document.body,
          )
        : null}
    </>
  );
}
