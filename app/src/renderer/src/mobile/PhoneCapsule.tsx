// S367 (step ①, phone app): a small capsule floats at the screen edge while
// partners are working or something waits for you. It can be dragged to either side (light buzz
// on pick-up, snap buzz on landing, spring back — same hook as the in-app pet), and a tap opens
// the team that needs you first, otherwise the first busy team. Hidden when nothing is going on.

import type { Locale } from '@/i18n';
import { usePetInlineDrag } from '@/lib/petInlineDrag';
import type { Progress } from '../../../shared/phone/wire';

export interface CapsuleSummary {
  running: number;
  waiting: number;
  /** room ref of the team a tap should open; null when no team has a room reference. */
  target: string | null;
}

/** Pure for tests: count busy partners and unexpired approvals over every team. */
export function capsuleSummary(data: Progress, now: number): CapsuleSummary {
  let running = 0;
  let waiting = 0;
  let waitingRef: string | null = null;
  let runningRef: string | null = null;
  for (const team of data.teams) {
    const lanes = team.lanes ?? [];
    const busy = lanes.length ? lanes.filter(lane => lane.runId).length : team.room?.summary?.running ?? 0;
    const asks = lanes.length
      ? lanes.reduce((n, lane) => n + (lane.approvals?.filter(card => card.expiresAt > now).length ?? 0), 0)
      : team.room?.summary?.approvals ?? 0;
    running += busy;
    waiting += asks;
    const ref = team.room?.ref ?? null;
    if (ref && asks > 0 && !waitingRef) waitingRef = ref;
    if (ref && busy > 0 && !runningRef) runningRef = ref;
  }
  return { running, waiting, target: waitingRef ?? runningRef };
}

const words: Record<Locale, { running: (n: number) => string; waiting: (n: number) => string; open: string }> = {
  'zh-CN': { running: n => `${n} 位在做事`, waiting: n => `等你 ${n}`, open: '打开需要你的团队' },
  'zh-TW': { running: n => `${n} 位在做事`, waiting: n => `等你 ${n}`, open: '打開需要你的團隊' },
  en: { running: n => `${n} working`, waiting: n => `${n} for you`, open: 'Open the team that needs you' },
  ja: { running: n => `${n} 人作業中`, waiting: n => `確認待ち ${n}`, open: '確認が必要なチームを開く' },
};

export function PhoneCapsule({ data, locale, now, onOpen }: { data: Progress; locale: Locale; now: number; onOpen: (ref: string) => void }) {
  const anchor = usePetInlineDrag();
  const { running, waiting, target } = capsuleSummary(data, now);
  if (running === 0 && waiting === 0) return null;
  const w = words[locale] ?? words.en;
  return (
    <div className="pet-inline-anchor phone-capsule-anchor" ref={anchor}>
      <button type="button" className="pet-capsule phone-capsule" aria-label={w.open} data-waiting={waiting > 0}
        disabled={!target} onClick={() => { if (target) onOpen(target); }}>
        {running > 0 && <span className="phone-capsule-run"><i aria-hidden="true" />{w.running(running)}</span>}
        {waiting > 0 && <span className="phone-capsule-ask">{w.waiting(waiting)}</span>}
      </button>
    </div>
  );
}
