// S417: Telegram 备用入口的核心桥接（不接线、不做画面；时间、sleep、随机都可在测试注入）。
//
// createTelegramBridge({ client, store, onText, onChoice }) → { start, stop, notify, ... }
// - 轮询 getUpdates（长轮询 25 秒由 client 负责），断线按 1、2、5、10、30 秒重试、不放弃；
//   UNAUTHORIZED 与 CONFLICT 停下并回报状态；stop() 立刻中断正在等的请求。
// - update 的 offset 先落盘（store.setOffset）才交出消息，重启后不会重复派活。
// - 只交出已配对者私聊的纯文字（≤ 4000 字，超过回一句太长）；没配对的人发什么都不回应。
// - notify() 只送提醒文字与不可批准的按钮（callback_data 只放随机编号，10 分钟过期、只能按一次、
//   按的人核对 userId）；每分钟最多送 20 条，超过的合并成一条「还有 N 条」。

import type {
  TelegramCallbackQuery,
  TelegramClient,
  TelegramErrorCode,
  TelegramMessage,
  TelegramUpdate,
} from './client';
import { createTelegramPairing, type BeginPairingResult, type PendingPairCode } from './pairing';
import type { TelegramPairing, TelegramStore, TelegramStoreCode } from './store';

export const MAX_ON_TEXT = 4000;
export const MAX_NOTIFY_TEXT = 4096;
export const TRUNCATED_SUFFIX = '\n…（内容过长，已截断）';
export const BUTTON_TTL_MS = 10 * 60_000;
export const RATE_LIMIT_MAX = 20;
export const RATE_LIMIT_WINDOW_MS = 60_000;
export const RETRY_DELAYS_MS: readonly number[] = [1000, 2000, 5000, 10000, 30000];

export const PAIR_CONFIRM_TEXT = '配对成功。现在可以在这里给 Tellurion 发消息了；通知只会发到这个对话。';
export const TOO_LONG_TEXT = `文字太长了（最多 ${MAX_ON_TEXT} 字），这次没有处理。`;

/** A computer that was off must not start hours-old work when it comes back. */
export const STALE_MESSAGE_MS = 10 * 60_000;
export const STALE_TEXT = '这句话是电脑没连上时发的，没有处理。还需要的话请再发一次。';

export interface TelegramBridgeTexts {
  paired: string;
  tooLong: string;
  stale: string;
  truncated: string;
  more(n: number): string;
}
const DEFAULT_TEXTS: TelegramBridgeTexts = {
  paired: PAIR_CONFIRM_TEXT,
  tooLong: TOO_LONG_TEXT,
  stale: STALE_TEXT,
  truncated: TRUNCATED_SUFFIX,
  more: (n) => `还有 ${n} 条`,
};

export interface TelegramNotifyButton {
  text: string;
  value: string;
}

export interface TelegramBridgeStatus {
  state: 'idle' | 'running' | 'retrying' | 'stopped';
  /** retrying 时的错误代码；stopped 时的原因（错误代码或 'STOPPED' / 'STORAGE' 等）。 */
  reason?: string;
  /** retrying 时下一次重试前等多久（毫秒）。 */
  delayMs?: number;
}

export type TelegramStartResult = { ok: true } | { ok: false; code: TelegramStoreCode | string };

export type TelegramNotifyResult =
  | { ok: true; merged?: true }
  | { ok: false; reason: 'NOT_PAIRED' | 'STOPPED' | 'BAD_REQUEST'; code?: TelegramErrorCode };

export interface TelegramBridgeOptions {
  client: Pick<TelegramClient, 'getUpdates' | 'sendMessage' | 'answerCallbackQuery'>;
  store: Pick<TelegramStore, 'getState' | 'setPairing' | 'setOffset' | 'clearPairing'>;
  onText?: (text: string, messageId: number) => void | Promise<void>;
  onChoice?: (value: string, messageId: number) => void | Promise<void>;
  now?: () => number;
  /** 可注入；默认有 abort 感知的 setTimeout。可拒绝（例如被取消）时由 bridge 忽略。 */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  /** 配对码每一位的随机数（0–9）；默认 crypto.randomInt。 */
  digit?: () => number;
  /** 按钮 callback_data 的随机编号产生器；默认 crypto.randomBytes(8).hex。 */
  buttonId?: () => string;
  onStatus?: (status: TelegramBridgeStatus) => void;
  /** Read for every message, so a language change applies at once. */
  texts?: () => TelegramBridgeTexts;
}

export interface TelegramBridge {
  start(): Promise<TelegramStartResult>;
  stop(): Promise<void>;
  notify(text: string, buttons?: TelegramNotifyButton[]): Promise<TelegramNotifyResult>;
  status(): TelegramBridgeStatus;
  // 配对用（画面接线用得到）
  beginPairing(): BeginPairingResult;
  pairingCode(): PendingPairCode | null;
  cancelPairing(): void;
  unpair(): Promise<boolean>;
  getPaired(): TelegramPairing | null;
}

interface ButtonEntry {
  value: string;
  createdAt: number;
  messageId: number | null;
}

function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise<void>((resolve) => {
    if (signal?.aborted) {
      resolve();
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function defaultButtonId(): string {
  // 避免顶层 import node:crypto 之外的多余依赖；这里用 WebCrypto 也可，但 main 进程 Node 的 randomUUID 足够随机。
  // 16 个十六进制字符（8 bytes）。
  const bytes = new Uint8Array(8);
  globalThis.crypto.getRandomValues(bytes);
  let out = '';
  for (const b of bytes) out += b.toString(16).padStart(2, '0');
  return out;
}

function truncateNotifyText(text: string, suffix: string): string {
  if (text.length <= MAX_NOTIFY_TEXT) return text;
  let cut = text.slice(0, MAX_NOTIFY_TEXT - suffix.length);
  // 不要把代理对切成两半。
  const last = cut.charCodeAt(cut.length - 1);
  if (last >= 0xd800 && last <= 0xdbff) cut = cut.slice(0, -1);
  return cut + suffix;
}

export function createTelegramBridge(options: TelegramBridgeOptions): TelegramBridge {
  const { client, store } = options;
  const now = options.now ?? Date.now;
  const texts = options.texts ?? (() => DEFAULT_TEXTS);
  const sleepImpl = options.sleep ?? defaultSleep;
  const nextButtonId = options.buttonId ?? defaultButtonId;
  const pairing = createTelegramPairing({ now, digit: options.digit });

  let offset = 0;
  let stopRequested = false;
  let statusState: TelegramBridgeStatus = { state: 'idle' };
  let lifeCtrl: AbortController | null = null;
  let loopPromise: Promise<void> | null = null;

  const buttons = new Map<string, ButtonEntry>();
  /** 最近一分钟内实际送出的 sendMessage 时间戳（只算 notify 的群发）。 */
  const sendTimes: number[] = [];
  let overflow = 0;
  let staleToldAt = Number.NEGATIVE_INFINITY;
  let flushing = false;

  const setStatus = (next: TelegramBridgeStatus) => {
    statusState = next;
    try {
      options.onStatus?.({ ...next });
    } catch {
      /* 状态回调不能弄坏轮询 */
    }
  };

  const finishStopped = (reason: string, ctrl?: AbortController) => {
    setStatus({ state: 'stopped', reason });
    try {
      ctrl?.abort();
    } catch {
      /* ignore */
    }
  };

  const pruneButtons = (): void => {
    const t = now();
    for (const [id, entry] of buttons) {
      if (t - entry.createdAt >= BUTTON_TTL_MS) buttons.delete(id);
    }
  };

  const handleMessage = async (msg: TelegramMessage, ctrl: AbortController): Promise<void> => {
    if (!pairing.getPaired()) {
      const outcome = pairing.submit(msg);
      if (outcome.kind !== 'paired') return; // 没配对的人发什么都不回应
      const saved = await store.setPairing(outcome.pairing);
      if (!saved.ok) {
        pairing.setPaired(null);
        finishStopped(saved.code, ctrl);
        return;
      }
      // 配对成功：给刚配对的人一句确认（仅此一次）。
      try {
        await client.sendMessage({
          chatId: outcome.pairing.chatId,
          text: texts().paired,
          signal: ctrl.signal,
        });
      } catch {
        /* ignore */
      }
      return;
    }

    if (!pairing.isPairedMessage(msg)) return; // 群组、频道、转发、别人、bot 一律忽略
    const text = msg.text;
    if (typeof text !== 'string' || text.trim().length === 0) return; // 只交纯文字
    const paired = pairing.getPaired();
    if (!paired) return;
    if (now() - msg.date * 1000 > STALE_MESSAGE_MS) {
      // Say it once for a whole backlog.
      if (now() - staleToldAt < RATE_LIMIT_WINDOW_MS) return;
      staleToldAt = now();
      await client.sendMessage({ chatId: paired.chatId, text: texts().stale, signal: ctrl.signal }).catch(() => undefined);
      return;
    }
    if (text.length > MAX_ON_TEXT) {
      try {
        await client.sendMessage({ chatId: paired.chatId, text: texts().tooLong, signal: ctrl.signal });
      } catch {
        /* ignore */
      }
      return;
    }
    try {
      await options.onText?.(text, msg.messageId);
    } catch {
      /* onText 出错不能弄坏轮询 */
    }
  };

  const handleCallback = async (cq: TelegramCallbackQuery, ctrl: AbortController): Promise<void> => {
    const allowed = pairing.isPairedUser({
      chatId: cq.chatId,
      chatType: cq.chatType,
      userId: cq.userId,
      userIsBot: cq.userIsBot,
    });
    if (!allowed) return; // 没配对的人按什么都不回应
    pruneButtons();
    const data = cq.data;
    let entry: ButtonEntry | undefined;
    if (typeof data === 'string' && data.length > 0) {
      entry = buttons.get(data);
      if (entry) buttons.delete(data); // 只能按一次：先删再交出去
    }
    try {
      await client.answerCallbackQuery({ callbackQueryId: cq.callbackQueryId, signal: ctrl.signal });
    } catch {
      /* ignore */
    }
    if (!entry) return; // 过期、按过、编号不对：只清掉转圈
    const messageId = entry.messageId ?? 0;
    try {
      await options.onChoice?.(entry.value, messageId);
    } catch {
      /* ignore */
    }
  };

  const handleUpdate = async (update: TelegramUpdate, ctrl: AbortController): Promise<void> => {
    if ('message' in update && update.message) {
      await handleMessage(update.message, ctrl);
      return;
    }
    if ('callbackQuery' in update && update.callbackQuery) {
      await handleCallback(update.callbackQuery, ctrl);
      return;
    }
  };

  const loop = async (ctrl: AbortController): Promise<void> => {
    let failures = 0;
    setStatus({ state: 'running' });
    while (!ctrl.signal.aborted && !stopRequested) {
      const res = await client.getUpdates({ offset, signal: ctrl.signal });
      if (ctrl.signal.aborted || stopRequested) return;
      if (!res.ok) {
        if (res.aborted) return;
        if (res.code === 'UNAUTHORIZED' || res.code === 'CONFLICT') {
          finishStopped(res.code, ctrl);
          return;
        }
        let delay: number;
        if (res.code === 'RATE_LIMITED') {
          const seconds = typeof res.retryAfter === 'number' && Number.isFinite(res.retryAfter) ? res.retryAfter : 1;
          delay = Math.max(1000, Math.ceil(seconds * 1000));
        } else {
          delay = RETRY_DELAYS_MS[Math.min(failures, RETRY_DELAYS_MS.length - 1)];
          failures += 1;
        }
        setStatus({ state: 'retrying', reason: res.code, delayMs: delay });
        try {
          await sleepImpl(delay, ctrl.signal);
        } catch {
          /* 取消或缺省 */
        }
        if (ctrl.signal.aborted || stopRequested) return;
        setStatus({ state: 'running' });
        continue;
      }
      failures = 0;
      for (const update of res.data) {
        if (ctrl.signal.aborted || stopRequested) return;
        const next = update.updateId + 1;
        if (next <= offset) continue; // 已经落盘过的：不再重复交出
        // offset 先落盘，再交出消息。
        const saved = await store.setOffset(next);
        if (!saved.ok) {
          finishStopped(saved.code, ctrl);
          return;
        }
        offset = next;
        await handleUpdate(update, ctrl);
        if (ctrl.signal.aborted || stopRequested) return;
      }
    }
  };

  const start = async (): Promise<TelegramStartResult> => {
    if (loopPromise) return { ok: true };
    const loaded = await store.getState();
    if (!loaded.ok) {
      setStatus({ state: 'stopped', reason: loaded.code });
      return { ok: false, code: loaded.code };
    }
    pairing.setPaired(loaded.data.pairing);
    offset = loaded.data.offset;
    stopRequested = false;
    overflow = 0;
    const ctrl = new AbortController();
    lifeCtrl = ctrl;
    const p: Promise<void> = loop(ctrl)
      .catch(() => undefined)
      .finally(() => {
        if (loopPromise === p) loopPromise = null;
        if (lifeCtrl === ctrl) lifeCtrl = null;
      });
    loopPromise = p;
    return { ok: true };
  };

  const stop = async (): Promise<void> => {
    stopRequested = true;
    overflow = 0;
    const ctrl = lifeCtrl;
    try {
      ctrl?.abort();
    } catch {
      /* ignore */
    }
    const p = loopPromise;
    if (p) {
      try {
        await p;
      } catch {
        /* ignore */
      }
    }
    if (statusState.state !== 'stopped') setStatus({ state: 'stopped', reason: 'STOPPED' });
  };

  const scheduleFlush = (): void => {
    if (flushing) return;
    flushing = true;
    void (async () => {
      try {
        while (overflow > 0 && !stopRequested && statusState.state !== 'stopped') {
          const t = now();
          while (sendTimes.length > 0 && t - sendTimes[0] >= RATE_LIMIT_WINDOW_MS) sendTimes.shift();
          if (sendTimes.length >= RATE_LIMIT_MAX) {
            const wait = Math.max(1, sendTimes[0] + RATE_LIMIT_WINDOW_MS - t);
            try {
              await sleepImpl(wait, lifeCtrl?.signal);
            } catch {
              /* ignore */
            }
            continue;
          }
          const paired = pairing.getPaired();
          if (!paired) {
            overflow = 0;
            return;
          }
          const n = overflow;
          overflow = 0;
          sendTimes.push(now());
          try {
            await client.sendMessage({ chatId: paired.chatId, text: texts().more(n) });
          } catch {
            /* ignore */
          }
        }
      } finally {
        flushing = false;
        if (overflow > 0 && !stopRequested && statusState.state !== 'stopped') scheduleFlush();
      }
    })();
  };

  const notify = async (text: string, buttonList?: TelegramNotifyButton[]): Promise<TelegramNotifyResult> => {
    if (typeof text !== 'string' || text.length === 0) return { ok: false, reason: 'BAD_REQUEST' };
    if (stopRequested || statusState.state === 'stopped') {
      const reason = statusState.reason;
      if (reason === 'UNAUTHORIZED' || reason === 'CONFLICT' || reason === 'RATE_LIMITED' || reason === 'OFFLINE' || reason === 'BAD_REPLY') {
        return { ok: false, reason: 'STOPPED', code: reason };
      }
      return { ok: false, reason: 'STOPPED' };
    }
    const paired = pairing.getPaired();
    if (!paired) return { ok: false, reason: 'NOT_PAIRED' };

    let buttonsToSend: { text: string; value: string }[] | undefined;
    if (buttonList !== undefined) {
      if (!Array.isArray(buttonList) || buttonList.length > 100) return { ok: false, reason: 'BAD_REQUEST' };
      buttonsToSend = [];
      for (const b of buttonList) {
        if (!b || typeof b.text !== 'string' || b.text.trim().length === 0) return { ok: false, reason: 'BAD_REQUEST' };
        if (typeof b.value !== 'string' || b.value.length === 0 || b.value.length > 10000) {
          return { ok: false, reason: 'BAD_REQUEST' };
        }
        buttonsToSend.push({ text: b.text.trim().slice(0, 64), value: b.value });
      }
    }

    const t = now();
    while (sendTimes.length > 0 && t - sendTimes[0] >= RATE_LIMIT_WINDOW_MS) sendTimes.shift();
    if (sendTimes.length >= RATE_LIMIT_MAX) {
      overflow += 1;
      scheduleFlush();
      return { ok: true, merged: true };
    }
    sendTimes.push(t);
    // 群发保护：20 条之后的要等窗口里的旧记录过期才送合并那句；顺序上仍保持先来先送。
    const preparedIds = new Set<string>();
    const prepared = (buttonsToSend ?? []).map((b) => {
      let id = '';
      for (let i = 0; i < 8; i++) {
        const candidate = nextButtonId();
        if (typeof candidate === 'string' && candidate.length > 0 && candidate.length <= 64 && !buttons.has(candidate) && !preparedIds.has(candidate)) {
          id = candidate;
          break;
        }
      }
      if (!id) id = `${Date.now().toString(36)}${preparedIds.size}`.slice(0, 64);
      preparedIds.add(id);
      return { ...b, callbackData: id };
    });
    const createdAt = now();
    for (const p of prepared) {
      buttons.set(p.callbackData, { value: p.value, createdAt, messageId: null });
    }
    const textToSend = truncateNotifyText(text, texts().truncated);
    const result = await client.sendMessage({
      chatId: paired.chatId,
      text: textToSend,
      ...(prepared.length > 0
        ? { inlineButtons: prepared.map((p) => ({ text: p.text, callbackData: p.callbackData })) }
        : {}),
      signal: lifeCtrl?.signal,
    });
    if (!result.ok) {
      for (const p of prepared) buttons.delete(p.callbackData);
      return { ok: false, reason: 'STOPPED', code: result.code };
    }
    for (const p of prepared) {
      const entry = buttons.get(p.callbackData);
      if (entry) entry.messageId = result.data.messageId;
    }
    return { ok: true };
  };

  return {
    start,
    stop,
    notify,
    status: () => ({ ...statusState }),
    beginPairing: () => pairing.begin(),
    pairingCode: () => pairing.pending(),
    cancelPairing: () => pairing.cancel(),
    unpair: async () => {
      pairing.setPaired(null);
      pairing.cancel();
      const cleared = await store.clearPairing();
      return cleared.ok;
    },
    getPaired: () => pairing.getPaired(),
  };
}
