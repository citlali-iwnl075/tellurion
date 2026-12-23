// S419 (#159): the Telegram backup entry as the settings card sees it. The bot token only goes in.

export interface TelegramEntrySettings {
  enabled: boolean;
  /** Team that messages from Telegram go to. */
  channelId: string | null;
}

export interface TelegramEntryStatus extends TelegramEntrySettings {
  token: { set: boolean; masked?: string };
  /** The bot's @name, known once a token was accepted. */
  bot: string | null;
  /** Display name of the one Telegram account that may talk to this computer. */
  paired: string | null;
  code: { code: string; expiresAt: number } | null;
  encryption: 'available' | 'unavailable';
  state: 'off' | 'running' | 'retrying' | 'stopped';
  reason?: string;
}

export type TelegramEntryPatch = Partial<TelegramEntrySettings>;

export type TelegramEntryCode =
  | 'FORBIDDEN' | 'INVALID' | 'UNAVAILABLE' | 'CORRUPT' | 'STORAGE' | 'MISSING' | 'STOPPED' | 'ALREADY_PAIRED'
  | 'UNAUTHORIZED' | 'RATE_LIMITED' | 'OFFLINE' | 'BAD_REPLY' | 'CONFLICT';

export type TelegramEntryResult<T> = { ok: true; data: T } | { ok: false; code: TelegramEntryCode };

const CHANNEL_ID = /^[A-Za-z0-9_-]{1,128}$/;

export function parseTelegramPatch(value: unknown): TelegramEntryPatch | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const keys = Object.keys(value);
  if (keys.length === 0 || keys.some((k) => k !== 'enabled' && k !== 'channelId')) return null;
  const { enabled, channelId } = value as Record<string, unknown>;
  const out: TelegramEntryPatch = {};
  if (keys.includes('enabled')) {
    if (typeof enabled !== 'boolean') return null;
    out.enabled = enabled;
  }
  if (keys.includes('channelId')) {
    if (channelId !== null && !(typeof channelId === 'string' && CHANNEL_ID.test(channelId))) return null;
    out.channelId = channelId as string | null;
  }
  return out;
}
