import { useEffect, useRef, useState } from 'react';
import type { Channel } from '../../../../../../protocol/index';
import type { Partner } from '@/mock/data';
import { PartnerBadge } from '@/components/Partner';
import { useI18n } from '@/i18n';
import { teamDisplayName } from '@/lib/teams';

// S117: the chat room's「发给」dropdown in the composer's bottom row (old room W2 design).
// Default is everyone (each member gets a copy); picking partners narrows the send to them.
export function SendToMenu({
  channel,
  partners,
  targets,
  onChange,
  labelTargets,
}: {
  channel?: Channel | null;
  partners: Partner[];
  targets: string[];
  onChange: (next: string[]) => void;
  /** S142b: ids shown on the trigger when nothing was picked manually (resolved leading @names); defaults to targets. */
  labelTargets?: string[];
}) {
  const { t, locale } = useI18n();
  const [open, setOpen] = useState(false);
  const wrap = useRef<HTMLDivElement>(null);
  // Manual picks drive the menu checkmarks; the trigger label follows labelTargets when given.
  const picked = partners.filter((p) => targets.includes(p.id));
  const shown = partners.filter((p) => (labelTargets ?? targets).includes(p.id));
  const label =
    shown.length === 0
      ? t('home.everyone')
      : shown.map((p) => teamDisplayName(channel, p)).join(locale === 'en' ? ', ' : '、');

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (wrap.current && !wrap.current.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false);
    };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);

  return (
    <div className="sendto" ref={wrap} role="group" aria-label={t('home.sendTo')}>
      <button
        type="button"
        className={`sendto-trigger${shown.length > 0 ? ' picked' : ''}`}
        aria-label={`${t('home.sendTo')} ${label}`}
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
      >
        <span className="sendto-label">{t('home.sendTo')}</span>
        <span className="sendto-value">{label}</span>
        <svg className="sendto-chevron" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="m6 9 6 6 6-6" />
        </svg>
      </button>
      {open ? (
        <div className="sendto-menu" role="menu" aria-label={t('home.sendTo')}>
          <button
            type="button"
            role="menuitemcheckbox"
            aria-checked={picked.length === 0}
            className={`sendto-item${picked.length === 0 ? ' active' : ''}`}
            onClick={() => {
              onChange([]);
              setOpen(false);
            }}
          >
            <span className="sendto-avatar sendto-avatar-all" aria-hidden="true">
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                <path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2" />
                <circle cx="9" cy="7" r="4" />
                <path d="M22 21v-2a4 4 0 0 0-3-3.87M16 3.13a4 4 0 0 1 0 7.75" />
              </svg>
            </span>
            <span className="sendto-name">{t('home.everyone')}</span>
            {checkedIcon(picked.length === 0)}
          </button>
          {partners.map((p) => {
            const on = targets.includes(p.id);
            return (
              <button
                key={p.id}
                type="button"
                role="menuitemcheckbox"
                aria-checked={on}
                className={`sendto-item${on ? ' active' : ''}`}
                onClick={() => {
                  const ids = picked.map(item => item.id);
                  onChange(on ? ids.filter(id => id !== p.id) : [...ids, p.id]);
                  setOpen(false);
                }}
              >
                <span className="sendto-avatar">
                  <PartnerBadge partner={p} />
                </span>
                <span className="sendto-name">{teamDisplayName(channel, p)}</span>
                {checkedIcon(on)}
              </button>
            );
          })}
        </div>
      ) : null}
    </div>
  );
}

function checkedIcon(on: boolean) {
  if (!on) return null;
  return (
    <svg className="sendto-check" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M20 6 9 17l-5-5" />
    </svg>
  );
}
