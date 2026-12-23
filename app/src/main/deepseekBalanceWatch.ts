// S401: DeepSeek 余额快照的触发时机。
//
// - 每天一次：start() 后先 tick 一次，之后每小时看一次「是否距上一笔满 24 小时」；
// - DeepSeek 伙伴每做完一轮（activityChanged + phase completed + partnerId deepseek）后一次；
// - 两次之间至少隔 10 分钟（这里先挡一次，存档本身也会再挡一次）；
// - 读写余额都用现成的 DeepSeek 金钥，金钥不进快照档也不写日志。

import type { Event } from '../../../protocol/index';
import { MIN_BALANCE_GAP_MS, type BalanceHistory, type RawBalance } from './deepseekBalanceHistory';

/** 多久看一次「今天是否还欠一次每日快照」。 */
export const BALANCE_CHECK_INTERVAL_MS = 60 * 60_000;
/** 会触发的 DeepSeek 伙伴 id。 */
export const DEEPSEEK_PARTNER_ID = 'deepseek';

export type BalanceFetchResult =
  | { ok: true; data: { balances: readonly RawBalance[] } }
  | { ok: false; code: string };

export interface BalanceWatcherDeps {
  history: BalanceHistory;
  /** 存着的 DeepSeek 金钥；没有就 null。 */
  apiKey: () => string | null;
  /** 真的去读余额（主进程注入 fetchDeepseekBalance，测试注入假回应）。 */
  fetchBalance: (key: string) => Promise<BalanceFetchResult>;
  now?: () => number;
  checkIntervalMs?: number;
}

export interface BalanceWatcher {
  /** 收到服务事件时调用；只有 DeepSeek 伙伴做完一轮才会试着记一笔。 */
  onEvent(ev: Event): void;
  /** 每日一次：距上一笔满 24 小时才去读余额。 */
  tick(): Promise<void>;
  /** 不管每日安排，试着读一次并记下（仍受 10 分钟间隔限制）。 */
  snapshot(): Promise<void>;
  start(): void;
  stop(): void;
}

export function createBalanceWatcher(deps: BalanceWatcherDeps): BalanceWatcher {
  const now = deps.now ?? (() => Date.now());
  let timer: ReturnType<typeof setInterval> | null = null;
  let inFlight: Promise<void> | null = null;

  const snapshot = (): Promise<void> => {
    if (inFlight) return inFlight;
    inFlight = (async () => {
      try {
        const key = deps.apiKey();
        if (!key) return;
        const points = await deps.history.read();
        const last = points[points.length - 1];
        if (last && now() - last.at < MIN_BALANCE_GAP_MS) return;
        const r = await deps.fetchBalance(key);
        if (!r.ok) return;
        // 读余额途中金钥被换掉（或删掉）：可能已经是另一个账号，这笔读数丢掉不记。
        if (deps.apiKey() !== key) return;
        await deps.history.record(r.data.balances, now());
      } catch {
        // 读余额或写快照失败都不打扰任何人。
      }
    })().finally(() => {
      inFlight = null;
    });
    return inFlight;
  };

  const tick = async (): Promise<void> => {
    try {
      if (await deps.history.dueForDaily(now())) await snapshot();
    } catch {
      // 同上：失败就等下一轮。
    }
  };

  return {
    snapshot,
    tick,
    onEvent(ev: Event) {
      if (!ev || ev.kind !== 'activityChanged') return;
      const act = ev.activity;
      if (!act || act.phase !== 'completed' || act.partnerId !== DEEPSEEK_PARTNER_ID) return;
      void snapshot();
    },
    start() {
      if (timer) return;
      timer = setInterval(() => void tick(), deps.checkIntervalMs ?? BALANCE_CHECK_INTERVAL_MS);
      (timer as { unref?: () => void }).unref?.();
      void tick();
    },
    stop() {
      if (timer) clearInterval(timer);
      timer = null;
    },
  };
}

/** 主进程里正在用的那一个（由 registerProviderIpc 设好；没设就什么都不做）。 */
let active: BalanceWatcher | null = null;

export function setBalanceWatcher(watcher: BalanceWatcher | null): void {
  if (active && active !== watcher) active.stop();
  active = watcher;
}

/** 服务事件流接到后顺手调用：是 DeepSeek 伙伴做完一轮就试着记一笔余额快照。 */
export function noteBalanceEvent(ev: Event): void {
  active?.onEvent(ev);
}
