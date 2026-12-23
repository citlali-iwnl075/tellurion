import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useI18n } from '@/i18n';
import type { PetAsk, PetDock, PetWork } from '../../../shared/pet';
import { PARTNERS, PENDING, type Partner } from '@/mock/data';
import { quotaWindowsOf, usePartners } from '@/lib/partnerSettings';
import { toPartner } from '@/lib/customPartners';
import { host, usePulse } from '@/lib/host';
import type { Screen } from '@/components/Navigation';
import { DeepseekWindowTag, PartnerBadge } from '@/components/Partner';
import { PAUSE_KEY, resetPetPosition } from '@/lib/petInlineDrag';

function PartnerRow({ partner, onOpen }: { partner: Partner; onOpen: () => void }) {
  const { t } = useI18n();
  const rows = usePulse()?.quota ?? [];
  const pair = quotaWindowsOf(partner.id, partner.quota, rows, Date.now());
  return (
    <button type="button" className="pet-row" onClick={onOpen}>
      <PartnerBadge partner={partner} />
      <span className="pet-row-name">{partner.nickname}</span>
      <span className="pet-row-main">
        {partner.quota.kind === 'metered' ? (
          partner.provider === 'deepseek' ? <DeepseekWindowTag compact /> : <span className="pet-quota-none">{t('home.noLimit')}</span>
        ) : [pair.h5, pair.week].map(q => {
          const percent = q.staleMinutes === undefined ? q.usedPercent : null;
          return (
            <span key={q.kind} className="pet-quota">
              <span>{t(q.kind === 'h5' ? 'team.quotaH5' : 'team.quotaWeek')}</span>
              <span className="bar-track">
                {percent !== null && <span className="bar-fill" style={{ display: 'block', width: `${percent}%`, background: percent >= 90 ? 'var(--danger)' : partner.color }} />}
              </span>
              <span className="num">{percent !== null ? `${percent}%` : q.staleMinutes !== undefined ? t('team.quotaOld') : '—'}</span>
            </span>
          );
        })}
      </span>
    </button>
  );
}

export function PetWidget({ mode, onOpen, onHide, defaultOpen = false, pending: pendingProp, waiting: waitingProp, onDecision, roster }: {
  mode: 'window' | 'inline';
  onOpen: (screen: Screen) => void;
  onHide: () => void;
  defaultOpen?: boolean;
  pending?: number;
  waiting?: PetAsk[];
  onDecision?: (ref: PetAsk) => void;
  roster?: Partner[];
}) {
  const { t } = useI18n();
  const fromMain = usePulse();
  const [dock, setDock] = useState<PetDock>({ left: false, top: 0 });
  const [open, setOpen] = useState(defaultOpen);
  const [paused, setPaused] = useState(() => localStorage.getItem(PAUSE_KEY) === 'true');
  const all = usePartners([...PARTNERS, ...(fromMain?.custom ?? []).map(p =>
    toPartner({ ...p, kind: 'api', avatar: '', model: null, effort: null, provider: 'api' }),
  )]);
  const loading = Boolean(host()) && !fromMain;
  const partners = roster ?? (loading ? [] : all.filter(p => !fromMain?.inactive?.includes(p.id)));
  const waiting = waitingProp ?? fromMain?.waiting ?? [];
  const pending = pendingProp ?? waitingProp?.length ?? fromMain?.asks ?? (host() ? 0 : PENDING.length);
  const working = fromMain?.work ?? partners.filter(p => p.status === 'working')
    .map<PetWork>(p => ({ partnerId: p.id, stage: 'message', queued: 0 }));
  const nickname = (id: string) => partners.find(p => p.id === id)?.nickname ?? id;
  const hasDeepseek = partners.some(p => p.provider === 'deepseek');
  const rootRef = useRef<HTMLDivElement>(null);
  const dockRef = useRef<HTMLDivElement>(null);
  const closeTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const drag = useRef<{ x: number; y: number } | null>(null);
  const moved = useRef(false);
  const touch = useRef(false);
  const stopClose = () => { if (closeTimer.current) clearTimeout(closeTimer.current); };
  const collapse = () => { stopClose(); setOpen(false); };
  useEffect(() => () => stopClose(), []);
  useLayoutEffect(() => {
    const el = rootRef.current;
    const bridge = host();
    if (mode !== 'window' || !el || !bridge) return;
    const off = bridge.pet.onDock?.(setDock);
    const send = () => bridge.pet.resize(Math.ceil(el.offsetWidth), Math.ceil(el.offsetHeight), (dockRef.current?.offsetHeight ?? 0) + 12);
    send();
    const ro = new ResizeObserver(send);
    ro.observe(el);
    if (dockRef.current) ro.observe(dockRef.current);
    return () => { ro.disconnect(); off?.(); };
  }, [mode]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && collapse();
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open]);

  const togglePause = () => {
    localStorage.setItem(PAUSE_KEY, String(!paused));
    setPaused(!paused);
  };
  const go = (screen: Screen) => { onOpen(screen); collapse(); };
  const finishDrag = () => {
    if (!drag.current) return;
    drag.current = null;
    if (moved.current) host()?.pet.drag('end');
    else host()?.pet.drag('cancel');
  };

  return (
    <div
      ref={rootRef}
      className={`pet pet-${mode}${open ? ' open' : ''}${dock.left ? ' pet-left' : ''}`}
      onPointerEnter={event => { touch.current = event.pointerType === 'touch'; }}
      onMouseEnter={() => { stopClose(); if (!touch.current && !drag.current) setOpen(true); }}
      onMouseLeave={() => {
        stopClose();
        closeTimer.current = setTimeout(() => {
          if (!drag.current && !rootRef.current?.matches(':focus-within:has(:focus-visible)')) setOpen(false);
        }, 240);
      }}
    >
      {open && (
        <div className="pet-panel" role="dialog" aria-label={t('pet.label')}>
          <div className="pet-panel-head">
            <span className="pet-title">{t('pet.now')}</span>
            <button type="button" className="btn sm" onClick={() => { resetPetPosition(); collapse(); }}>
              {t('pet.resetPosition')}
            </button>
            <button type="button" className="pet-icon" onClick={togglePause} aria-label={paused ? t('pet.resume') : t('pet.pause')} title={paused ? t('pet.resume') : t('pet.pause')}>
              {paused ? (
                <svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
                  <path d="M8 5v14l11-7z" />
                </svg>
              ) : (
                <svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
                  <path d="M7 5h4v14H7zM13 5h4v14h-4z" />
                </svg>
              )}
            </button>
            <button type="button" className="pet-icon" onClick={onHide} aria-label={t('pet.hide')} title={t('pet.hide')}>
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" aria-hidden="true">
                <path d="M6 6l12 12M18 6L6 18" />
              </svg>
            </button>
          </div>
          <div className="pet-rows">
            {working.length === 0 && <span className="pet-status">{t(loading ? 'pet.loading' : 'pet.allIdle')}</span>}
            {working.map((item, index) => (
              <button className="pet-row" type="button" key={`${item.partnerId}:${index}`} onClick={() => go('team')}>
                <span className="pet-pending-dot" />
                <span className="pet-row-name">{nickname(item.partnerId)}</span>
                <span className="pet-row-main">
                  <span>{item.number} {t(`pet.${item.stage}`)}</span>
                  {item.queued > 0 && <span className="pet-status">{t('pet.queue', { count: item.queued })}</span>}
                </span>
              </button>
            ))}
          </div>
          <div className="pet-title">{t('pet.waiting')} {pending > 0 && <span className="num">{pending}</span>}</div>
          <div className="pet-rows">
            {!pending && <span className="pet-status">{t(loading ? 'pet.loading' : 'team.asks.none')}</span>}
            {waiting.map(a => (
              <button key={JSON.stringify([a.channelId, a.kind, a.id])} type="button" className="pet-pending" onClick={() => {
                if (onDecision) onDecision(a);
                else onOpen('team');
                collapse();
              }}>
                <span>{a.category === 'duty_note' ? t('team.asks.dutyNote')
                  : a.category === 'task_change' ? t('team.asks.taskChange.title')
                  : t(a.kind === 'approval' ? 'team.asks.approval' : 'team.asks.question', { name: nickname(a.partnerId) })}</span>
                <b>{t(a.kind === 'question' && !a.category ? 'team.asks.reply' : 'pet.decide')} ›</b>
              </button>
            ))}
            {!waiting.length && pending > 0 && (
              <button className="pet-pending" type="button" onClick={() => go('team')}>{t('pet.pending', { count: pending })}</button>
            )}
          </div>
          <div className="pet-title">{t('home.quota')}</div>
          {!partners.length && <span className="pet-status">{t(loading ? 'pet.loading' : 'pet.empty')}</span>}
          <div className="pet-rows">
            {partners.map(p => <PartnerRow key={p.id} partner={p} onOpen={() => go('team')} />)}
          </div>
          <button type="button" className="btn sm primary pet-open" onClick={() => go('home')}>{t('pet.open')}</button>
        </div>
      )}
      <div ref={dockRef} className="pet-dock" style={mode === 'window' && open ? { transform: `translateY(${dock.top}px)` } : undefined}>
        <button
          type="button"
          className={`pet-capsule${paused ? ' paused' : ''}`}
          aria-expanded={open}
          aria-description={pending ? t('pet.pending', { count: pending }) : undefined}
          aria-label={open ? t('pet.collapse') : t('pet.expand')}
          onPointerDown={e => {
            if (mode !== 'window' || e.button !== 0) return;
            e.currentTarget.setPointerCapture(e.pointerId);
            drag.current = { x: e.screenX, y: e.screenY };
            moved.current = false;
            host()?.pet.drag('start');
          }}
          onPointerMove={e => {
            const d = drag.current;
            if (!d || (!moved.current && Math.hypot(e.screenX - d.x, e.screenY - d.y) < 4)) return;
            moved.current = true;
            host()?.pet.drag('move');
          }}
          onPointerUp={finishDrag}
          onPointerCancel={finishDrag}
          onLostPointerCapture={finishDrag}
          onClick={event => {
            if (moved.current) { moved.current = false; return; }
            if (open) collapse();
            else {
              setOpen(true);
              if (event.detail === 0) requestAnimationFrame(() => rootRef.current?.querySelector<HTMLButtonElement>('.pet-panel button')?.focus());
            }
          }}
        >
          <span className="pet-grip" aria-hidden="true" />
          {partners.slice(0, 7).map(p => (
            <span className="pet-face" key={p.id}>
              {p.status === 'working' && <span className="pet-glow" style={{ background: p.color }} />}
              <PartnerBadge partner={p} />
            </span>
          ))}
          {partners.length > 7 && <span className="num">+{partners.length - 7}</span>}
          {!partners.length && <span aria-hidden="true">T</span>}
          {hasDeepseek && <DeepseekWindowTag compact />}
          {pending > 0 && <span className="pet-count num" aria-hidden="true">{pending > 99 ? '99+' : pending}</span>}
        </button>
      </div>
    </div>
  );
}

/** Root of the `?window=pet` desktop window. */
export function DesktopPet() {
  useEffect(() => {
    document.documentElement.classList.add('pet-window');
  }, []);
  const bridge = host();
  return (
    <PetWidget
      mode="window"
      onOpen={(screen) => bridge?.pet.open(screen)}
      onDecision={bridge?.pet.handle}
      onHide={() => bridge?.pet.setVisible(false)}
    />
  );
}
