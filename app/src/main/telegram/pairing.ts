// S417: Telegram 备用入口的配对逻辑（纯逻辑，时间与随机数可注入）。
// - 电脑产生 8 位一次性配对码，5 分钟过期，错 5 次作废。
// - 只收私聊（chat.type === 'private'）里真人发出的纯文字；群组、频道、转发、bot、匿名管理员一律忽略。
// - 配对后同时核对 chatId 与 userId，只允许一个使用者；没配对的人怎样都不回应（由 bridge 保证不发任何东西）。

import { randomInt } from 'node:crypto';
import type { TelegramMessage } from './client';
import type { TelegramPairing } from './store';

export const PAIR_CODE_LENGTH = 8;
export const PAIR_CODE_TTL_MS = 5 * 60_000;
export const PAIR_MAX_ATTEMPTS = 5;
const DISPLAY_NAME_MAX = 128;

export interface TelegramPairingOptions {
  /** 可注入；默认 Date.now。 */
  now?: () => number;
  /** 每次回传一位 0–9 的随机数字；默认 crypto.randomInt。 */
  digit?: () => number;
  /** 一开始就已配对（从 store 载入）。 */
  paired?: TelegramPairing | null;
}

export type PairingOutcome =
  | { kind: 'paired'; pairing: TelegramPairing }
  | { kind: 'wrong-code'; attemptsLeft: number }
  | { kind: 'locked' }
  | { kind: 'expired' }
  | { kind: 'ignored' }
  | { kind: 'already-paired'; pairing: TelegramPairing };

export interface PendingPairCode {
  code: string;
  expiresAt: number;
  attemptsLeft: number;
}

export type BeginPairingResult =
  | { ok: true; code: string; expiresAt: number }
  | { ok: false; reason: 'ALREADY_PAIRED' };

export interface PairedCheckInput {
  chatId: number | null;
  chatType: string | null;
  userId: number | null;
  userIsBot?: boolean;
}

export interface TelegramPairingManager {
  begin(): BeginPairingResult;
  pending(): PendingPairCode | null;
  cancel(): void;
  submit(message: TelegramMessage): PairingOutcome;
  isPairedMessage(message: TelegramMessage): boolean;
  isPairedUser(input: PairedCheckInput): boolean;
  getPaired(): TelegramPairing | null;
  setPaired(pairing: TelegramPairing | null): void;
}

function cleanDisplayName(raw: string, userId: number): string {
  const cleaned = raw.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, DISPLAY_NAME_MAX).trim();
  return cleaned.length > 0 ? cleaned : `user-${userId}`;
}

function isPrivateHuman(message: TelegramMessage): boolean {
  return (
    message.chatType === 'private' &&
    !message.isForwarded &&
    !message.hasSenderChat &&
    !message.userIsBot &&
    message.userId !== null
  );
}

export function createTelegramPairing(options: TelegramPairingOptions = {}): TelegramPairingManager {
  const now = options.now ?? Date.now;
  const digit = options.digit ?? (() => randomInt(0, 10));

  let paired: TelegramPairing | null = options.paired ? { ...options.paired } : null;
  let pendingState: { code: string; expiresAt: number; attempts: number } | null = null;

  const clearIfExpired = (): boolean => {
    if (!pendingState) return false;
    if (now() >= pendingState.expiresAt) {
      pendingState = null;
      return true;
    }
    return false;
  };

  const matches = (message: TelegramMessage): boolean =>
    paired !== null &&
    message.chatType === 'private' &&
    !message.isForwarded &&
    !message.hasSenderChat &&
    !message.userIsBot &&
    message.chatId === paired.chatId &&
    message.userId === paired.userId;

  return {
    begin() {
      if (paired) return { ok: false, reason: 'ALREADY_PAIRED' };
      let code = '';
      for (let i = 0; i < PAIR_CODE_LENGTH; i++) {
        const d = digit();
        const n = typeof d === 'number' && Number.isFinite(d) ? Math.min(9, Math.max(0, Math.floor(d))) : 0;
        code += String(n);
      }
      const expiresAt = now() + PAIR_CODE_TTL_MS;
      pendingState = { code, expiresAt, attempts: 0 };
      return { ok: true, code, expiresAt };
    },

    pending() {
      clearIfExpired();
      if (!pendingState) return null;
      return {
        code: pendingState.code,
        expiresAt: pendingState.expiresAt,
        attemptsLeft: Math.max(0, PAIR_MAX_ATTEMPTS - pendingState.attempts),
      };
    },

    cancel() {
      pendingState = null;
    },

    submit(message) {
      if (paired) {
        return matches(message) ? { kind: 'already-paired', pairing: { ...paired } } : { kind: 'ignored' };
      }
      if (!isPrivateHuman(message)) return { kind: 'ignored' };
      const text = typeof message.text === 'string' ? message.text.trim() : '';
      if (!pendingState) return { kind: 'ignored' };
      if (clearIfExpired()) return { kind: 'expired' };
      // clearIfExpired 只会把过期的清掉；走到这里 pendingState 一定还在。
      const current = pendingState as { code: string; expiresAt: number; attempts: number };
      if (text === current.code) {
        paired = {
          chatId: message.chatId,
          userId: message.userId as number,
          displayName: cleanDisplayName(message.displayName, message.userId as number),
        };
        pendingState = null;
        return { kind: 'paired', pairing: { ...paired } };
      }
      current.attempts += 1;
      if (current.attempts >= PAIR_MAX_ATTEMPTS) {
        pendingState = null;
        return { kind: 'locked' };
      }
      return { kind: 'wrong-code', attemptsLeft: PAIR_MAX_ATTEMPTS - current.attempts };
    },

    isPairedMessage(message) {
      return matches(message);
    },

    isPairedUser(input) {
      if (!paired) return false;
      return (
        input.chatType === 'private' &&
        !input.userIsBot &&
        input.chatId === paired.chatId &&
        input.userId === paired.userId
      );
    },

    getPaired() {
      return paired ? { ...paired } : null;
    },

    setPaired(pairing) {
      paired = pairing ? { ...pairing } : null;
      if (paired) pendingState = null;
    },
  };
}
