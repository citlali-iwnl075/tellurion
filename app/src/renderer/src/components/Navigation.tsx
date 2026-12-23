import { haptic } from '@/lib/haptics';
import type { ReactNode } from 'react';
import { useI18n } from '@/i18n';
import type { MessageKey } from '@/i18n/locales/zh-CN';
import { UpdateNotice } from './UpdatesCard';
import { BrandMark } from './Brand';
import { ResourcePill } from './ResourcePill';
import type { ShownPartnerStatus } from '@/lib/partnerStatus';
import { SearchPalette, useSearchShortcut } from './SearchPalette';

/** One partner dot in the top bar (#48): partner colour plus the shown status and its label. */
export interface PartnerDot {
  color: string;
  status: ShownPartnerStatus;
  label: string;
}

export type Screen = 'home' | 'team' | 'usage' | 'devices' | 'settings';

const DOCK: Screen[] = ['home', 'team', 'usage', 'devices'];

const ICONS: Record<Screen, ReactNode> = {
  home: (
    <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
      <circle cx="12" cy="12" r="4" />
      <ellipse cx="12" cy="12" rx="10" ry="4.5" transform="rotate(-28 12 12)" />
    </svg>
  ),
  team: (
    <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
      <path d="M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2" />
      <circle cx="9" cy="7" r="4" />
      <path d="M23 21v-2a4 4 0 0 0-3-3.87" />
      <path d="M16 3.13a4 4 0 0 1 0 7.75" />
    </svg>
  ),
  usage: (
    <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
      <path d="M18 20V10" />
      <path d="M12 20V4" />
      <path d="M6 20v-6" />
    </svg>
  ),
  devices: (
    <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
      <rect x="2" y="3" width="20" height="14" rx="2" />
      <path d="M8 21h8M12 17v4" />
    </svg>
  ),
  settings: (
    <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
      <circle cx="12" cy="12" r="3" />
      <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06A1.65 1.65 0 0 0 4.68 15a1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06A1.65 1.65 0 0 0 9 4.68a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06A1.65 1.65 0 0 0 19.4 9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z" />
    </svg>
  ),
};

interface NavProps {
  screen: Screen;
  onNavigate: (screen: Screen) => void;
  teamBadge: number;
}

export function TopBar({
  screen,
  onNavigate,
  teamBadge,
  crumb,
  online,
  partnerDots,
  sidebarToggle,
  teamSlot,
}: NavProps & {
  crumb: string;
  online: number;
  partnerDots: PartnerDot[];
  sidebarToggle?: ReactNode;
  /** S188/S200: ref for the team tools slot (`.tb-team`) rendered inside the title bar on the team screen. */
  teamSlot?: (el: HTMLDivElement | null) => void;
}) {
  const { t } = useI18n();
  const [searchOpen, setSearchOpen] = useSearchShortcut();
  return (
    <header className={`topbar${teamSlot !== undefined ? ' has-team' : ''}`}>
      <div className="tb-left">
        {sidebarToggle}
        <div className="brand-lockup">
          <BrandMark />
          <span>{t('app.name')}</span>
        </div>
        <span className="crumb-sep">›</span>
        <span className="crumb-cur">{crumb}</span>
      </div>

      <nav className="dock" aria-label={t('nav.main')}>
        {DOCK.map((s) => (
          <button
            key={s}
            type="button"
            className={`dock-btn${screen === s ? ' active' : ''}`}
            aria-current={screen === s ? 'page' : undefined}
            onClick={() => onNavigate(s)}
          >
            {t(`nav.${s}` as MessageKey)}
            {s === 'team' && teamBadge > 0 ? <span className="dock-badge">{teamBadge}</span> : null}
          </button>
        ))}
      </nav>

      <div className="tb-right">
        <ResourcePill />
        <div className="orbit-status-pill">
          <span className="status-dots">
            {partnerDots.map((d, i) => (
              <span key={i} className="sdot" data-status={d.status} title={d.label} style={{ background: d.color }} />
            ))}
          </span>
          <span className="orb-txt">{t('topbar.online', { count: online })}</span>
        </div>
        <button type="button" className="cmd-pill" aria-haspopup="dialog" onClick={() => setSearchOpen(true)}>
          <span>{t('topbar.search')}</span>
          <span className="kbd">Ctrl K</span>
        </button>
        {searchOpen ? <SearchPalette onClose={() => setSearchOpen(false)} /> : null}
        <UpdateNotice />
        <button
          type="button"
          className={`icon-btn topbar-settings${screen === 'settings' ? ' active' : ''}`}
          title={t('nav.settings')}
          aria-label={t('nav.settings')}
          onClick={() => onNavigate('settings')}
        >
          {ICONS.settings}
        </button>
      </div>

      {teamSlot !== undefined ? <div className="tb-team" ref={teamSlot} /> : null}
    </header>
  );
}

export function BottomNav({ screen, onNavigate, teamBadge }: NavProps) {
  const { t } = useI18n();
  const items: Screen[] = ['home', 'team', 'usage', 'devices', 'settings'];
  return (
    <nav className="bottom-nav" aria-label={t('nav.bottom')}>
      {items.map((s) => (
        <button
          key={s}
          type="button"
          className={`bnav-item${screen === s ? ' active' : ''}`}
          aria-current={screen === s ? 'page' : undefined}
          onClick={() => {
            if (s !== screen) haptic('light');
            onNavigate(s);
          }}
        >
          {s === 'team' && teamBadge > 0 ? <span className="bnav-badge">{teamBadge}</span> : null}
          {ICONS[s]}
          <span>{t(`nav.${s}` as MessageKey)}</span>
        </button>
      ))}
    </nav>
  );
}
