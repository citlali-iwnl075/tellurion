// S419 (#159): the Telegram entry as the settings card reaches it. The token only goes in.
import { host } from '@/lib/host';
import type { TelegramEntryPatch, TelegramEntryResult, TelegramEntryStatus } from '../../../shared/telegram';

export interface TelegramEntryBridge {
  status(): Promise<TelegramEntryResult<TelegramEntryStatus>>;
  patch(patch: TelegramEntryPatch): Promise<TelegramEntryResult<unknown>>;
  setToken(token: string): Promise<TelegramEntryResult<unknown>>;
  removeToken(): Promise<TelegramEntryResult<unknown>>;
  beginPairing(): Promise<TelegramEntryResult<unknown>>;
  cancelPairing(): Promise<TelegramEntryResult<unknown>>;
  unpair(): Promise<TelegramEntryResult<unknown>>;
}

let override: TelegramEntryBridge | null = null;
/** The preview's demo and tests stand in here. */
export function setTelegramBridge(b: TelegramEntryBridge | null) {
  override = b;
}
export function telegramBridge(): TelegramEntryBridge | null {
  return override ?? (host() as { telegram?: TelegramEntryBridge } | undefined)?.telegram ?? null;
}

/** A pretend bot for the browser preview. It pairs by itself a few seconds after the code shows. */
export function createDemoTelegram(initial: Partial<TelegramEntryStatus> = {}): TelegramEntryBridge {
  let s: TelegramEntryStatus = {
    enabled: false, channelId: null, token: { set: false }, bot: null, paired: null, code: null,
    encryption: 'available', state: 'off', ...initial,
  };
  const set = (next: Partial<TelegramEntryStatus>) => {
    s = { ...s, ...next };
    return { ok: true as const, data: null };
  };
  return {
    status: async () => ({ ok: true, data: { ...s } }),
    patch: async (p) => set({ ...p, ...(p.enabled === undefined ? {} : { state: p.enabled ? 'running' : 'off', code: null, reason: undefined }) }),
    setToken: async (token) => set({ token: { set: true, masked: `••••${token.trim().slice(-4)}` }, bot: 'my_tellurion_bot', paired: null, code: null }),
    removeToken: async () => set({ token: { set: false }, bot: null, paired: null, code: null, enabled: false, state: 'off' }),
    beginPairing: async () => {
      setTimeout(() => s.code && set({ code: null, paired: 'Alex' }), 6_000);
      return set({ code: { code: '48205917', expiresAt: Date.now() + 300_000 } });
    },
    cancelPairing: async () => set({ code: null }),
    unpair: async () => set({ paired: null }),
  };
}
