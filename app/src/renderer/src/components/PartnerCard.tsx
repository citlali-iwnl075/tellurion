import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useI18n } from '@/i18n';
import { useModelName } from '@/lib/modelNames';
import { refreshModelNames } from '@/lib/providerReady';
import type { Effort, Partner } from '@/mock/data';
import { quotaWindowsOf, usePartnerActions } from '@/lib/partnerSettings';
import { usePulse } from '@/lib/host';
import { TeamQuotaMini, useQuotaPreview } from '@/components/TeamQuota';
import { partnerStatusView, statusText, useWaitingByPartner } from '@/lib/partnerStatus';
import { partnerMood } from '@/lib/mood';
import { teamDisplayName } from '@/lib/teams';
import type { Channel } from '../../../../../protocol/index';
import { useTeamOverrideSync } from '@/lib/teamOverrides';
import { EffortSlider } from './effort/EffortSlider';
import type { EffortBrand } from './effort/effortBrands';
import { DeepseekWindowTag, EffortOrbit, PartnerBadge, QuotaRing, useEffortLabel } from './Partner';
import { PartnerStatusDot } from './PartnerStatus';
import { PartnerMoodGlyph } from './PartnerMood';
import { serviceBridge, withRetry } from '@/lib/service';

export const BRAND: Record<Partner['provider'], EffortBrand> = {
  anthropic: 'claude',
  openai: 'gpt',
  google: 'gemini',
  deepseek: 'deepseek',
  builtin: 'claude',
  // Custom partners speak the OpenAI-compatible API: the plain GPT skin.
  moonshot: 'gpt',
  dashscope: 'gpt',
  minimax: 'gpt',
  zhipu: 'gpt',
  openrouter: 'gpt',
  custom: 'gpt',
};

/** Open a native <select>'s list from another control (the slider's model line). */
export function openSelect(el: HTMLSelectElement | null | undefined) {
  if (!el) return;
  el.focus();
  try {
    (el as HTMLSelectElement & { showPicker?: () => void }).showPicker?.();
  } catch {
    // Not allowed outside a user gesture in some engines; focus is enough then.
  }
}

/** A partner's model as a visible dropdown (Settings rows and the model card). */
export function ModelSelect({
  partner,
  onPick,
  selectRef,
}: {
  partner: Partner;
  onPick: (model: string) => void;
  selectRef?: (el: HTMLSelectElement | null) => void;
}) {
  const { t } = useI18n();
  const modelName = useModelName();
  return (
    <select
      ref={selectRef}
      className="ps-model"
      aria-label={t('partner.modelFor', { name: partner.nickname })}
      value={partner.model}
      onChange={(e) => onPick(e.target.value)}
    >
      {partner.models.map((m) => (
        <option key={m} value={m}>
          {modelName(m)}
        </option>
      ))}
    </select>
  );
}

const Chevron = ({ dir = 'down' }: { dir?: 'down' | 'right' }) => (
  <svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" aria-hidden="true">
    <path d={dir === 'down' ? 'M6 9l6 6 6-6' : 'M9 6l6 6-6 6'} />
  </svg>
);

/**
 * Where a submenu goes: beside the menu on the right, on the left when the window is too narrow
 * there, and under the menu rows when neither side has room (phone width).
 */
type Side = 'right' | 'left' | 'below';
function useSide<T extends HTMLElement>(open: unknown) {
  const ref = useRef<T>(null);
  const [side, setSide] = useState<Side>('right');
  useLayoutEffect(() => {
    setSide('right');
  }, [open]);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!open || !el || side !== 'right') return;
    const r = el.getBoundingClientRect();
    if (r.right <= window.innerWidth - 8) return;
    const host = el.parentElement!.getBoundingClientRect();
    setSide(host.left - r.width - 4 >= 8 ? 'left' : 'below');
  });
  return { ref, side };
}

type Menu = null | 'root' | 'models' | 'effort';
type Forget = null | 'confirm' | 'busy' | 'done' | 'working' | 'failed';

/**
 * Change a partner's model and thinking level, laid out like the Housemates card: a
 * "model · level" pill opens a menu with 模型 and 思考强度, each in its own submenu (the starfield
 * slider pops out beside it). Inside a team (teamId) it changes that team only and can clear the
 * partner's memory there; without one (home page, a new team) it changes the partner's default.
 * With `choices`, a row of avatars on top switches which partner is being changed.
 */
export function PartnerCard({
  partner,
  teamId,
  onClose,
  choices,
  onSwitch,
  waiting = 0,
}: {
  partner: Partner;
  teamId?: string;
  onClose: () => void;
  choices?: Partner[];
  onSwitch?: (id: string) => void;
  /** Items waiting on the user for this partner (#48); shows「等你确认·N」above the service status. */
  waiting?: number;
}) {
  const { t } = useI18n();
  const modelName = useModelName();
  const shownStatus = partnerStatusView(partner.status, waiting);
  const effortLabel = useEffortLabel();
  const { setModel, setEffort } = usePartnerActions(teamId);
  const ref = useRef<HTMLDivElement>(null);
  const [menu, setMenu] = useState<Menu>(null);
  // The CLI may have been updated since the app started.
  useEffect(() => { if (partner.id === 'claude') refreshModelNames(); }, [partner.id]);
  const menuRef = useRef<Menu>(null);
  menuRef.current = menu;
  const [query, setQuery] = useState('');
  const [forget, setForget] = useState<Forget>(null);
  const forgetReq = useRef<string | null>(null);
  const sub = useSide<HTMLDivElement>(menu === 'models' || menu === 'effort' ? menu : null);

  // A long flyout followed by a short one must not move the hover target.
  // Keep the page stationary and fit each level inside the visible home pane.
  useLayoutEffect(() => {
    const card = ref.current;
    const trigger = card?.closest<HTMLElement>('.effort-chip-wrap');
    const pane = trigger?.closest<HTMLElement>('.home-wrap');
    if (!card || !trigger || !pane) return;
    const rows = card.querySelector<HTMLElement>('.pc-menu');
    const flyout = card.querySelector<HTMLElement>('.pc-sub');
    const place = () => {
      const style = getComputedStyle(card);
      if (style.position === 'fixed') return; // Phone dialog handles its own scrolling.
      const box = pane.getBoundingClientRect();
      const anchor = trigger.getBoundingClientRect();
      const top = Math.max(0, box.top) + 8;
      const bottom = Math.min(window.innerHeight, box.bottom) - 8;
      if (bottom <= top) return;
      const below = anchor.bottom + 8;
      // A stacked menu grows in the card. Reserve a stable scrollable area from the
      // start so tapping a row cannot push it out from under the pointer.
      const stacked = style.overflowY === 'auto';
      const height = stacked ? Math.min(360, bottom - top) : card.getBoundingClientRect().height;
      const above = anchor.top - 8 - height;
      const y = below + height <= bottom ? below : Math.max(top, above);
      card.style.setProperty('--picker-top', (y - anchor.top) + 'px');
      card.style.setProperty('--picker-room', (bottom - (stacked ? y : top)) + 'px');
      if (!rows || stacked) return;
      const pill = rows.parentElement!.getBoundingClientRect();
      const opensUp = y < anchor.top || pill.bottom + 4 + rows.offsetHeight > bottom;
      rows.classList.toggle('opens-up', opensUp);
      if (!flyout || getComputedStyle(flyout).position !== 'absolute') return;
      const start = rows.getBoundingClientRect().top + rows.clientTop;
      const end = start + flyout.getBoundingClientRect().height;
      flyout.style.top = Math.min(0, Math.floor(bottom - end)) + 'px';
    };
    place();
    const observer = typeof ResizeObserver === 'function' ? new ResizeObserver(place) : null;
    observer?.observe(pane);
    observer?.observe(card);
    window.addEventListener('resize', place);
    return () => {
      observer?.disconnect();
      window.removeEventListener('resize', place);
    };
  }, [partner.id, menu, sub.side, forget]);

  useLayoutEffect(() => {
    if (menu !== 'models') return;
    const card = ref.current;
    const search = card?.querySelector<HTMLInputElement>('.pc-search');
    search?.focus({ preventScroll: !!card?.closest('.effort-chip-wrap') });
  }, [menu]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      // Close the innermost thing first: submenu, then menu, then the card.
      const m = menuRef.current;
      if (m === 'models' || m === 'effort') setMenu('root');
      else if (m === 'root') setMenu(null);
      else onClose();
    };
    const onDown = (e: MouseEvent) => {
      const target = e.target as Element;
      // The button that opened the card toggles it itself; closing here would reopen it on click.
      if (target.closest?.('[aria-haspopup="dialog"][aria-expanded="true"]')) return;
      if (ref.current && !ref.current.contains(target)) onClose();
      else if (menuRef.current && !target.closest?.('.pc-menu-wrap')) setMenu(null);
    };
    document.addEventListener('keydown', onKey);
    document.addEventListener('mousedown', onDown);
    return () => {
      document.removeEventListener('keydown', onKey);
      document.removeEventListener('mousedown', onDown);
    };
  }, [onClose]);

  // Another partner in the same card: start from a closed menu.
  useEffect(() => {
    setMenu(null);
    setQuery('');
    setForget(null);
    forgetReq.current = null;
  }, [partner.id]);

  const levels = partner.efforts.map((e) => ({ value: e, label: e }));
  const hasEffort = partner.efforts.length > 0;
  const shown = query.trim() ? partner.models.filter((m) => `${m} ${modelName(m)}`.toLowerCase().includes(query.trim().toLowerCase())) : partner.models;
  const canForget = !!teamId && !!serviceBridge()?.forgetPartner;
  // A real click following hover should keep the panel open. Keyboard and touch
  // still toggle, and a second deliberate click can close it.
  const fromHover = useRef<Menu>(null);
  const hoverOpen = (m: 'models' | 'effort') => (event: React.MouseEvent<HTMLButtonElement>) => {
    if (menu === m || !window.matchMedia?.('(hover: hover)').matches || sub.side === 'below') return;
    if (getComputedStyle(event.currentTarget.parentElement!).position === 'static') return;
    fromHover.current = m;
    setMenu(m);
  };
  const togglePanel = (m: 'models' | 'effort') => (event: React.MouseEvent<HTMLButtonElement>) => {
    const justHovered = fromHover.current === m && event.detail > 0;
    fromHover.current = null;
    setMenu(menu === m && !justHovered ? 'root' : m);
  };

  const doForget = async () => {
    const b = serviceBridge();
    if (!teamId || !b?.forgetPartner) return;
    forgetReq.current ??= crypto.randomUUID();
    setForget('busy');
    const r = await withRetry(() => b.forgetPartner!(teamId, partner.id, forgetReq.current!));
    if (r.ok) {
      forgetReq.current = null;
      return setForget('done');
    }
    if (r.code === 'REQUEST_ID_REUSED') forgetReq.current = null;
    setForget(r.status === 409 && r.code !== 'REQUEST_ID_REUSED' ? 'working' : 'failed');
  };

  return (
    <>
      {/* Phone-only dim layer behind the card (hidden by CSS on desktop / tablet); tapping it closes the card. */}
      <div className="partner-card-scrim" aria-hidden="true" onClick={onClose} />
      <div ref={ref} className="partner-card" role="dialog" aria-label={partner.nickname}>
      {choices && choices.length > 1 && onSwitch ? (
        <div className="partner-card-switch" role="tablist" aria-label={t('partner.model')}>
          {choices.map((p) => (
            <button
              key={p.id}
              type="button"
              role="tab"
              aria-selected={p.id === partner.id}
              className={p.id === partner.id ? 'active' : undefined}
              title={p.nickname}
              onClick={() => onSwitch(p.id)}
            >
              <PartnerBadge partner={p} />
              <span>{p.nickname}</span>
            </button>
          ))}
        </div>
      ) : null}
      <div className="partner-card-head">
        <PartnerBadge partner={partner} size="md" />
        <div className="partner-card-id">
          <div className="p-name" title={partner.nickname}>{partner.nickname}</div>
          <div className={`p-sub p-sub-${shownStatus.status}`}>
            {partner.product} · {statusText(shownStatus, t)}
          </div>
        </div>
        {partner.provider === 'deepseek' ? <DeepseekWindowTag /> : <QuotaRing quota={partner.quota} size={34} label />}
      </div>

      <div className="pc-section">
        <div className="pc-label">{t('partner.model')}</div>
        <div className="pc-menu-wrap">
          <button
            type="button"
            className={`pc-pill${menu ? ' open' : ''}`}
            aria-haspopup="menu"
            aria-expanded={menu !== null}

            onClick={() => setMenu(menu ? null : 'root')}
          >
            <EffortOrbit effort={partner.effort} />
            <span className="pc-pill-text">
              {modelName(partner.model)}
              {hasEffort ? ` · ${effortLabel(partner.effort)}` : ''}
            </span>
            <Chevron />
          </button>
          {menu ? (
            <div className={`pc-menu${sub.side === 'below' && (menu === 'models' || menu === 'effort') ? ' stacked' : ''}`} role="menu" aria-label={partner.nickname}>
              <button
                type="button"
                role="menuitem"
                aria-haspopup="true"
                aria-expanded={menu === 'models'}
                className={menu === 'models' ? 'active' : undefined}
                onMouseEnter={hoverOpen('models')}
                onClick={togglePanel('models')}
              >
                <span>{t('partner.model')}</span>
                <span className="pc-menu-val">{modelName(partner.model)}</span>
                <Chevron dir="right" />
              </button>
              {hasEffort ? (
                <button
                  type="button"
                  role="menuitem"
                  aria-haspopup="true"
                  aria-expanded={menu === 'effort'}
                  className={menu === 'effort' ? 'active' : undefined}
                  onMouseEnter={hoverOpen('effort')}
                  onClick={togglePanel('effort')}
                >
                  <span>{t('partner.effort')}</span>
                  <span className="pc-menu-val">{effortLabel(partner.effort)}</span>
                  <Chevron dir="right" />
                </button>
              ) : null}

              {menu === 'models' ? (
                <div ref={sub.ref} className={`pc-sub pc-sub-models ${sub.side}`} role="menu" aria-label={t('partner.modelFor', { name: partner.nickname })}>
                  {partner.models.length > 8 ? (
                    <input
                      className="pc-search"
                      value={query}
                      placeholder={t('partner.searchModels')}
                      aria-label={t('partner.searchModels')}
                      onChange={(e) => setQuery(e.target.value)}
                    />
                  ) : null}
                  <div className="pc-sub-list">
                    {shown.map((m) => (
                      <button
                        key={m}
                        type="button"
                        role="menuitemradio"
                        aria-checked={m === partner.model}
                        className={m === partner.model ? 'active' : undefined}
                        onClick={() => {
                          setModel(partner.id, m);
                          setMenu(null);
                          setQuery('');
                        }}
                      >
                        <span className="pc-check" aria-hidden="true">
                          {m === partner.model ? '✓' : ''}
                        </span>
                        {modelName(m)}
                      </button>
                    ))}
                  </div>
                </div>
              ) : null}
              {menu === 'effort' && hasEffort ? (
                <div ref={sub.ref} className={`pc-sub pc-sub-effort ${sub.side}`}>
                  {/* Key by model: a new model can offer different levels, so the slider starts fresh. */}
                  <EffortSlider
                    key={`${partner.id}/${partner.model}`}
                    codexScope={partner.id === 'codex' ? teamId ?? null : undefined}
                    brand={BRAND[partner.provider]}
                    modelLabel={modelName(partner.model)}
                    levels={levels}
                    value={partner.effort}
                    onChange={(v) => setEffort(partner.id, v as Effort)}
                    onModelClick={() => setMenu('models')}
                  />
                </div>
              ) : null}
            </div>
          ) : null}
        </div>
      </div>

      {teamId ? (
        <div className="pc-forget">
          {forget === 'confirm' ? (
            <div className="pc-forget-confirm" role="alertdialog" aria-label={t('partner.forget')}>
              <span>{t('partner.forgetConfirm', { name: partner.nickname })}</span>
              <div className="pc-forget-actions">
                <button type="button" className="btn sm" onClick={() => setForget(null)}>
                  {t('common.cancel')}
                </button>
                <button type="button" className="btn danger-soft sm" onClick={() => void doForget()}>
                  {t('partner.forget')}
                </button>
              </div>
            </div>
          ) : (
            <button
              type="button"
              className="pc-forget-btn"
              disabled={!canForget || forget === 'busy'}
              onClick={() => setForget('confirm')}
            >
              {t('partner.forget')}
            </button>
          )}
          {forget === 'done' ? (
            <p className="pc-forget-msg ok" role="status">
              {t('partner.forgetDone', { name: partner.nickname })}
            </p>
          ) : forget === 'working' || forget === 'failed' ? (
            <p className="pc-forget-msg warn" role="alert">
              {forget === 'working' ? t('partner.forgetWorking', { name: partner.nickname }) : t('partner.forgetFailed')}
            </p>
          ) : (
            <p className="pc-forget-desc">{t('partner.forgetDesc')}</p>
          )}
        </div>
      ) : null}
      <p className="partner-card-note">{t(teamId ? 'partner.teamOnly' : 'partner.newTeamNote')}</p>
    </div>
    </>
  );
}

/** Row of partner chips for a team header. Clicking an avatar opens its PartnerCard. */
export function PartnerChipBar({ partners, teamId, channel }: { partners: Partner[]; teamId: string; channel?: Channel | null }) {
  const { t } = useI18n();
  const modelName = useModelName();
  const [open, setOpen] = useState<string | null>(null);
  // Only this team's asks decide「等你确认·N」in its partner bar.
  const waiting = useWaitingByPartner(channel ? [channel.id] : []);
  useTeamOverrideSync(teamId, partners.map((p) => p.id));
  // S244: both quota windows (5-hour + weekly) for each member chip; follows the existing pulse refresh.
  const pulse = usePulse();
  const now = Date.now();
  const preview = useQuotaPreview(teamId, partners, channel, pulse?.quota ?? []);
  return (
    <div className="partner-chip-bar">
      {preview.popup}
      {partners.map((p) => {
        const wait = waiting[p.id] ?? 0;
        const mood = partnerMood(p.status, p.quota);
        return (
          <div key={p.id} className="partner-chip-wrap">
            <button
              type="button"
              className={`partner-chip${open === p.id ? ' active' : ''}`}
              aria-haspopup="dialog"
              aria-expanded={open === p.id}
              aria-label={t('partner.openCard', { name: teamDisplayName(channel, p) })}
              title={modelName(p.model)}
              aria-describedby={preview.describedBy(p.id)}
              onFocus={e => {
                const anchor = e.currentTarget.querySelector<HTMLElement>('.team-quota');
                if (anchor && e.currentTarget.matches(':focus-visible') && !open) preview.show(p.id, anchor);
              }}
              onBlur={preview.dismiss}
              onClick={() => { preview.dismiss(); setOpen((cur) => (cur === p.id ? null : p.id)); }}
            >
              <span className="partner-chip-avatar" data-mood={mood ?? undefined}>
                <PartnerBadge partner={p} />
                {mood ? (
                  <PartnerMoodGlyph mood={mood} label={t(mood === 'sleeping' ? 'team.mood.sleeping' : 'team.mood.tired')} />
                ) : null}
              </span>
              <span className="partner-chip-name">{teamDisplayName(channel, p)}</span>
              <span className="partner-chip-model" title={p.model}>{modelName(p.model)}</span>
              <PartnerStatusDot status={p.status} waiting={wait} showText />
              <TeamQuotaMini partner={p} preview={preview} pair={quotaWindowsOf(p.id, p.quota, pulse?.quota ?? [], now)} />
            </button>
            {open === p.id ? <PartnerCard partner={p} teamId={teamId} waiting={wait} onClose={() => setOpen(null)} /> : null}
          </div>
        );
      })}
    </div>
  );
}
