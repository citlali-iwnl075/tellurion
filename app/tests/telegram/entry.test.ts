// @vitest-environment node
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Event } from '../../../protocol/index';
import type { TelegramClient, TelegramResult, TelegramSendInput, TelegramUpdate } from '../../src/main/telegram/client';
import { createTelegramEntry, type TelegramEntry, type TelegramSent } from '../../src/main/telegram/entry';
import { createTelegramStore } from '../../src/main/telegram/store';
import { telegramTexts } from '../../src/main/telegram/texts';

const TOKEN = '123:abc_DEF';
const ME = { chatId: 11, userId: 22 };
const T = telegramTexts('zh-CN');
const crypto = {
  isEncryptionAvailable: () => true,
  encryptString: (s: string) => Buffer.from(`x${s}`),
  decryptString: (b: Buffer) => b.toString().slice(1),
};
const partners = [{ id: 'claude', name: 'Claude' }, { id: 'codex', name: 'Codex' }];
const team = (id: string, memberIds: string[], extra = {}) => ({
  id, teamId: id, kind: 'team', name: `团队${id}`, memberIds, members: memberIds.map((partnerId) => ({ partnerId, nickname: partnerId === 'codex' ? '龙娘' : null })), ...extra,
});

let dir = '';
let entry: TelegramEntry;
let sent: TelegramSendInput[];
let feed: (u: TelegramUpdate[]) => void;
let getMe: TelegramResult<{ id: number; isBot: boolean; username: string | null; firstName: string | null }>;
let channels: object[] | null;
let messages: object[];
let clients: number;
let send: ReturnType<typeof vi.fn<(c: string, t: string, r: string[]) => Promise<TelegramSent>>>;
let updateId = 0;

function make() {
  let waiting: ((r: TelegramResult<TelegramUpdate[]>) => void) | null = null;
  const queue: TelegramUpdate[][] = [];
  feed = (u) => {
    if (waiting) {
      waiting({ ok: true, data: u });
      waiting = null;
    } else queue.push(u);
  };
  const client: TelegramClient = {
    getMe: async () => getMe,
    getUpdates: (input) => new Promise((resolve) => {
      const next = queue.shift();
      if (next) return resolve({ ok: true, data: next });
      waiting = resolve;
      input?.signal?.addEventListener('abort', () => resolve({ ok: false, code: 'OFFLINE', aborted: true }), { once: true });
    }),
    sendMessage: async (input) => {
      sent.push(input);
      return { ok: true, data: { messageId: 900 + sent.length } };
    },
    answerCallbackQuery: async () => ({ ok: true, data: true }),
  };
  return createTelegramEntry({
    userDataPath: dir,
    store: createTelegramStore({ userDataPath: dir, safeStorage: crypto }),
    encryption: () => true,
    createClient: () => {
      clients++;
      return client;
    },
    texts: () => T,
    request: () => channels && (async (path) => {
      if (path === '/v1/channels') return { items: channels };
      if (path === '/v1/partners') return { items: partners };
      if (path.includes('/messages')) return { items: messages };
      throw new Error('NOT_FOUND');
    }),
    send,
    pulse: () => ({ asks: 2, working: ['claude'] }),
  });
}

const message = (text: string, from = ME): TelegramUpdate => ({
  updateId: ++updateId,
  message: { messageId: updateId, chatId: from.chatId, chatType: 'private', userId: from.userId, userIsBot: false, displayName: 'Alex', text, date: Math.floor(Date.now() / 1000), isForwarded: false, hasSenderChat: false },
});
const press = (data: string): TelegramUpdate => ({
  updateId: ++updateId,
  callbackQuery: { callbackQueryId: 'q', userId: ME.userId, userIsBot: false, chatId: ME.chatId, chatType: 'private', messageId: 1, data },
});
const until = (check: () => void) => vi.waitFor(check, { timeout: 3_000, interval: 5 });
const texts = () => sent.map((s) => s.text);
const button = (label: string) => sent.at(-1)!.inlineButtons!.find((b) => b.text === label)!.callbackData;

/** Says something and waits for the bot's next words. */
async function type(text: string) {
  const n = sent.length;
  feed([message(text)]);
  await until(() => expect(sent.length).toBeGreaterThan(n));
}

async function pair() {
  expect((await entry.setToken(TOKEN)).ok).toBe(true);
  expect((await entry.patch({ enabled: true, channelId: 'a' })).ok).toBe(true);
  const begun = entry.beginPairing();
  if (!begun.ok) throw new Error(begun.code);
  await type(begun.data.code);
  expect(texts()).toEqual([T.paired]);
  sent.length = 0;
}

const activity = (phase: string, over = {}): Event => ({
  kind: 'activityChanged', channelId: 'a',
  activity: { channelId: 'a', partnerId: 'claude', runId: 'r1', messageId: 'm1', phase, ...over },
}) as unknown as Event;
const reply = (text: string, over = {}) => ({ authorId: 'claude', channelSeq: 5, text, replyTo: { id: 'm1' }, ...over });

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 's419-'));
  sent = [];
  clients = 0;
  messages = [];
  channels = [team('a', ['claude', 'codex']), team('b', ['claude'])];
  getMe = { ok: true, data: { id: 1, isBot: true, username: 'my_bot', firstName: 'x' } };
  send = vi.fn(async (): Promise<TelegramSent> => ({ messageId: 'm1', progress: false, injected: [] }));
  entry = make();
  await entry.start();
});
afterEach(async () => {
  await entry.stop();
  await rm(dir, { recursive: true, force: true });
});

describe('turning it on', () => {
  it('is off and makes no connection until the user asks', async () => {
    expect(await entry.status()).toMatchObject({ ok: true, data: { enabled: false, state: 'off', token: { set: false } } });
    expect(await entry.patch({ enabled: true })).toEqual({ ok: false, code: 'MISSING' });
    expect(clients).toBe(0);
  });

  it('does not keep a token Telegram refuses', async () => {
    getMe = { ok: false, code: 'UNAUTHORIZED' };
    expect(await entry.setToken(TOKEN)).toEqual({ ok: false, code: 'UNAUTHORIZED' });
    expect(await entry.status()).toMatchObject({ data: { token: { set: false } } });
  });

  it('never shows the token, and survives a restart', async () => {
    await pair();
    expect(JSON.stringify(await entry.status())).not.toContain(TOKEN);
    for (const f of ['settings.json', 'state.json']) expect(await readFile(join(dir, 'telegram', f), 'utf8')).not.toContain(TOKEN);
    await entry.stop();
    entry = make();
    await entry.start();
    expect(await entry.status()).toMatchObject({ data: { enabled: true, state: 'running', paired: 'Alex', bot: 'my_bot', channelId: 'a' } });
  });

  it('removing the bot switches it off and forgets the pairing', async () => {
    await pair();
    await entry.removeToken();
    expect(await entry.status()).toMatchObject({ data: { enabled: false, state: 'off', paired: null, token: { set: false } } });
  });

  it('refuses unknown settings', async () => {
    for (const bad of [{}, null, { enabled: 1 }, { channelId: '../x' }, { enabled: false, token: 'x' }]) expect(await entry.patch(bad)).toEqual({ ok: false, code: 'INVALID' });
  });
});

describe('messages in', () => {
  beforeEach(pair);

  it('sends to the named partner only', async () => {
    await type('@龙娘 看一下测试');
    expect(send.mock.calls).toEqual([['a', '@龙娘 看一下测试', ['codex']]]);
    expect(texts()).toEqual([T.sent(['龙娘'], '团队a')]);
  });

  it('takes several names, and everyone', async () => {
    await type('@Claude @龙娘 开工');
    await type('@全体 开工');
    expect(send.mock.calls.map((c) => c[2])).toEqual([['claude', 'codex'], ['claude', 'codex']]);
  });

  it('asks who it is for, never broadcasts, and sends once per question', async () => {
    await type('开工');
    expect(send).not.toHaveBeenCalled();
    expect(sent.at(-1)!.inlineButtons!.map((b) => b.text)).toEqual(['Claude', '龙娘', T.everyone]);
    const [one, all] = [button('Claude'), button(T.everyone)];
    feed([press(one), press(all)]);
    await until(() => expect(texts()).toContain(T.gone));
    expect(send.mock.calls).toEqual([['a', '开工', ['claude']]]);
  });

  it('does not guess a name that is not in the team', async () => {
    await type('@Claudette 开工');
    expect(send).not.toHaveBeenCalled();
    expect(texts()).toEqual([T.who]);
    await type('@Claude');
    expect(texts().at(-1)).toBe(T.empty);
  });

  it('ignores everybody else', async () => {
    feed([message('@Claude 开工', { chatId: 99, userId: 98 })]);
    await type('/help');
    expect(send).not.toHaveBeenCalled();
    expect(texts()).toEqual([T.help]);
  });

  it('switches team with /team', async () => {
    await type('/team');
    const n = sent.length;
    feed([press(button('团队b'))]);
    await until(() => expect(sent.length).toBeGreaterThan(n));
    // A team of one needs no question.
    await type('开工');
    expect(send.mock.calls).toEqual([['b', '开工', ['claude']]]);
  });

  it('asks for a team when the chosen one is gone', async () => {
    channels = [team('a', ['claude'], { archived: true }), team('b', ['claude'])];
    await type('@Claude 开工');
    expect(send).not.toHaveBeenCalled();
    expect(sent.at(-1)!.inlineButtons!.map((b) => b.text)).toEqual(['团队b']);
  });

  it('says so when nothing was sent', async () => {
    send.mockRejectedValueOnce(new Error('DISPATCH_OFF')).mockRejectedValueOnce(new Error('HTTP 500: C:\\secret'));
    await type('@Claude 开工');
    await type('@Claude 开工');
    channels = null;
    await type('@Claude 开工');
    expect(texts()).toEqual([T.dispatchOff, T.sendFailed, T.offline]);
  });

  it('answers /status', async () => {
    await type('/status');
    expect(texts()).toEqual([T.status('团队a', ['Claude'], 2)]);
  });
});

describe('answers out', () => {
  beforeEach(pair);

  it('returns the reply to that message once, and mutes the notification about it', async () => {
    messages = [reply('别的', { replyTo: { id: 'other' } }), reply('做好了')];
    await type('@Claude 开工');
    entry.onEvent(activity('running'));
    entry.onEvent(activity('completed'));
    entry.onEvent(activity('completed'));
    await until(() => expect(texts()).toContain('Claude\n做好了'));
    entry.relay({ title: 'Claude', body: '回复了', channelId: 'a', partnerIds: ['claude'] });
    entry.relay({ title: 'Codex', body: '回复了', channelId: 'a', partnerIds: ['codex'] });
    await until(() => expect(texts()).toContain('Codex\n回复了'));
    expect(texts().filter((x) => x.startsWith('Claude'))).toEqual(['Claude\n做好了']);
  });

  it('still returns the reply when an interrupted job is continued', async () => {
    messages = [reply('续上了')];
    await type('@Claude 开工');
    entry.onEvent(activity('interrupted'));
    entry.onEvent(activity('completed', { runId: 'r2' }));
    await until(() => expect(texts()).toEqual(expect.arrayContaining([T.interrupted('Claude'), 'Claude\n续上了'])));
  });

  it('says nothing about work that did not start here', async () => {
    messages = [reply('秘密')];
    entry.onEvent(activity('completed'));
    await type('/help');
    expect(texts()).toEqual([T.help]);
  });

  it('follows text that joined a run already in progress', async () => {
    send.mockResolvedValueOnce({ messageId: 'mine', progress: false, injected: ['claude'] });
    messages = [reply('一起做完了', { replyTo: { id: 'earlier' } })];
    await type('@Claude 顺便改标题');
    expect(texts()).toEqual([T.injected(['Claude'])]);
    entry.onEvent(activity('completed', { messageId: 'earlier' }));
    await until(() => expect(texts()).toContain('Claude\n一起做完了'));
  });

  it('forwards the answer to a progress question', async () => {
    send.mockResolvedValueOnce({ messageId: 'q', progress: true, injected: [] });
    await type('@Claude 进度怎样');
    const answer = { kind: 'messageCreated', message: { kind: 'responder', channelId: 'a', text: '做到一半' } } as unknown as Event;
    entry.onEvent(answer);
    entry.onEvent(answer);
    await until(() => expect(texts()).toContain('做到一半'));
    expect(texts()).toEqual([T.asked, '做到一半']);
  });

  it('reminds about new decisions only while the user is away', async () => {
    entry.onWaiting(1, true); // first reading after start
    entry.onWaiting(2, false);
    entry.onWaiting(3, true);
    entry.onWaiting(2, true);
    await until(() => expect(texts()).toEqual([T.waiting(3)]));
  });

  it('goes quiet once unpaired or switched off', async () => {
    await entry.unpair();
    entry.relay({ title: 'x', body: 'y', channelId: 'a', partnerIds: [] });
    expect(entry.relaying()).toBe(false);
    await entry.patch({ enabled: false });
    expect(await entry.status()).toMatchObject({ data: { state: 'off', paired: null } });
    expect(sent).toEqual([]);
  });
});
