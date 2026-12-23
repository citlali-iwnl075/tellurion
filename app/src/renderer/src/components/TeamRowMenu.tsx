import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type { Channel } from '../../../../../protocol/index';
import { useI18n } from '@/i18n';
import { PROTECTED_TEAM_IDS, TeamDangerZone } from './TeamDangerZone';
import './teamRowMenu.css';

const PINS = 'tellurion.pinnedTeams';
export function readPins(): string[] {
  try {
    const v: unknown = JSON.parse(localStorage.getItem(PINS) ?? '[]');
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];
  } catch { return []; }
}
export function togglePin(id: string): string[] {
  const now = readPins();
  const next = now.includes(id) ? now.filter((x) => x !== id) : [id, ...now];
  try { localStorage.setItem(PINS, JSON.stringify(next)); } catch { /* This session only. */ }
  return next;
}

function RemoveDialog({ team, close }: { team: Channel; close: () => void }) {
  const { t } = useI18n();
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    box.current?.focus();
    const key = (e: KeyboardEvent) => { if (e.key === 'Escape') close(); };
    window.addEventListener('keydown', key);
    return () => window.removeEventListener('keydown', key);
  }, [close]);
  return createPortal(<div className="modal-backdrop" onMouseDown={(e) => { if (e.target === e.currentTarget) close(); }}>
    <div className="modal" role="dialog" aria-modal="true" aria-label={team.name} tabIndex={-1} ref={box}>
      <h2 className="modal-title">{team.name}</h2>
      <TeamDangerZone team={team} onClose={close} />
      <div className="modal-actions"><button type="button" className="btn sm" onClick={close}>{t('common.close')}</button></div>
    </div>
  </div>, document.body);
}

/** S456: pin, settings, archive and delete where the team is listed, not only at the end of its settings. */
export function TeamRowMenu({ team, pinned, onPin, onEdit }: { team: Channel; pinned: boolean; onPin: () => void; onEdit: () => void }) {
  const { t } = useI18n();
  const id = useId();
  const [at, setAt] = useState<{ top: number; left: number } | null>(null);
  const [removing, setRemoving] = useState(false);
  const button = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const close = (focus = true) => { setAt(null); if (focus) button.current?.focus({ preventScroll: true }); };
  useLayoutEffect(() => {
    const node = menu.current;
    if (!at || !node) return;
    // The last rows sit near the window edge; keep the whole menu on screen.
    const over = node.getBoundingClientRect().bottom - window.innerHeight + 8;
    if (over > 0) node.style.top = `${Math.max(8, at.top - over)}px`;
    node.querySelector<HTMLButtonElement>('button')?.focus({ preventScroll: true });
    const outside = (e: Event) => {
      if (!node.contains(e.target as Node) && !button.current?.contains(e.target as Node)) setAt(null);
    };
    const gone = () => setAt(null);
    document.addEventListener('pointerdown', outside);
    window.addEventListener('resize', gone);
    return () => { document.removeEventListener('pointerdown', outside); window.removeEventListener('resize', gone); };
  }, [at]);
  const run = (act: () => void) => () => { close(false); act(); };
  const items = [
    { label: t(pinned ? 'team.menu.unpin' : 'team.menu.pin'), act: onPin },
    { label: t('team.menu.edit'), act: onEdit },
    ...(PROTECTED_TEAM_IDS.includes(team.teamId) ? [] : [{ label: t('team.menu.remove'), act: () => setRemoving(true) }]),
  ];
  // A modal <dialog> (tablet list) makes everything outside it inert, so the menu has to live inside.
  const host = button.current?.closest('dialog') ?? document.body;
  return <>
    <button type="button" ref={button} className="tl-more" aria-haspopup="menu" aria-expanded={!!at} aria-controls={at ? id : undefined}
      aria-label={t('team.menu.open', { name: team.name })} onClick={() => {
        if (at) return close();
        const r = button.current!.getBoundingClientRect();
        setAt({ top: r.bottom + 4, left: r.left });
      }}>
      <svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="5.5" r="1.6"/><circle cx="12" cy="12" r="1.6"/><circle cx="12" cy="18.5" r="1.6"/></svg>
    </button>
    {at && createPortal(<div className="tl-menu" role="menu" id={id} ref={menu} style={at} onKeyDown={(e) => {
      const all = [...menu.current!.querySelectorAll('button')];
      const i = all.indexOf(document.activeElement as HTMLButtonElement);
      if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); close(); }
      else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault();
        all[(i + (e.key === 'ArrowDown' ? 1 : -1) + all.length) % all.length]?.focus();
      } else if (e.key === 'Tab') close(false);
    }}>
      {items.map((x) => <button type="button" role="menuitem" key={x.label} onClick={run(x.act)}>{x.label}</button>)}
    </div>, host)}
    {removing && <RemoveDialog team={team} close={() => setRemoving(false)} />}
  </>;
}
