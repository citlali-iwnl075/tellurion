// @vitest-environment node
import { describe, expect, it } from 'vitest';
import type {
  TelegramCallbackQuery,
  TelegramClient,
  TelegramErrorCode,
  TelegramMessage,
  TelegramResult,
  TelegramSendInput,
  TelegramUpdate,
} from '../../src/main/telegram/client';
import {
  BUTTON_TTL_MS,
  MAX_NOTIFY_TEXT,
  MAX_ON_TEXT,
  PAIR_CONFIRM_TEXT,
  RATE_LIMIT_MAX,
  RATE_LIMIT_WINDOW_MS,
  RETRY_DELAYS_MS,
  STALE_TEXT,
  TOO_LONG_TEXT,
  TRUNCATED_SUFFIX,
  createTelegramBridge,
  type TelegramBridgeOptions,
  type TelegramBridgeStatus,
  type TelegramNotifyButton,
} from '../../src/main/telegram/bridge';
import { PAIR_CODE_TTL_MS } from '../../src/main/telegram/pairing';
import type { TelegramPairing, TelegramStore, TelegramStoreCode, TelegramStoreResult } from '../../src/main/telegram/store';

const PAIRED: TelegramPairing = { chatId: 111, userId: 222, displayName: 'Alice' };

// ---------- test doubles ----------

async function waitFor(fn: () => boolean, label = 'condition'): Promise<void> {
  for (let i = 0; i < 500; i++) {
    if (fn()) return;
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
  throw new Error(`waitFor timed out: ${label}`);
}

async function ticks(n = 5): Promise<void> {
  for (let i = 0; i < n; i++) await new Promise((resolve) => setTimeout(resolve, 0));
}

interface PollCall {
  offset: number | undefined;
  signal: AbortSignal | undefined;
  resolve: (result: TelegramResult<TelegramUpdate[]>) => void;
}

function makeFakeClient() {
  const polls: PollCall[] = [];
  const sent: Array<TelegramSendInput & { inlineButtons?: TelegramSendInput['inlineButtons'] }> = [];
  const answered: string[] = [];
  let nextMessageId = 500;
  let sendImpl: ((input: TelegramSendInput) => TelegramResult<{ messageId: number }>) | null = null;

  const api: Pick<TelegramClient, 'getUpdates' | 'sendMessage' | 'answerCallbackQuery'> = {
    getUpdates(input = {}) {
      return new Promise<TelegramResult<TelegramUpdate[]>>((resolve) => {
        const call: PollCall = { offset: input.offset, signal: input.signal, resolve };
        polls.push(call);
        if (input.signal) {
          if (input.signal.aborted) resolve({ ok: false, code: 'OFFLINE', aborted: true });
          else input.signal.addEventListener('abort', () => resolve({ ok: false, code: 'OFFLINE', aborted: true }), { once: true });
        }
      });
    },
    async sendMessage(input) {
      sent.push({ ...input });
      if (sendImpl) return sendImpl(input);
      return { ok: true as const, data: { messageId: nextMessageId++ } };
    },
    async answerCallbackQuery(input) {
      answered.push(input.callbackQueryId);
      return { ok: true as const, data: true as const };
    },
  };

  return {
    api,
    polls,
    sent,
    answered,
    setSendImpl(fn: ((input: TelegramSendInput) => TelegramResult<{ messageId: number }>) | null) {
      sendImpl = fn;
    },
  };
}

function makeFakeStore(initial: { pairing?: TelegramPairing | null; offset?: number } = {}) {
  const state: { pairing: TelegramPairing | null; offset: number } = {
    pairing: initial.pairing === undefined ? null : initial.pairing ? { ...initial.pairing } : null,
    offset: initial.offset ?? 0,
  };
  const events: string[] = [];
  let offsetFailure: TelegramStoreCode | null = null;
  let pairingFailure: TelegramStoreCode | null = null;
  let stateFailure: TelegramStoreCode | null = null;

  const store: Pick<TelegramStore, 'getState' | 'setPairing' | 'setOffset' | 'clearPairing'> = {
    async getState(): Promise<TelegramStoreResult<{ pairing: TelegramPairing | null; offset: number }>> {
      if (stateFailure) return { ok: false, code: stateFailure };
      return { ok: true, data: { pairing: state.pairing ? { ...state.pairing } : null, offset: state.offset } };
    },
    async setPairing(pairing: TelegramPairing): Promise<TelegramStoreResult<undefined>> {
      events.push(`setPairing:${pairing.userId}`);
      if (pairingFailure) return { ok: false, code: pairingFailure };
      state.pairing = { ...pairing };
      return { ok: true, data: undefined };
    },
    async clearPairing(): Promise<TelegramStoreResult<undefined>> {
      events.push('clearPairing');
      state.pairing = null;
      return { ok: true, data: undefined };
    },
    async setOffset(offset: number): Promise<TelegramStoreResult<undefined>> {
      events.push(`setOffset:${offset}`);
      if (offsetFailure) return { ok: false, code: offsetFailure };
      state.offset = offset;
      return { ok: true, data: undefined };
    },
  };

  return {
    store,
    state,
    events,
    failOffset(code: TelegramStoreCode | null) {
      offsetFailure = code;
    },
    failPairing(code: TelegramStoreCode | null) {
      pairingFailure = code;
    },
    failState(code: TelegramStoreCode | null) {
      stateFailure = code;
    },
  };
}

function makeClock(start = 1_000_000) {
  let t = start;
  const sleeps: number[] = [];
  const pending: Array<() => void> = [];
  let auto = true;
  return {
    now: () => t,
    advance: (ms: number) => {
      t += ms;
    },
    sleeps,
    setAuto: (v: boolean) => {
      auto = v;
    },
    release: () => {
      while (pending.length > 0) pending.shift()?.();
    },
    sleep: (ms: number, signal?: AbortSignal): Promise<void> =>
      new Promise<void>((resolve) => {
        sleeps.push(ms);
        let done = false;
        const finish = () => {
          if (done) return;
          done = true;
          resolve();
        };
        if (auto) {
          t += ms;
          finish();
          return;
        }
        if (signal?.aborted) {
          finish();
          return;
        }
        signal?.addEventListener('abort', finish, { once: true });
        pending.push(finish);
      }),
  };
}

type FakeClient = ReturnType<typeof makeFakeClient>;
type FakeStore = ReturnType<typeof makeFakeStore>;
type Clock = ReturnType<typeof makeClock>;

interface HarnessOptions {
  paired?: TelegramPairing | null;
  client?: FakeClient;
  store?: FakeStore;
  clock?: Clock;
  onText?: (text: string, messageId: number) => void | Promise<void>;
  onChoice?: (value: string, messageId: number) => void | Promise<void>;
  buttonId?: () => string;
  digit?: () => number;
}

function makeHarness(opts: HarnessOptions = {}) {
  const client = opts.client ?? makeFakeClient();
  const store =
    opts.store ?? makeFakeStore({ pairing: opts.paired === undefined ? { ...PAIRED } : opts.paired });
  const clock = opts.clock ?? makeClock();
  const statuses: TelegramBridgeStatus[] = [];
  const bridgeOptions: TelegramBridgeOptions = {
    client: client.api,
    store: store.store,
    now: clock.now,
    sleep: clock.sleep,
    onText: opts.onText,
    onChoice: opts.onChoice,
    buttonId: opts.buttonId,
    digit: opts.digit,
    onStatus: (s) => {
      statuses.push(s);
    },
  };
  const bridge = createTelegramBridge(bridgeOptions);
  return { bridge, client, store, clock, statuses };
}

// ---------- builders ----------

function msg(over: Partial<TelegramMessage> = {}): TelegramMessage {
  return {
    messageId: 20,
    chatId: PAIRED.chatId,
    chatType: 'private',
    userId: PAIRED.userId,
    userIsBot: false,
    displayName: PAIRED.displayName,
    text: 'hello',
    date: 1700000000,
    isForwarded: false,
    hasSenderChat: false,
    ...over,
  };
}

function messageUpdate(updateId: number, over: Partial<TelegramMessage> = {}): TelegramUpdate {
  return { updateId, message: msg(over) };
}

function cq(over: Partial<TelegramCallbackQuery> = {}): TelegramCallbackQuery {
  return {
    callbackQueryId: 'cq-1',
    userId: PAIRED.userId,
    userIsBot: false,
    chatId: PAIRED.chatId,
    chatType: 'private',
    messageId: 500,
    data: 'id-1',
    ...over,
  };
}

function callbackUpdate(updateId: number, over: Partial<TelegramCallbackQuery> = {}): TelegramUpdate {
  return { updateId, callbackQuery: cq(over) };
}

function resolvePoll(client: FakeClient, index: number, updates: TelegramUpdate[]): void {
  const call = client.polls[index];
  if (!call) throw new Error(`no poll at ${index}`);
  call.resolve({ ok: true, data: updates });
}

function failPoll(client: FakeClient, index: number, code: TelegramErrorCode, extra: Partial<{ retryAfter: number; aborted: true }> = {}): void {
  const call = client.polls[index];
  if (!call) throw new Error(`no poll at ${index}`);
  call.resolve({ ok: false, code, ...extra });
}

async function started(h: ReturnType<typeof makeHarness>): Promise<void> {
  expect(await h.bridge.start()).toEqual({ ok: true });
  await waitFor(() => h.client.polls.length >= 1, 'first poll');
}

function textsRecorder() {
  const calls: Array<[string, number]> = [];
  return {
    calls,
    onText: (text: string, messageId: number) => {
      calls.push([text, messageId]);
    },
  };
}

function choicesRecorder() {
  const calls: Array<[string, number]> = [];
  return {
    calls,
    onChoice: (value: string, messageId: number) => {
      calls.push([value, messageId]);
    },
  };
}

// ---------- tests ----------

describe('telegram bridge lifecycle', () => {
  it('starts from the persisted offset, is idempotent and reports running', async () => {
    const h = makeHarness({ store: makeFakeStore({ pairing: { ...PAIRED }, offset: 5 }) });
    await started(h);
    expect(h.bridge.status()).toEqual({ state: 'running' });
    expect(h.client.polls[0].offset).toBe(5);
    expect(await h.bridge.start()).toEqual({ ok: true });
    await ticks();
    expect(h.client.polls).toHaveLength(1);
    expect(h.statuses[0]).toEqual({ state: 'running' });
    await h.bridge.stop();
  });

  it('fails to start when state cannot be read and reports the store code', async () => {
    const store = makeFakeStore({ pairing: { ...PAIRED } });
    store.failState('STORAGE');
    const h = makeHarness({ store });
    expect(await h.bridge.start()).toEqual({ ok: false, code: 'STORAGE' });
    expect(h.bridge.status()).toEqual({ state: 'stopped', reason: 'STORAGE' });
    expect(h.client.polls).toHaveLength(0);
  });

  it('stop immediately aborts the pending request and marks stopped', async () => {
    const h = makeHarness();
    await started(h);
    const signal = h.client.polls[0].signal;
    expect(signal?.aborted).toBe(false);
    const stopPromise = h.bridge.stop();
    // Aborted synchronously, before the loop has even been awaited.
    expect(signal?.aborted).toBe(true);
    await stopPromise;
    expect(h.bridge.status()).toEqual({ state: 'stopped', reason: 'STOPPED' });
    expect(h.client.polls).toHaveLength(1);
    expect(await h.bridge.notify('x')).toEqual({ ok: false, reason: 'STOPPED' });
    // Stopping twice is harmless.
    await expect(h.bridge.stop()).resolves.toBeUndefined();
  });

  it('stop interrupts a retry sleep instead of waiting it out', async () => {
    const h = makeHarness();
    h.clock.setAuto(false);
    await started(h);
    failPoll(h.client, 0, 'OFFLINE');
    await waitFor(() => h.clock.sleeps.length === 1, 'retry sleep scheduled');
    expect(h.clock.sleeps[0]).toBe(1000);
    await h.bridge.stop();
    expect(h.bridge.status()).toEqual({ state: 'stopped', reason: 'STOPPED' });
    await ticks();
    expect(h.client.polls).toHaveLength(1);
  });

  it('can be started again after stop', async () => {
    const h = makeHarness();
    await started(h);
    await h.bridge.stop();
    expect(await h.bridge.start()).toEqual({ ok: true });
    await waitFor(() => h.client.polls.length === 2, 'second run poll');
    expect(h.bridge.status()).toEqual({ state: 'running' });
    await h.bridge.stop();
  });
});

describe('telegram bridge onText filtering', () => {
  it('delivers only plain text from the paired user in a private chat', async () => {
    const rec = textsRecorder();
    const h = makeHarness({ onText: rec.onText });
    await started(h);
    resolvePoll(h.client, 0, [
      { updateId: 1, message: msg({ messageId: 10, text: 'hello' }) },
      // group chat with the paired user's id
      { updateId: 2, message: msg({ messageId: 11, chatType: 'group', chatId: -100, text: 'group' }) },
      // forwarded from the paired chat
      { updateId: 3, message: msg({ messageId: 12, isForwarded: true, text: 'forwarded' }) },
      // sender_chat post
      { updateId: 4, message: msg({ messageId: 13, hasSenderChat: true, text: 'channel' }) },
      // bot flag set
      { updateId: 5, message: msg({ messageId: 14, userIsBot: true, text: 'bot' }) },
      // another human in the same chat
      { updateId: 6, message: msg({ messageId: 15, userId: 333, text: 'intruder' }) },
      // another private chat
      { updateId: 7, message: msg({ messageId: 16, chatId: 999, userId: 333, text: 'other chat' }) },
      // non-text and blank text
      { updateId: 8, message: msg({ messageId: 17, text: null }) },
      { updateId: 9, message: msg({ messageId: 18, text: '   ' }) },
      // a second valid message
      { updateId: 10, message: msg({ messageId: 19, text: 'world' }) },
    ]);
    await waitFor(() => rec.calls.length === 2, 'two texts');
    expect(rec.calls).toEqual([
      ['hello', 10],
      ['world', 19],
    ]);
    expect(h.client.sent).toHaveLength(0);
    expect(h.store.state.offset).toBe(11);
    await h.bridge.stop();
  });

  it('accepts exactly 4000 chars and answers "too long" above that', async () => {
    const rec = textsRecorder();
    const h = makeHarness({ onText: rec.onText });
    await started(h);
    const ok = 'a'.repeat(MAX_ON_TEXT);
    const tooLong = 'b'.repeat(MAX_ON_TEXT + 1);
    resolvePoll(h.client, 0, [
      { updateId: 1, message: msg({ messageId: 10, text: ok }) },
      { updateId: 2, message: msg({ messageId: 11, text: tooLong }) },
    ]);
    await waitFor(() => rec.calls.length === 1 && h.client.sent.length === 1, 'one text + one notice');
    expect(rec.calls).toEqual([[ok, 10]]);
    expect(h.client.sent[0]).toMatchObject({ chatId: PAIRED.chatId, text: TOO_LONG_TEXT });
    await ticks();
    expect(rec.calls).toHaveLength(1);
    expect(h.client.sent).toHaveLength(1);
    expect(h.store.state.offset).toBe(3);
    await h.bridge.stop();
  });

  it('does not hand over messages that waited while the computer was off', async () => {
    const rec = textsRecorder();
    const h = makeHarness({ onText: rec.onText });
    await started(h);
    const seconds = Math.floor(h.clock.now() / 1000);
    resolvePoll(h.client, 0, [
      { updateId: 1, message: msg({ messageId: 10, text: 'old', date: seconds - 700 }) },
      { updateId: 2, message: msg({ messageId: 11, text: 'old too', date: seconds - 650 }) },
      { updateId: 3, message: msg({ messageId: 12, text: 'fresh', date: seconds - 60 }) },
    ]);
    await waitFor(() => rec.calls.length === 1, 'the fresh one');
    expect(rec.calls).toEqual([['fresh', 12]]);
    expect(h.client.sent.map((s) => s.text)).toEqual([STALE_TEXT]);
    await h.bridge.stop();
  });

  it('a throwing onText handler does not stop polling', async () => {
    const h = makeHarness({
      onText: () => {
        throw new Error('boom');
      },
    });
    await started(h);
    resolvePoll(h.client, 0, [messageUpdate(1)]);
    await waitFor(() => h.client.polls.length === 2, 'next poll after handler error');
    expect(h.store.state.offset).toBe(2);
    await h.bridge.stop();
  });
});

describe('telegram bridge pairing flow', () => {
  const CODE_DIGITS = [1, 2, 3, 4, 5, 6, 7, 8];
  function digit(): () => number {
    let i = 0;
    return () => CODE_DIGITS[i++ % CODE_DIGITS.length];
  }

  it('ignores strangers until the one-time code is entered privately, then only trusts that user', async () => {
    const rec = textsRecorder();
    const h = makeHarness({ paired: null, onText: rec.onText, digit: digit() });
    h.clock.setAuto(false);
    await started(h);

    // Stranger says hello: no reply of any kind.
    resolvePoll(h.client, 0, [messageUpdate(1, { messageId: 10, text: 'hello' })]);
    await waitFor(() => h.client.polls.length === 2, 'poll 2');
    expect(h.client.sent).toHaveLength(0);
    expect(rec.calls).toHaveLength(0);

    const begun = h.bridge.beginPairing();
    expect(begun).toEqual({ ok: true, code: '12345678', expiresAt: h.clock.now() + PAIR_CODE_TTL_MS });
    expect(h.bridge.pairingCode()).toEqual({ code: '12345678', expiresAt: h.clock.now() + PAIR_CODE_TTL_MS, attemptsLeft: 5 });

    // Wrong code, group post with the right code, forwarded right code, bot right code: all ignored.
    resolvePoll(h.client, 1, [
      messageUpdate(2, { messageId: 11, text: '00000000' }),
      messageUpdate(3, { messageId: 12, chatType: 'group', chatId: -100, text: '12345678' }),
      messageUpdate(4, { messageId: 13, isForwarded: true, text: '12345678' }),
      messageUpdate(5, { messageId: 14, userIsBot: true, text: '12345678' }),
    ]);
    await waitFor(() => h.client.polls.length === 3, 'poll 3');
    expect(h.client.sent).toHaveLength(0);
    expect(h.bridge.getPaired()).toBeNull();
    expect(h.bridge.pairingCode()?.attemptsLeft).toBe(4);

    // The right code from the private human pairs and gets exactly one confirmation.
    resolvePoll(h.client, 2, [messageUpdate(6, { messageId: 15, text: ' 12345678 ' })]);
    await waitFor(() => h.client.sent.length === 1 && h.client.polls.length === 4, 'pair confirm');
    expect(h.client.sent[0]).toMatchObject({ chatId: PAIRED.chatId, text: PAIR_CONFIRM_TEXT });
    expect(h.store.state.pairing).toEqual(PAIRED);
    expect(h.bridge.getPaired()).toEqual(PAIRED);
    expect(h.bridge.pairingCode()).toBeNull();
    expect(h.bridge.beginPairing()).toEqual({ ok: false, reason: 'ALREADY_PAIRED' });
    expect(rec.calls).toHaveLength(0);

    // Another person in another chat, and another user in the same chat, are still silent.
    resolvePoll(h.client, 3, [
      messageUpdate(7, { messageId: 16, chatId: 999, userId: 888, text: 'let me in' }),
      messageUpdate(8, { messageId: 17, userId: 333, text: 'me too' }),
      messageUpdate(9, { messageId: 18, text: 'now I am trusted' }),
    ]);
    await waitFor(() => rec.calls.length === 1, 'paired message delivered');
    expect(rec.calls).toEqual([['now I am trusted', 18]]);
    expect(h.client.sent).toHaveLength(1); // still only the confirm message
    await h.bridge.stop();
  });

  it('does not answer wrong codes at all (no oracle) and locks after five', async () => {
    const h = makeHarness({ paired: null, digit: digit() });
    await started(h);
    h.bridge.beginPairing();
    for (let i = 0; i < 5; i++) {
      const idx = h.client.polls.length - 1;
      resolvePoll(h.client, idx, [messageUpdate(i + 1, { messageId: 10 + i, text: '99999999' })]);
      await waitFor(() => h.client.polls.length === idx + 2, `poll after attempt ${i + 1}`);
    }
    expect(h.bridge.pairingCode()).toBeNull();
    expect(h.bridge.getPaired()).toBeNull();
    expect(h.client.sent).toHaveLength(0);
    // Even the correct code no longer works after lockout.
    const idx = h.client.polls.length - 1;
    resolvePoll(h.client, idx, [messageUpdate(20, { messageId: 30, text: '12345678' })]);
    await waitFor(() => h.client.polls.length === idx + 2, 'poll after locked submit');
    expect(h.bridge.getPaired()).toBeNull();
    expect(h.client.sent).toHaveLength(0);
    await h.bridge.stop();
  });

  it('stops and reports when the pairing record cannot be saved', async () => {
    const store = makeFakeStore({ pairing: null });
    store.failPairing('STORAGE');
    const h = makeHarness({ store, paired: null, digit: digit() });
    await started(h);
    h.bridge.beginPairing();
    resolvePoll(h.client, 0, [messageUpdate(1, { messageId: 10, text: '12345678' })]);
    await waitFor(() => h.bridge.status().state === 'stopped', 'stopped after store failure');
    expect(h.bridge.status()).toEqual({ state: 'stopped', reason: 'STORAGE' });
    expect(h.bridge.getPaired()).toBeNull();
    expect(h.client.sent).toHaveLength(0);
  });

  it('unpair clears both memory and store', async () => {
    const h = makeHarness();
    await started(h);
    expect(await h.bridge.unpair()).toBe(true);
    expect(h.bridge.getPaired()).toBeNull();
    expect(h.store.state.pairing).toBeNull();
    expect(h.store.events).toContain('clearPairing');
    expect(await h.bridge.notify('hi')).toEqual({ ok: false, reason: 'NOT_PAIRED' });
    await h.bridge.stop();
  });
});

describe('telegram bridge offset persistence', () => {
  it('persists the offset before handing a message to onText', async () => {
    const order: string[] = [];
    const store = makeFakeStore({ pairing: { ...PAIRED } });
    const events = store.events;
    const h = makeHarness({
      store,
      onText: (text, messageId) => {
        events.push(`text:${text}:${messageId}`);
        order.push('text');
      },
    });
    await started(h);
    resolvePoll(h.client, 0, [messageUpdate(41, { messageId: 10, text: 'hi' })]);
    await waitFor(() => order.length === 1, 'text delivered');
    expect(events).toEqual(['setOffset:42', 'text:hi:10']);
    expect(store.state.offset).toBe(42);
    await h.bridge.stop();
  });

  it('persists the offset before onChoice and before pairing', async () => {
    const rec = choicesRecorder();
    const store = makeFakeStore({ pairing: { ...PAIRED } });
    const events = store.events;
    const h = makeHarness({
      store,
      onChoice: (value, messageId) => {
        events.push(`choice:${value}:${messageId}`);
        rec.onChoice(value, messageId);
      },
    });
    await started(h);
    await h.bridge.notify('pick', [{ text: 'A', value: 'v-a' }]);
    const data = h.client.sent[0].inlineButtons?.[0].callbackData ?? '';
    resolvePoll(h.client, 0, [callbackUpdate(7, { callbackQueryId: 'cq-7', data })]);
    await waitFor(() => rec.calls.length === 1, 'choice delivered');
    expect(events).toEqual(['setOffset:8', 'choice:v-a:500']);
    expect(store.state.offset).toBe(8);
    await h.bridge.stop();
  });

  it('stops without dispatching when the offset cannot be persisted', async () => {
    const rec = textsRecorder();
    const store = makeFakeStore({ pairing: { ...PAIRED } });
    store.failOffset('STORAGE');
    const h = makeHarness({ store, onText: rec.onText });
    await started(h);
    resolvePoll(h.client, 0, [messageUpdate(1, { messageId: 10, text: 'must not run' })]);
    await waitFor(() => h.bridge.status().state === 'stopped', 'stopped on offset failure');
    expect(h.bridge.status()).toEqual({ state: 'stopped', reason: 'STORAGE' });
    expect(rec.calls).toHaveLength(0);
    expect(store.state.offset).toBe(0);
    expect(h.client.polls).toHaveLength(1);
  });

  it('does not re-dispatch the same update after a restart', async () => {
    const rec = textsRecorder();
    const store = makeFakeStore({ pairing: { ...PAIRED }, offset: 0 });
    const clock = makeClock();
    const first = makeHarness({ store, clock, onText: rec.onText });
    await started(first);
    resolvePoll(first.client, 0, [messageUpdate(10, { messageId: 10, text: 'first' })]);
    await waitFor(() => rec.calls.length === 1, 'first text');
    await first.bridge.stop();
    expect(store.state.offset).toBe(11);

    // "Restart": new bridge instance on the same persisted store.
    const second = makeHarness({ store, clock, onText: rec.onText });
    await started(second);
    expect(second.client.polls[0].offset).toBe(11);
    expect(second.bridge.getPaired()).toEqual(PAIRED);
    // Telegram re-delivers update 10 plus a new update 11.
    resolvePoll(second.client, 0, [
      messageUpdate(10, { messageId: 10, text: 'first' }),
      messageUpdate(11, { messageId: 11, text: 'second' }),
    ]);
    await waitFor(() => rec.calls.length === 2, 'second text');
    await ticks();
    expect(rec.calls).toEqual([
      ['first', 10],
      ['second', 11],
    ]);
    expect(store.state.offset).toBe(12);
    await second.bridge.stop();
  });
});

describe('telegram bridge retry and fatal codes', () => {
  it('retries with 1, 2, 5, 10, 30, 30 seconds and never gives up', async () => {
    const h = makeHarness();
    await started(h);
    const codes: TelegramErrorCode[] = ['OFFLINE', 'OFFLINE', 'BAD_REPLY', 'OFFLINE', 'BAD_REPLY', 'OFFLINE'];
    for (let i = 0; i < codes.length; i++) {
      await waitFor(() => h.client.polls.length === i + 1, `poll ${i + 1}`);
      failPoll(h.client, i, codes[i]);
      await waitFor(() => h.client.polls.length === i + 2, `poll ${i + 2}`);
    }
    expect(h.clock.sleeps.slice(0, 6)).toEqual([1000, 2000, 5000, 10000, 30000, 30000]);
    expect(h.clock.sleeps.slice(0, 6)).toEqual(RETRY_DELAYS_MS.slice(0, 4).concat([30000, 30000]));
    // Still polling after six failures.
    expect(h.bridge.status()).toEqual({ state: 'running' });
    const retrying = h.statuses.filter((s) => s.state === 'retrying');
    expect(retrying.slice(0, 5).map((s) => s.delayMs)).toEqual([1000, 2000, 5000, 10000, 30000]);
    expect(retrying[0].reason).toBe('OFFLINE');

    // A success resets the backoff.
    resolvePoll(h.client, 6, []);
    await waitFor(() => h.client.polls.length === 8, 'poll after success');
    failPoll(h.client, 7, 'OFFLINE');
    await waitFor(() => h.client.polls.length === 9, 'poll after new failure');
    expect(h.clock.sleeps[6]).toBe(1000);
    await h.bridge.stop();
  });

  it('honours RATE_LIMITED retry_after, with a 1s floor', async () => {
    const h = makeHarness();
    await started(h);
    failPoll(h.client, 0, 'RATE_LIMITED', { retryAfter: 3 });
    await waitFor(() => h.client.polls.length === 2, 'poll 2');
    expect(h.clock.sleeps[0]).toBe(3000);
    expect(h.statuses).toContainEqual({ state: 'retrying', reason: 'RATE_LIMITED', delayMs: 3000 });

    failPoll(h.client, 1, 'RATE_LIMITED', { retryAfter: 0.2 });
    await waitFor(() => h.client.polls.length === 3, 'poll 3');
    expect(h.clock.sleeps[1]).toBe(1000);

    failPoll(h.client, 2, 'RATE_LIMITED');
    await waitFor(() => h.client.polls.length === 4, 'poll 4');
    expect(h.clock.sleeps[2]).toBe(1000);

    // 429 does not consume the offline backoff ladder.
    failPoll(h.client, 3, 'OFFLINE');
    await waitFor(() => h.client.polls.length === 5, 'poll 5');
    expect(h.clock.sleeps[3]).toBe(1000);
    await h.bridge.stop();
  });

  for (const code of ['UNAUTHORIZED', 'CONFLICT'] as const) {
    it(`stops for good on ${code} and reports it`, async () => {
      const h = makeHarness();
      await started(h);
      failPoll(h.client, 0, code);
      await waitFor(() => h.bridge.status().state === 'stopped', 'stopped');
      expect(h.bridge.status()).toEqual({ state: 'stopped', reason: code });
      expect(h.statuses[h.statuses.length - 1]).toEqual({ state: 'stopped', reason: code });
      await ticks();
      expect(h.client.polls).toHaveLength(1);
      expect(h.clock.sleeps).toEqual([]);
      expect(await h.bridge.notify('still there?')).toEqual({ ok: false, reason: 'STOPPED', code });
    });
  }

  it('does not retry after an aborted poll result', async () => {
    const h = makeHarness();
    await started(h);
    failPoll(h.client, 0, 'OFFLINE', { aborted: true });
    await ticks();
    expect(h.client.polls).toHaveLength(1);
    expect(h.clock.sleeps).toEqual([]);
    await h.bridge.stop();
  });
});

describe('telegram bridge notify', () => {
  it('sends to the paired chat without parse_mode and returns ok', async () => {
    const h = makeHarness();
    await started(h);
    expect(await h.bridge.notify('hello *world* _x_ `y`')).toEqual({ ok: true });
    expect(h.client.sent).toHaveLength(1);
    expect(h.client.sent[0]).toMatchObject({ chatId: PAIRED.chatId, text: 'hello *world* _x_ `y`' });
    expect(Object.keys(h.client.sent[0]).sort()).toEqual(['chatId', 'signal', 'text']);
    expect('parse_mode' in h.client.sent[0]).toBe(false);
    expect(h.client.sent[0].inlineButtons).toBeUndefined();
    await h.bridge.stop();
  });

  it('truncates messages over 4096 chars and notes the truncation', async () => {
    const h = makeHarness();
    await started(h);
    const exact = 'x'.repeat(MAX_NOTIFY_TEXT);
    expect(await h.bridge.notify(exact)).toEqual({ ok: true });
    expect(h.client.sent[0].text).toBe(exact);

    expect(await h.bridge.notify('y'.repeat(MAX_NOTIFY_TEXT + 1))).toEqual({ ok: true });
    const truncated = h.client.sent[1].text;
    expect(truncated.length).toBe(MAX_NOTIFY_TEXT);
    expect(truncated.endsWith(TRUNCATED_SUFFIX)).toBe(true);
    expect(truncated.startsWith('y'.repeat(100))).toBe(true);

    // A surrogate pair at the cut boundary is dropped whole, never split.
    const prefixLen = MAX_NOTIFY_TEXT - TRUNCATED_SUFFIX.length - 1;
    const emoji = 'a'.repeat(prefixLen) + '😀' + 'b'.repeat(200);
    expect(await h.bridge.notify(emoji)).toEqual({ ok: true });
    const cut = h.client.sent[2].text;
    expect(cut).toBe('a'.repeat(prefixLen) + TRUNCATED_SUFFIX);
    expect(cut.length).toBeLessThanOrEqual(MAX_NOTIFY_TEXT);
    // No lone surrogate anywhere.
    for (let i = 0; i < cut.length; i++) {
      const code = cut.charCodeAt(i);
      if (code >= 0xd800 && code <= 0xdbff) expect(cut.charCodeAt(i + 1) >= 0xdc00 && cut.charCodeAt(i + 1) <= 0xdfff).toBe(true);
    }
    await h.bridge.stop();
  });

  it('rejects bad requests and refuses before pairing or after stop', async () => {
    const unpaired = makeHarness({ paired: null });
    expect(await unpaired.bridge.notify('hi')).toEqual({ ok: false, reason: 'NOT_PAIRED' });
    expect(await unpaired.bridge.notify('hi', [{ text: 'A', value: 'v' }])).toEqual({ ok: false, reason: 'NOT_PAIRED' });

    const h = makeHarness();
    await started(h);
    expect(await h.bridge.notify('')).toEqual({ ok: false, reason: 'BAD_REQUEST' });
    const tooMany: TelegramNotifyButton[] = Array.from({ length: 101 }, (_, i) => ({ text: `b${i}`, value: `v${i}` }));
    expect(await h.bridge.notify('hi', tooMany)).toEqual({ ok: false, reason: 'BAD_REQUEST' });
    expect(await h.bridge.notify('hi', [{ text: '   ', value: 'v' }])).toEqual({ ok: false, reason: 'BAD_REQUEST' });
    expect(await h.bridge.notify('hi', [{ text: 'A', value: '' }])).toEqual({ ok: false, reason: 'BAD_REQUEST' });
    expect(await h.bridge.notify('hi', [{ text: 'A', value: 'v'.repeat(10001) }])).toEqual({ ok: false, reason: 'BAD_REQUEST' });
    expect(h.client.sent).toHaveLength(0);

    await h.bridge.stop();
    expect(await h.bridge.notify('after stop')).toEqual({ ok: false, reason: 'STOPPED' });
  });

  it('propagates send failures with the client code and forgets the buttons', async () => {
    const rec = choicesRecorder();
    const h = makeHarness({ onChoice: rec.onChoice });
    await started(h);
    h.client.setSendImpl(() => ({ ok: false, code: 'OFFLINE' }));
    expect(await h.bridge.notify('hi', [{ text: 'Go', value: 'v-go' }])).toEqual({
      ok: false,
      reason: 'STOPPED',
      code: 'OFFLINE',
    });
    const data = h.client.sent[0].inlineButtons?.[0].callbackData ?? '';
    expect(data.length).toBeGreaterThan(0);
    h.client.setSendImpl(null);
    resolvePoll(h.client, 0, [callbackUpdate(1, { callbackQueryId: 'cq-1', data })]);
    await waitFor(() => h.client.answered.length === 1, 'callback answered');
    await ticks();
    expect(rec.calls).toHaveLength(0);
    await h.bridge.stop();
  });
});

describe('telegram bridge inline buttons', () => {
  it('keeps the real value on the host and sends only a random id as callback_data', async () => {
    const rec = choicesRecorder();
    const h = makeHarness({ onChoice: rec.onChoice });
    await started(h);
    expect(await h.bridge.notify('verify', [{ text: 'Open', value: 'approve-secret-value-42' }])).toEqual({ ok: true });
    expect(await h.bridge.notify('verify 2', [
      { text: 'One', value: 'value-one' },
      { text: 'Two', value: 'value-two' },
    ])).toEqual({ ok: true });

    const first = h.client.sent[0].inlineButtons;
    expect(first).toHaveLength(1);
    expect(first?.[0].text).toBe('Open');
    const firstData = first?.[0].callbackData ?? '';
    expect(firstData).toMatch(/^[0-9a-f]{16}$/);
    expect(firstData).not.toContain('approve');
    expect(h.client.sent[0].text).not.toContain('approve-secret-value-42');

    const second = h.client.sent[1].inlineButtons ?? [];
    expect(second).toHaveLength(2);
    const ids = [firstData, second[0].callbackData, second[1].callbackData];
    expect(new Set(ids).size).toBe(3);
    for (const id of ids) expect(h.client.sent[1].text).not.toContain(id);

    // Press the first button: original value comes back from memory + messageId of the send.
    resolvePoll(h.client, 0, [callbackUpdate(1, { callbackQueryId: 'cq-1', data: ids[2] })]);
    await waitFor(() => rec.calls.length === 1, 'choice delivered');
    expect(rec.calls[0]).toEqual(['value-two', 501]);
    expect(h.client.answered).toEqual(['cq-1']);

    // Pressing it a second time is answered (spinner cleared) but never fires onChoice again.
    resolvePoll(h.client, 1, [callbackUpdate(2, { callbackQueryId: 'cq-2', data: ids[2] })]);
    await waitFor(() => h.client.answered.length === 2, 'second answer');
    await ticks();
    expect(rec.calls).toHaveLength(1);
    await h.bridge.stop();
  });

  it('generates unique random ids even if the injected generator repeats itself', async () => {
    const h = makeHarness({ buttonId: () => 'same-id' });
    await started(h);
    expect(await h.bridge.notify('two', [
      { text: 'A', value: 'v-a' },
      { text: 'B', value: 'v-b' },
    ])).toEqual({ ok: true });
    const buttons = h.client.sent[0].inlineButtons ?? [];
    expect(buttons).toHaveLength(2);
    expect(buttons[0].callbackData).toBe('same-id');
    expect(buttons[1].callbackData).not.toBe(buttons[0].callbackData);
    expect(buttons[1].callbackData.length).toBeLessThanOrEqual(64);
    await h.bridge.stop();
  });

  it('normalizes button labels and accepts up to 100 buttons', async () => {
    const h = makeHarness();
    await started(h);
    const hundred: TelegramNotifyButton[] = Array.from({ length: 100 }, (_, i) => ({ text: `b${i}`, value: `v${i}` }));
    expect(await h.bridge.notify('many', hundred)).toEqual({ ok: true });
    expect(h.client.sent[0].inlineButtons).toHaveLength(100);

    const longLabel = 'L'.repeat(100);
    expect(await h.bridge.notify('one', [{ text: `  ${longLabel}  `, value: 'v' }])).toEqual({ ok: true });
    expect(h.client.sent[1].inlineButtons?.[0].text).toBe('L'.repeat(64));
    await h.bridge.stop();
  });

  it('expires buttons after 10 minutes and still clears the spinner', async () => {
    const rec = choicesRecorder();
    const h = makeHarness({ onChoice: rec.onChoice });
    await started(h);
    expect(BUTTON_TTL_MS).toBe(10 * 60_000);

    expect(await h.bridge.notify('fresh', [{ text: 'A', value: 'v-fresh' }])).toEqual({ ok: true });
    const fresh = h.client.sent[0].inlineButtons?.[0].callbackData ?? '';
    h.clock.advance(BUTTON_TTL_MS - 1);
    resolvePoll(h.client, 0, [callbackUpdate(1, { callbackQueryId: 'cq-1', data: fresh })]);
    await waitFor(() => rec.calls.length === 1, 'fresh choice');
    expect(rec.calls[0]).toEqual(['v-fresh', 500]);

    expect(await h.bridge.notify('stale', [{ text: 'B', value: 'v-stale' }])).toEqual({ ok: true });
    const stale = h.client.sent[1].inlineButtons?.[0].callbackData ?? '';
    h.clock.advance(BUTTON_TTL_MS);
    resolvePoll(h.client, 1, [callbackUpdate(2, { callbackQueryId: 'cq-2', data: stale })]);
    await waitFor(() => h.client.answered.length === 2, 'stale answered');
    await ticks();
    expect(rec.calls).toHaveLength(1);
    await h.bridge.stop();
  });

  it('requires the exact paired userId + chatId for callbacks and ignores everyone else', async () => {
    const rec = choicesRecorder();
    const h = makeHarness({ onChoice: rec.onChoice });
    await started(h);
    expect(await h.bridge.notify('pick', [{ text: 'A', value: 'v-a' }])).toEqual({ ok: true });
    const data = h.client.sent[0].inlineButtons?.[0].callbackData ?? '';

    resolvePoll(h.client, 0, [
      callbackUpdate(1, { callbackQueryId: 'cq-intruder', userId: 333, data }),
      callbackUpdate(2, { callbackQueryId: 'cq-bot', userIsBot: true, data }),
      callbackUpdate(3, { callbackQueryId: 'cq-group', chatType: 'group', chatId: -100, data }),
      callbackUpdate(4, { callbackQueryId: 'cq-other-chat', chatId: 999, data }),
      callbackUpdate(5, { callbackQueryId: 'cq-nodata', data: null }),
      callbackUpdate(6, { callbackQueryId: 'cq-wrong-id', data: 'not-a-button' }),
      callbackUpdate(7, { callbackQueryId: 'cq-good', data }),
    ]);
    await waitFor(() => rec.calls.length === 1, 'paired callback delivered');
    await ticks();
    // Everyone else got silence, not even answerCallbackQuery.
    expect(h.client.answered).toEqual(['cq-nodata', 'cq-wrong-id', 'cq-good']);
    expect(rec.calls).toEqual([['v-a', 500]]);
    await h.bridge.stop();
  });

  it('ignores callbacks entirely when nobody is paired', async () => {
    const rec = choicesRecorder();
    const h = makeHarness({ paired: null, onChoice: rec.onChoice });
    await started(h);
    resolvePoll(h.client, 0, [callbackUpdate(1, { callbackQueryId: 'cq-1', data: 'anything' })]);
    await waitFor(() => h.client.polls.length === 2, 'poll 2');
    expect(h.client.answered).toHaveLength(0);
    expect(rec.calls).toHaveLength(0);
    await h.bridge.stop();
  });
});

describe('telegram bridge broadcast rate limit', () => {
  it('sends at most 20 per minute and merges the rest into one "还有 N 条"', async () => {
    const h = makeHarness();
    h.clock.setAuto(false);
    await started(h);
    for (let i = 0; i < RATE_LIMIT_MAX; i++) {
      expect(await h.bridge.notify(`m${i}`)).toEqual({ ok: true });
    }
    expect(h.client.sent).toHaveLength(20);
    for (let i = 0; i < 3; i++) {
      expect(await h.bridge.notify(`overflow-${i}`)).toEqual({ ok: true, merged: true });
    }
    expect(h.client.sent).toHaveLength(20);
    await waitFor(() => h.clock.sleeps.length === 1, 'flush waiting for the window');
    expect(h.clock.sleeps[0]).toBe(RATE_LIMIT_WINDOW_MS);

    h.clock.advance(RATE_LIMIT_WINDOW_MS);
    h.clock.release();
    await waitFor(() => h.client.sent.length === 21, 'merged notice sent');
    expect(h.client.sent[20]).toMatchObject({ chatId: PAIRED.chatId, text: '还有 3 条' });
    expect(h.client.sent[20].inlineButtons).toBeUndefined();

    // The window has rolled over: new messages go out normally again.
    expect(await h.bridge.notify('after')).toEqual({ ok: true });
    expect(h.client.sent[21]).toMatchObject({ chatId: PAIRED.chatId, text: 'after' });
    await h.bridge.stop();
  });

  it('does not merge once the 60s window has passed', async () => {
    const h = makeHarness();
    await started(h);
    for (let i = 0; i < RATE_LIMIT_MAX; i++) {
      expect(await h.bridge.notify(`m${i}`)).toEqual({ ok: true });
    }
    expect(h.client.sent).toHaveLength(20);
    h.clock.advance(RATE_LIMIT_WINDOW_MS);
    expect(await h.bridge.notify('m20')).toEqual({ ok: true });
    expect(h.client.sent).toHaveLength(21);
    expect(h.client.sent[20].text).toBe('m20');
    await h.bridge.stop();
  });

  it('drops the pending merge when stopped before the window opens', async () => {
    const h = makeHarness();
    h.clock.setAuto(false);
    await started(h);
    for (let i = 0; i < RATE_LIMIT_MAX; i++) await h.bridge.notify(`m${i}`);
    expect(await h.bridge.notify('overflow')).toEqual({ ok: true, merged: true });
    await waitFor(() => h.clock.sleeps.length === 1, 'flush waiting');
    await h.bridge.stop();
    h.clock.advance(RATE_LIMIT_WINDOW_MS);
    h.clock.release();
    await ticks();
    expect(h.client.sent).toHaveLength(20);
  });

  it('counts only delivered notify calls, not the pairing confirmation', async () => {
    const h = makeHarness({ paired: null, digit: () => 1 });
    await started(h);
    h.bridge.beginPairing();
    resolvePoll(h.client, 0, [messageUpdate(1, { messageId: 10, text: '11111111' })]);
    await waitFor(() => h.client.sent.length === 1, 'confirm sent');
    for (let i = 0; i < RATE_LIMIT_MAX; i++) {
      expect(await h.bridge.notify(`m${i}`)).toEqual({ ok: true });
    }
    expect(h.client.sent).toHaveLength(1 + RATE_LIMIT_MAX);
    await h.bridge.stop();
  });
});
