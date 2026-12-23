import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useI18n } from '@/i18n';
import { QuotaRing } from '@/components/Partner';
import { MeteredLabel } from '@/components/MeteredLabel';
import type { Partner, QuotaWindow } from '@/mock/data';
import { quotaLastObserved, quotaWindowsOf } from '@/lib/partnerSettings';
import type { QuotaWindows } from '@/lib/partnerSettings';
import { usePulse } from '@/lib/host';
import type { QuotaRow } from '../../../../../protocol/index';
import type { Channel } from '../../../../../protocol/index';
import { teamDisplayName } from '@/lib/teams';

// S244b: the team member chip only shows ONE compact item — a QuotaRing plus the used %
// of the "tighter" window (higher used %; a stale/missing window gives way to the one with data).
// Both windows are spelled out in full in `title` and `aria-label`. Stale or missing numbers show「—」
// and are never treated as "plenty left".

function usableQuota(q: QuotaWindow): boolean {
  return q.kind !== 'metered' && q.usedPercent !== null && q.staleMinutes === undefined;
}

function quotaLevel(q: QuotaWindow): 'ok' | 'mid' | 'low' {
  const left = Math.round(Math.max(0, Math.min(100, 100 - (q.usedPercent ?? 0))));
  return left <= 10 ? 'low' : left <= 30 ? 'mid' : 'ok';
}

function clampUsed(q: QuotaWindow): number {
  return Math.round(Math.max(0, Math.min(100, q.usedPercent as number)));
}

/** Compact quota display for a team member chip (S244b). */
export function TeamQuotaMini({ pair, preview, partner }: {
  pair: QuotaWindows;
  preview?: ReturnType<typeof useQuotaPreview>;
  partner?: Partner;
}) {
  const { t } = useI18n();
  type WindowKind = 'h5' | 'week';
  const windows: Array<{ kind: WindowKind; quota: QuotaWindow; label: string }> = [
    { kind: 'h5', quota: pair.h5, label: t('team.quotaH5') },
    { kind: 'week', quota: pair.week, label: t('team.quotaWeek') },
  ];

  const describe = (w: { quota: QuotaWindow; label: string }): string => {
    if (usableQuota(w.quota)) return t('team.quotaUsed', { window: w.label, percent: clampUsed(w.quota) });
    if (w.quota.staleMinutes !== undefined) return t('team.quotaStale', { window: w.label });
    return t('team.quotaNoData', { window: w.label });
  };
  const full = `${describe(windows[0])}${t('team.quotaSep')}${describe(windows[1])}`;

  const usable = windows.filter((w) => usableQuota(w.quota));
  // Tighter window first = higher used %; ties keep the 5-hour window.
  const picked = usable.length === 0
    ? null
    : usable.reduce((best, w) => (clampUsed(w.quota) > clampUsed(best.quota) ? w : best));

  return (
    <span className="team-quota" data-testid="team-quota" title={preview ? '' : full} aria-label={full}
      onMouseEnter={preview && partner ? e => preview.show(partner.id, e.currentTarget) : undefined}
      onMouseLeave={preview?.leave}>
      {picked ? (
        <span
          className="team-quota-item"
          data-window={picked.kind}
          data-level={quotaLevel(picked.quota)}
        >
          <QuotaRing quota={picked.quota} size={14} nativeTip={!preview} />
          <span className="team-quota-pct">{`${clampUsed(picked.quota)}%`}</span>
        </span>
      ) : (
        <span className="team-quota-item" data-level="none">
          <span className="team-quota-pct">—</span>
        </span>
      )}
    </span>
  );
}

// One popup for the whole bar. Render outside the scrolling chip list and glass title bar.
export function useQuotaPreview(scope: string, partners: Partner[], channel: Channel | null | undefined, rows: QuotaRow[]) {
  const [tip, setTip] = useState<{ scope: string; id: string; anchor: HTMLElement } | null>(null);
  const id = useId();
  const closeTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const stay = useCallback(() => {
    if (closeTimer.current !== null) clearTimeout(closeTimer.current);
    closeTimer.current = null;
  }, []);
  const dismiss = useCallback(() => { stay(); setTip(null); }, [stay]);
  const leave = () => { stay(); closeTimer.current = setTimeout(dismiss, 120); };
  const show = (partnerId: string, anchor: HTMLElement) => {
    stay();
    setTip({scope, id: partnerId, anchor});
  };
  const partner = tip?.scope === scope && partners.find(p => p.id === tip.id);
  useEffect(() => {
    if (!tip) return;
    if (!partner || !tip.anchor.isConnected) { dismiss(); return; }
    const key = (e: KeyboardEvent) => { if (e.key === 'Escape') dismiss(); };
    // Incoming messages can scroll the feed while the pointer is still on the ring.
    const scroll = (e: Event) => {
      if (!(e.target instanceof Element) || e.target.contains(tip.anchor)) dismiss();
    };
    window.addEventListener('scroll', scroll, true);
    window.addEventListener('resize', dismiss);
    window.addEventListener('blur', dismiss);
    window.addEventListener('keydown', key);
    window.addEventListener('pointerdown', dismiss);
    return () => {
      stay();
      window.removeEventListener('scroll', scroll, true);
      window.removeEventListener('resize', dismiss);
      window.removeEventListener('blur', dismiss);
      window.removeEventListener('keydown', key);
      window.removeEventListener('pointerdown', dismiss);
    };
  }, [tip, !!partner, stay, dismiss]);
  const popup = tip && partner ? createPortal(
    <QuotaPreview id={id} name={teamDisplayName(channel, partner)} partner={partner} anchor={tip.anchor}
      rows={rows} stay={stay} leave={leave} />, document.body) : null;
  return { show, leave, dismiss, popup, describedBy: (key: string) => key === tip?.id && partner ? id : undefined };
}

function QuotaPreview({ id, name, partner, anchor, rows, stay, leave }: {
  id: string; name: string; partner: Partner; anchor: HTMLElement; rows: QuotaRow[]; stay: () => void; leave: () => void;
}) {
  const { t } = useI18n();
  const ref = useRef<HTMLDivElement>(null);
  const [, tick] = useState(0);
  useEffect(() => {
    const timer = setInterval(() => tick(n => n + 1), 15000);
    return () => clearInterval(timer);
  }, []);
  const now = Date.now();
  const pair = quotaWindowsOf(partner.id, partner.quota, rows, now);
  const observed = quotaLastObserved(partner.id, rows, now);
  const minutes = observed === undefined ? null : Math.max(0, Math.floor((now - observed) / 60000));
  useLayoutEffect(() => {
    const box = ref.current!;
    const a = anchor.getBoundingClientRect();
    const {width, height} = box.getBoundingClientRect();
    const center = a.left + a.width / 2;
    const left = Math.max(8, Math.min(window.innerWidth - width - 8, center - width / 2));
    const above = a.bottom + 12 + height > window.innerHeight - 8 && a.top > window.innerHeight - a.bottom;
    const top = above ? a.top - 12 - height : a.bottom + 12;
    box.dataset.above = String(above);
    box.style.left = left + 'px';
    box.style.top = Math.max(8, Math.min(window.innerHeight - height - 8, top)) + 'px';
    box.style.setProperty('--arrow-x', Math.max(16, Math.min(width - 16, center - left)) + 'px');
  });
  return <div id={id} ref={ref} className="team-quota-tip" role="tooltip" onMouseEnter={stay} onMouseLeave={leave}>
    <div className="qt-body">
      <strong>{t('team.quotaTitle', { name })}</strong>
      {partner.quota.kind === 'metered' ? <div><MeteredLabel provider={partner.provider} /></div> : <>
        {(['h5','week'] as const).map(kind => {
          const q = pair[kind];
          const used = usableQuota(q) ? clampUsed(q) : null;
          const label = t(kind === 'h5' ? 'team.quotaH5' : 'team.quotaWeek');
          return <div key={kind} className="qt-window">
            <span>{label}</span>
            <span className="qt-track" data-level={used === null ? 'none' : quotaLevel(q)}
              role="meter" aria-label={label} aria-valuemin={0} aria-valuemax={100} aria-valuenow={used ?? undefined}
              aria-hidden={used === null ? true : undefined}>
              {used !== null && <i style={{width: used + '%'}} />}
            </span>
            <b>{used === null ? '—' : used + '%'}</b>
            <small>{used === null ? t(q.staleMinutes === undefined ? 'team.quotaNoWindow' : 'team.quotaOld')
              : q.resetsAt === undefined ? t('team.quotaBoardNoReset')
              : t('team.quotaBoardReset', {time: formatResetTime(q.resetsAt, now)})}</small>
          </div>;
        })}
        <footer>{minutes === null ? t('team.quotaUnavailable') : minutes === 0 ? t('team.quotaUpdated') : t('team.quotaLast', {minutes})}</footer>
      </>}
    </div>
  </div>;
}

// ---------------------------------------------------------------------------
// S277 (#79): team quota overview board. One row per team member: the tighter
// window's used %, its reset time, and a short flag. Staleness comes from
// quotaWindowsOf (shared/quotaAge.ts), so stale or missing numbers never count
// as "plenty left" and always sort to the bottom.

export type TeamQuotaFlag = 'ok' | 'low' | 'stop' | 'stale' | 'none';

export interface TeamQuotaRow {
  partner: Partner;
  kind: 'h5' | 'week' | null;
  usedPercent: number | null;
  remaining: number | null;
  resetsAt?: number;
  flag: TeamQuotaFlag;
}

function formatResetTime(at: number, now: number): string {
  const d = new Date(at);
  const hm = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  return new Date(now).toDateString() === d.toDateString() ? hm : `${d.getMonth() + 1}/${d.getDate()} ${hm}`;
}

/** Pure helper for the board (kept exported so tests can check ordering and flags). */
export function teamQuotaRows(partners: Partner[], rows: QuotaRow[], now: number): TeamQuotaRow[] {
  const list = partners.map((partner) => {
    const pair = quotaWindowsOf(partner.id, partner.quota, rows, now);
    const windows: Array<{ kind: 'h5' | 'week'; q: QuotaWindow }> = [
      { kind: 'h5', q: pair.h5 },
      { kind: 'week', q: pair.week },
    ];
    const usable = windows.filter((w) => usableQuota(w.q));
    if (usable.length === 0) {
      const stale = windows.find((w) => w.q.staleMinutes !== undefined);
      if (stale) {
        return { partner, kind: stale.kind, usedPercent: null, remaining: null, flag: 'stale' as const };
      }
      return { partner, kind: null, usedPercent: null, remaining: null, flag: 'none' as const };
    }
    // Tighter window = higher used %; ties keep the 5-hour window (same as TeamQuotaMini).
    const picked = usable.reduce((best, w) => (clampUsed(w.q) > clampUsed(best.q) ? w : best));
    const used = clampUsed(picked.q);
    const flag: TeamQuotaFlag = used >= 90 ? 'stop' : used >= 70 ? 'low' : 'ok';
    return {
      partner,
      kind: picked.kind,
      usedPercent: used,
      remaining: 100 - used,
      ...(picked.q.resetsAt !== undefined ? { resetsAt: picked.q.resetsAt } : {}),
      flag,
    };
  });
  const rank = (f: TeamQuotaFlag): number => (f === 'stale' ? 1 : f === 'none' ? 2 : 0);
  return list
    .map((r, index) => ({ r, index }))
    .sort((a, b) => {
      const ra = rank(a.r.flag);
      const rb = rank(b.r.flag);
      if (ra !== rb) return ra - rb;
      if (ra === 0) {
        const diff = (b.r.remaining ?? 0) - (a.r.remaining ?? 0);
        if (diff !== 0) return diff;
      }
      return a.index - b.index;
    })
    .map((x) => x.r);
}

export interface TeamQuotaCounts {
  stop: number;
  low: number;
  stale: number;
  none: number;
}

/** S277b: counts behind the one-line summary of the collapsed board. */
export function teamQuotaCounts(rows: TeamQuotaRow[]): TeamQuotaCounts {
  const c: TeamQuotaCounts = { stop: 0, low: 0, stale: 0, none: 0 };
  for (const r of rows) {
    if (r.flag === 'stop') c.stop++;
    else if (r.flag === 'low') c.low++;
    else if (r.flag === 'stale') c.stale++;
    else if (r.flag === 'none') c.none++;
  }
  return c;
}

/**
 * S277 (#79) / S277b: compact team quota board shown on the team page.
 * Collapsed by default: the <summary> shows one line (e.g. "团队额度 · 1 位先别派 · 2 位快用完"
 * or "团队额度 · 都还够用"); clicking it expands the per-member list.
 */
export function TeamQuotaBoard({ partners, channel }: { partners: Partner[]; channel?: Channel | null }) {
  const { t } = useI18n();
  const pulse = usePulse();
  const now = Date.now();
  if (partners.length === 0) return null;
  const rows = teamQuotaRows(partners, pulse?.quota ?? [], now);
  const counts = teamQuotaCounts(rows);
  const parts: string[] = [];
  if (counts.stop > 0) parts.push(t('team.quotaBoardSumStop', { n: counts.stop }));
  if (counts.low > 0) parts.push(t('team.quotaBoardSumLow', { n: counts.low }));
  if (counts.stale > 0) parts.push(t('team.quotaBoardSumStale', { n: counts.stale }));
  if (counts.none > 0) parts.push(t('team.quotaBoardSumNone', { n: counts.none }));
  const summary = parts.length > 0 ? parts.join(' · ') : t('team.quotaBoardAllGood');
  return (
    <details className="card team-quota-board" data-testid="team-quota-board">
      <summary className="team-quota-summary" data-testid="team-quota-summary">
        <span className="team-quota-title">{t('team.quotaBoardTitle')}</span>
        <span className="team-quota-sum">{` · ${summary}`}</span>
      </summary>
      <ul className="team-quota-rows">
        {rows.map((row) => {
          const name = teamDisplayName(channel, row.partner);
          const windowLabel =
            row.kind === 'h5' ? t('team.quotaH5') : row.kind === 'week' ? t('team.quotaWeek') : null;
          const flagLabel =
            row.flag === 'low'
              ? t('team.quotaBoardLow')
              : row.flag === 'stop'
                ? t('team.quotaBoardStop')
                : row.flag === 'stale'
                  ? t('team.quotaBoardStale')
                  : row.flag === 'none'
                    ? t('team.quotaBoardNone')
                    : null;
          const hasReset = row.flag === 'ok' || row.flag === 'low' || row.flag === 'stop';
          return (
            <li
              key={row.partner.id}
              className="team-quota-row"
              data-testid="team-quota-row"
              data-partner-id={row.partner.id}
              data-flag={row.flag}
            >
              <span className="team-quota-name">{name}</span>
              {windowLabel ? <span className="team-quota-win">{windowLabel}</span> : null}
              {row.usedPercent !== null ? <span className="team-quota-pct">{`${row.usedPercent}%`}</span> : null}
              {hasReset ? (
                <span className="team-quota-reset" data-testid="team-quota-reset">
                  {row.resetsAt !== undefined
                    ? t('team.quotaBoardReset', { time: formatResetTime(row.resetsAt, now) })
                    : t('team.quotaBoardNoReset')}
                </span>
              ) : null}
              {flagLabel ? (
                <span className="team-quota-flag" data-testid="team-quota-flag">
                  {flagLabel}
                </span>
              ) : null}
            </li>
          );
        })}
      </ul>
    </details>
  );
}
