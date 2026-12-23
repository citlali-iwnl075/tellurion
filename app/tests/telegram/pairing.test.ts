// @vitest-environment node
import { describe, expect, it } from 'vitest';
import type { TelegramMessage } from '../../src/main/telegram/client';
import {
  PAIR_CODE_LENGTH,
  PAIR_CODE_TTL_MS,
  PAIR_MAX_ATTEMPTS,
  createTelegramPairing,
  type TelegramPairingManager,
  type TelegramPairingOptions,
} from '../../src/main/telegram/pairing';

function mk(over: Partial<TelegramMessage> = {}): TelegramMessage {
  return {
    messageId: 10,
    chatId: 111,
    chatType: 'private',
    userId: 222,
    userIsBot: false,
    displayName: 'Alice',
    text: 'hello',
    date: 1700000000,
    isForwarded: false,
    hasSenderChat: false,
    ...over,
  };
}

function seqDigits(seq: number[]): () => number {
  let i = 0;
  return () => seq[i++ % seq.length];
}

function makeClock(start = 1_000_000) {
  let t = start;
  return {
    now: () => t,
    advance: (ms: number) => {
      t += ms;
    },
  };
}

function makePairing(over: TelegramPairingOptions = {}) {
  const clock = makeClock();
  const pairing: TelegramPairingManager = createTelegramPairing({
    now: clock.now,
    digit: seqDigits([1, 2, 3, 4, 5, 6, 7, 8]),
    ...over,
  });
  return { pairing, clock };
}

function beginCode(pairing: TelegramPairingManager): string {
  const r = pairing.begin();
  if (!r.ok) throw new Error('expected code');
  return r.code;
}

describe('telegram pairing code', () => {
  it('generates an 8-digit code that expires in 5 minutes', () => {
    expect(PAIR_CODE_LENGTH).toBe(8);
    expect(PAIR_CODE_TTL_MS).toBe(5 * 60_000);
    expect(PAIR_MAX_ATTEMPTS).toBe(5);

    const { pairing, clock } = makePairing();
    const r = pairing.begin();
    expect(r).toEqual({ ok: true, code: '12345678', expiresAt: 1_000_000 + 300_000 });
    expect(pairing.pending()).toEqual({ code: '12345678', expiresAt: 1_300_000, attemptsLeft: 5 });
    clock.advance(1000);
    expect(pairing.pending()?.code).toBe('12345678');
  });

  it('clamps out-of-range digits and treats non-finite digits as 0', () => {
    const { pairing } = makePairing({ digit: seqDigits([12, -3, Number.NaN, 9.9, 0, 1, 2, 3]) });
    expect(pairing.begin()).toMatchObject({ ok: true, code: '90090123' });
  });

  it('replaces the previous code when begin is called again', () => {
    let call = 0;
    const { pairing } = makePairing({ digit: () => (call++ < 8 ? 1 : 2) });
    expect(pairing.begin()).toMatchObject({ ok: true, code: '11111111' });
    expect(pairing.begin()).toMatchObject({ ok: true, code: '22222222' });
    expect(pairing.submit(mk({ text: '11111111' }))).toEqual({ kind: 'wrong-code', attemptsLeft: 4 });
    expect(pairing.submit(mk({ text: '22222222' }))).toMatchObject({ kind: 'paired' });
  });

  it('cancel drops the pending code so nothing can pair', () => {
    const { pairing } = makePairing();
    const code = beginCode(pairing);
    pairing.cancel();
    expect(pairing.pending()).toBeNull();
    expect(pairing.submit(mk({ text: code }))).toEqual({ kind: 'ignored' });
    expect(pairing.getPaired()).toBeNull();
  });
});

describe('telegram pairing expiration', () => {
  it('expires after 5 minutes and reports expired once, then ignores', () => {
    const { pairing, clock } = makePairing();
    const code = beginCode(pairing);
    clock.advance(PAIR_CODE_TTL_MS - 1);
    expect(pairing.pending()).not.toBeNull();
    clock.advance(1);
    expect(pairing.pending()).toBeNull();
    expect(pairing.submit(mk({ text: code }))).toEqual({ kind: 'ignored' });
    expect(pairing.getPaired()).toBeNull();
  });

  it('reports expired when the submission is the first thing after the deadline', () => {
    const { pairing, clock } = makePairing();
    const code = beginCode(pairing);
    clock.advance(PAIR_CODE_TTL_MS);
    expect(pairing.submit(mk({ text: code }))).toEqual({ kind: 'expired' });
    expect(pairing.getPaired()).toBeNull();
    expect(pairing.submit(mk({ text: code }))).toEqual({ kind: 'ignored' });
  });

  it('an expired code cannot be revived by calling pending() later', () => {
    const { pairing, clock } = makePairing();
    const code = beginCode(pairing);
    clock.advance(PAIR_CODE_TTL_MS + 1);
    expect(pairing.pending()).toBeNull();
    expect(pairing.submit(mk({ text: code }))).toEqual({ kind: 'ignored' });
  });
});

describe('telegram pairing attempt limit', () => {
  it('counts down wrong codes and locks after 5 failures', () => {
    const { pairing } = makePairing();
    const code = beginCode(pairing);
    const wrong = code === '00000000' ? '11111111' : '00000000';
    expect(pairing.submit(mk({ text: wrong }))).toEqual({ kind: 'wrong-code', attemptsLeft: 4 });
    expect(pairing.submit(mk({ text: wrong }))).toEqual({ kind: 'wrong-code', attemptsLeft: 3 });
    expect(pairing.submit(mk({ text: wrong }))).toEqual({ kind: 'wrong-code', attemptsLeft: 2 });
    expect(pairing.submit(mk({ text: wrong }))).toEqual({ kind: 'wrong-code', attemptsLeft: 1 });
    expect(pairing.pending()?.attemptsLeft).toBe(1);
    expect(pairing.submit(mk({ text: wrong }))).toEqual({ kind: 'locked' });
    expect(pairing.pending()).toBeNull();
    // Once locked, even the right code is ignored.
    expect(pairing.submit(mk({ text: code }))).toEqual({ kind: 'ignored' });
    expect(pairing.getPaired()).toBeNull();
  });

  it('accepts the right code on the 5th try before locking', () => {
    const { pairing } = makePairing();
    const code = beginCode(pairing);
    for (let i = 0; i < 4; i++) expect(pairing.submit(mk({ text: 'nope' })).kind).toBe('wrong-code');
    expect(pairing.submit(mk({ text: ` ${code} ` }))).toMatchObject({ kind: 'paired' });
  });

  it('treats missing or whitespace-only text as wrong attempts', () => {
    const { pairing } = makePairing();
    beginCode(pairing);
    expect(pairing.submit(mk({ text: null }))).toEqual({ kind: 'wrong-code', attemptsLeft: 4 });
    expect(pairing.submit(mk({ text: '   ' }))).toEqual({ kind: 'wrong-code', attemptsLeft: 3 });
  });
});

describe('telegram pairing private-only rules', () => {
  it('pairs a private human who sends the code and records chatId + userId + name', () => {
    const { pairing } = makePairing();
    const code = beginCode(pairing);
    const outcome = pairing.submit(mk({ chatId: 111, userId: 222, text: code, displayName: '  Alice\u0007 Lee  ' }));
    expect(outcome).toEqual({
      kind: 'paired',
      pairing: { chatId: 111, userId: 222, displayName: 'Alice  Lee' },
    });
    expect(pairing.getPaired()).toEqual({ chatId: 111, userId: 222, displayName: 'Alice  Lee' });
    expect(pairing.pending()).toBeNull();
  });

  it('falls back to user-<id> when the display name is empty and truncates long names', () => {
    const a = makePairing();
    const codeA = beginCode(a.pairing);
    expect(a.pairing.submit(mk({ text: codeA, displayName: '   ' }))).toEqual({
      kind: 'paired',
      pairing: { chatId: 111, userId: 222, displayName: 'user-222' },
    });

    const b = makePairing();
    const codeB = beginCode(b.pairing);
    const long = 'N'.repeat(200);
    const outcome = b.pairing.submit(mk({ text: codeB, displayName: long }));
    expect(outcome.kind).toBe('paired');
    if (outcome.kind === 'paired') expect(outcome.pairing.displayName.length).toBe(128);
  });

  it('ignores groups, channels, forwards, sender_chat posts and bots even with the correct code', () => {
    const cases: Array<Partial<TelegramMessage>> = [
      { chatType: 'group' },
      { chatType: 'supergroup' },
      { chatType: 'channel' },
      { isForwarded: true },
      { hasSenderChat: true },
      { userIsBot: true },
      { userId: null },
    ];
    for (const over of cases) {
      const { pairing } = makePairing();
      const code = beginCode(pairing);
      expect(pairing.submit(mk({ ...over, text: code }))).toEqual({ kind: 'ignored' });
      expect(pairing.getPaired()).toBeNull();
      // Ignored strangers never burn attempts either.
      expect(pairing.pending()?.attemptsLeft).toBe(5);
    }
  });

  it('ignores any message when no code is pending', () => {
    const { pairing } = makePairing();
    expect(pairing.submit(mk({ text: '12345678' }))).toEqual({ kind: 'ignored' });
    expect(pairing.getPaired()).toBeNull();
  });
});

describe('telegram pairing after pairing', () => {
  function pairedManager() {
    const ctx = makePairing();
    const code = beginCode(ctx.pairing);
    const r = ctx.pairing.submit(mk({ chatId: 111, userId: 222, text: code }));
    if (r.kind !== 'paired') throw new Error('expected paired');
    return ctx;
  }

  it('refuses to begin a new code once paired', () => {
    const { pairing } = pairedManager();
    expect(pairing.begin()).toEqual({ ok: false, reason: 'ALREADY_PAIRED' });
    expect(pairing.pending()).toBeNull();
  });

  it('only accepts the exact paired chatId and userId in private chats', () => {
    const { pairing } = pairedManager();
    expect(pairing.isPairedMessage(mk({ chatId: 111, userId: 222 }))).toBe(true);

    // Same user, different chat (e.g. a group) is rejected.
    expect(pairing.isPairedMessage(mk({ chatId: -100, chatType: 'supergroup', userId: 222 }))).toBe(false);
    // Different user in the same private chat is rejected.
    expect(pairing.isPairedMessage(mk({ chatId: 111, userId: 333 }))).toBe(false);
    // Different chat and different user.
    expect(pairing.isPairedMessage(mk({ chatId: 999, userId: 333 }))).toBe(false);
    // Same ids but forwarded / sender_chat / bot are rejected.
    expect(pairing.isPairedMessage(mk({ isForwarded: true }))).toBe(false);
    expect(pairing.isPairedMessage(mk({ hasSenderChat: true }))).toBe(false);
    expect(pairing.isPairedMessage(mk({ userIsBot: true }))).toBe(false);
  });

  it('a second person sending the old or any code is ignored, never answered via outcome', () => {
    const { pairing } = pairedManager();
    expect(pairing.submit(mk({ chatId: 555, userId: 666, text: 'whatever' }))).toEqual({ kind: 'ignored' });
    expect(pairing.submit(mk({ chatId: 555, userId: 666, text: '12345678' }))).toEqual({ kind: 'ignored' });
    expect(pairing.submit(mk({ chatId: 111, userId: 333, text: '12345678' }))).toEqual({ kind: 'ignored' });
    expect(pairing.submit(mk({ chatId: -100, chatType: 'group', userId: 222, text: '12345678' }))).toEqual({
      kind: 'ignored',
    });
  });

  it('messages from the paired user report already-paired (used to allow normal traffic)', () => {
    const { pairing } = pairedManager();
    expect(pairing.submit(mk({ text: 'hello' }))).toEqual({
      kind: 'already-paired',
      pairing: { chatId: 111, userId: 222, displayName: 'Alice' },
    });
  });

  it('isPairedUser checks chatId, userId, private chat and non-bot for callbacks', () => {
    const { pairing } = pairedManager();
    expect(pairing.isPairedUser({ chatId: 111, chatType: 'private', userId: 222, userIsBot: false })).toBe(true);
    expect(pairing.isPairedUser({ chatId: 111, chatType: 'private', userId: 222 })).toBe(true);
    expect(pairing.isPairedUser({ chatId: 111, chatType: 'private', userId: 333 })).toBe(false);
    expect(pairing.isPairedUser({ chatId: 111, chatType: 'group', userId: 222 })).toBe(false);
    expect(pairing.isPairedUser({ chatId: 222, chatType: 'private', userId: 222 })).toBe(false);
    expect(pairing.isPairedUser({ chatId: 111, chatType: 'private', userId: 222, userIsBot: true })).toBe(false);
    expect(pairing.isPairedUser({ chatId: null, chatType: null, userId: 222 })).toBe(false);
    expect(pairing.isPairedUser({ chatId: 111, chatType: 'private', userId: null })).toBe(false);
  });

  it('accepts a preloaded pairing and can clear it', () => {
    const { pairing } = makePairing({ paired: { chatId: 111, userId: 222, displayName: 'Alice' } });
    expect(pairing.getPaired()).toEqual({ chatId: 111, userId: 222, displayName: 'Alice' });
    expect(pairing.isPairedMessage(mk())).toBe(true);
    expect(pairing.begin()).toEqual({ ok: false, reason: 'ALREADY_PAIRED' });
    pairing.setPaired(null);
    expect(pairing.getPaired()).toBeNull();
    expect(pairing.isPairedMessage(mk())).toBe(false);
    expect(pairing.begin().ok).toBe(true);
  });

  it('setPaired cancels a pending code and copies the record defensively', () => {
    const { pairing } = makePairing();
    const code = beginCode(pairing);
    const source = { chatId: 111, userId: 222, displayName: 'Alice' };
    pairing.setPaired(source);
    source.displayName = 'Mallory';
    expect(pairing.getPaired()?.displayName).toBe('Alice');
    expect(pairing.pending()).toBeNull();
    expect(pairing.submit(mk({ text: code }))).toEqual({
      kind: 'already-paired',
      pairing: { chatId: 111, userId: 222, displayName: 'Alice' },
    });
  });
});
