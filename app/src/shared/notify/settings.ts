// S154 (#113): desktop "progress notification" switch, shared by main, preload and renderer.

export interface NotifySettings {
  enabled: boolean;
}

export const DEFAULT_NOTIFY_SETTINGS: NotifySettings = { enabled: true };

export type NotifySettingsErrorCode = 'INVALID' | 'IO' | 'FORBIDDEN';

export type NotifySettingsResult =
  | { ok: true; data: NotifySettings }
  | { ok: false; code: NotifySettingsErrorCode };

/** App languages the toast text knows about (same four as the renderer). */
export type NotifyLocale = 'zh-CN' | 'zh-TW' | 'en' | 'ja';

export const NOTIFY_LOCALES: readonly NotifyLocale[] = ['zh-CN', 'zh-TW', 'en', 'ja'];

/**
 * What main sends when a toast is clicked: which chat to open.
 * `direct` is a partner's private channel (kept inside a team); it opens the team's parallel view.
 */
export interface NotifyOpenTarget {
  channelId: string;
  teamId: string;
  direct: boolean;
}

export interface NotifyBridge {
  get(): Promise<NotifySettingsResult>;
  patch(patch: { enabled: boolean }): Promise<NotifySettingsResult>;
  /** Push the app language so main writes toast text in the same language (fire-and-forget). */
  setLocale(locale: string): void;
  onOpen(cb: (target: NotifyOpenTarget) => void): () => void;
}

export function parseNotifySettings(value: unknown): NotifySettings | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const enabled = (value as { enabled?: unknown }).enabled;
  if (typeof enabled !== 'boolean') return null;
  return { enabled };
}

export function parseNotifyPatch(value: unknown): NotifySettings | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const keys = Object.keys(value);
  if (keys.length !== 1 || keys[0] !== 'enabled') return null;
  return parseNotifySettings(value);
}

export function parseNotifyLocale(value: unknown): NotifyLocale | null {
  if (typeof value !== 'string') return null;
  if (value === 'zh-CN' || value === 'zh-TW' || value === 'en' || value === 'ja') return value;
  return null;
}

/** Best-effort mapping from a system locale tag (e.g. `zh-TW`, `ja-JP`) to a toast language. */
export function notifyLocaleFromSystem(tag: unknown): NotifyLocale {
  const raw = typeof tag === 'string' ? tag.toLowerCase() : '';
  if (raw.startsWith('zh-tw') || raw.startsWith('zh-hk') || raw.startsWith('zh-mo') || raw === 'zh-hant') return 'zh-TW';
  if (raw.startsWith('zh')) return 'zh-CN';
  if (raw.startsWith('ja')) return 'ja';
  if (raw.startsWith('en')) return 'en';
  return 'zh-CN';
}
