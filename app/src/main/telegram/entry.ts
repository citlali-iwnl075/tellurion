// S419 (#159): joins the Telegram bridge to the teams. Off until the user turns it on.
// - A message goes only to partners the user named or picked; it is never broadcast silently.
// - Approvals are reminders only. Nothing can be approved from Telegram.

import { randomUUID } from 'node:crypto';
import { promises as fsPromises } from 'node:fs';
import { join } from 'node:path';
import type { ChannelList, DirectActivity, Event, MessagePage, Partner, PartnerList, Channel } from '../../../../protocol/index';
import { MAX_RECIPIENTS } from '../../shared/recipientLimit';
import {
  parseTelegramPatch,
  type TelegramEntryCode,
  type TelegramEntryResult,
  type TelegramEntrySettings,
  type TelegramEntryStatus,
} from '../../shared/telegram';
import { fixedErrorCode } from '../errorCode';
import { renameWithRetry } from '../fsRetry';
import { createTelegramBridge, type TelegramBridge, type TelegramNotifyButton } from './bridge';
import { isValidTelegramToken, type TelegramClient } from './client';
import { TELEGRAM_DIR, maskTelegramToken, type TelegramStore } from './store';
import { EVERYONE, type TelegramTexts } from './texts';

const QUESTION_TTL_MS = 10 * 60_000;
const TASK_TTL_MS = 24 * 60 * 60_000;
const PROGRESS_TTL_MS = 5 * 60_000;
const MAX_TRACKED = 200;
/** A toast about a partner whose reply was just forwarded says nothing new. */
const ANSWERED_MS = 60_000;

export interface TelegramSent {
  messageId: string;
  /** The responder answers a progress question instead of the partners. */
  progress: boolean;
  /** Partners already working, who got the text inside their current run. */
  injected: string[];
}

export interface TelegramRelay {
  title: string;
  body: string;
  channelId: string;
  partnerIds: string[];
}

export interface TelegramEntryOptions {
  userDataPath: string;
  store: TelegramStore;
  encryption: () => boolean;
  createClient: (token: string) => TelegramClient;
  texts: () => TelegramTexts;
  request: () => ((path: string) => Promise<unknown>) | null;
  /** Same path as the app's own composer. Rejects with a fixed code. */
  send: (channelId: string, text: string, recipientIds: string[]) => Promise<TelegramSent>;
  pulse: () => { asks: number; working: string[] } | null;
  now?: () => number;
}

interface Task {
  channelId: string;
  partners: Set<string>;
  injected: Set<string>;
  at: number;
}

interface Named { id: string; name: string }

type SettingsFile = TelegramEntrySettings & { bot: string | null };

export type TelegramEntry = ReturnType<typeof createTelegramEntry>;

const fail = (code: TelegramEntryCode) => ({ ok: false as const, code });

export function createTelegramEntry(options: TelegramEntryOptions) {
  const now = options.now ?? Date.now;
  const { store } = options;
  const dir = join(options.userDataPath, TELEGRAM_DIR);
  const file = join(dir, 'settings.json');

  let settings: SettingsFile = { enabled: false, channelId: null, bot: null };
  let bridge: TelegramBridge | null = null;
  let disposed = false;
  let tail: Promise<unknown> = Promise.resolve();
  const serial = <T>(task: () => Promise<T>): Promise<T> => {
    const run = tail.then(task, task);
    tail = run.catch(() => undefined);
    return run;
  };

  const questions = new Map<string, { text: string; channelId: string; at: number }>();
  const tasks = new Map<string, Task>();
  const progress = new Map<string, number>();
  const answered = new Map<string, number>();
  const told = new Set<string>();
  let waiting: number | null = null;

  const load = async () => {
    try {
      const raw = JSON.parse(await fsPromises.readFile(file, 'utf8')) as Record<string, unknown>;
      const clean = parseTelegramPatch({ enabled: raw?.enabled, channelId: raw?.channelId ?? null });
      if (raw?.version === 1 && clean) {
        settings = { enabled: clean.enabled === true, channelId: clean.channelId ?? null, bot: typeof raw.bot === 'string' ? raw.bot.slice(0, 64) : null };
      }
    } catch {
      // Missing or damaged: stays off.
    }
  };

  const save = async (next: SettingsFile): Promise<boolean> => {
    const tmp = join(dir, `.settings.${randomUUID()}.tmp`);
    try {
      await fsPromises.mkdir(dir, { recursive: true });
      await fsPromises.writeFile(tmp, JSON.stringify({ version: 1, ...next }), 'utf8');
      await renameWithRetry(fsPromises, tmp, file);
      settings = next;
      return true;
    } catch {
      await fsPromises.rm(tmp, { force: true }).catch(() => undefined);
      return false;
    }
  };

  const halt = async () => {
    const old = bridge;
    bridge = null;
    await old?.stop();
  };

  const forget = () => {
    questions.clear();
    tasks.clear();
    progress.clear();
    told.clear();
  };

  /** Make the connection match the settings. */
  const sync = async () => {
    if (disposed || !settings.enabled) return halt();
    if (bridge && bridge.status().state !== 'stopped') return;
    await halt();
    const token = await store.getToken();
    if (!token.ok || !token.data || disposed) return;
    bridge = createTelegramBridge({ client: options.createClient(token.data), store, texts: options.texts, onText, onChoice });
    await bridge.start();
  };

  const say = async (text: string, buttons?: TelegramNotifyButton[]) => {
    await bridge?.notify(text, buttons).catch(() => undefined);
  };

  const get = async <T>(path: string): Promise<T | null> => {
    const request = options.request();
    if (!request) return null;
    return (await request(path).catch(() => null)) as T | null;
  };

  const teams = async (): Promise<Channel[] | null> => {
    const list = await get<ChannelList>('/v1/channels');
    return list ? list.items.filter((c) => c.kind === 'team' && !c.archived) : null;
  };

  const partnerNames = async (): Promise<Map<string, string>> => {
    const list = await get<PartnerList>('/v1/partners');
    return new Map((list?.items ?? []).map((p: Partner) => [p.id, p.name]));
  };

  const membersOf = async (channel: Channel): Promise<Named[]> => {
    const names = await partnerNames();
    const nick = new Map((channel.members ?? []).map((m) => [m.partnerId, m.nickname]));
    const ids = channel.memberIds ?? [...nick.keys()];
    // A paused or removed partner has no catalog entry and cannot take work.
    return ids.filter((id) => names.has(id)).map((id) => ({ id, name: nick.get(id)?.trim() || names.get(id)! }));
  };

  const askTeam = async (list: Channel[]) => {
    if (!list.length) return say(options.texts().noTeam);
    await say(options.texts().pickTeam, list.slice(0, 50).map((c) => ({ text: c.name, value: `team:${c.id}` })));
  };

  const prune = <K, V>(map: Map<K, V>, at: (v: V) => number, ttl: number) => {
    for (const [k, v] of map) if (now() - at(v) >= ttl || map.size > MAX_TRACKED) map.delete(k);
  };

  const deliver = async (channel: Channel, text: string, to: Named[]) => {
    const t = options.texts();
    if (to.length > MAX_RECIPIENTS) return say(t.tooMany);
    let sent: TelegramSent;
    try {
      sent = await options.send(channel.id, text, to.map((p) => p.id));
    } catch (error) {
      const code = fixedErrorCode(error);
      return say(code === 'DISPATCH_OFF' ? t.dispatchOff : code === 'OFFLINE' ? t.offline : t.sendFailed);
    }
    if (sent.progress) {
      progress.set(channel.id, now());
      return say(t.asked);
    }
    prune(tasks, (v) => v.at, TASK_TTL_MS);
    tasks.set(sent.messageId, {
      channelId: channel.id,
      partners: new Set(to.map((p) => p.id)),
      injected: new Set(sent.injected),
      at: now(),
    });
    const inside = to.filter((p) => sent.injected.includes(p.id)).map((p) => p.name);
    const queued = to.filter((p) => !sent.injected.includes(p.id)).map((p) => p.name);
    await say([queued.length ? t.sent(queued, channel.name) : '', inside.length ? t.injected(inside) : ''].filter(Boolean).join('\n'));
  };

  /** Leading @names. `rest` is what follows; `unknown` means an @ that names nobody here. */
  const addressed = (text: string, members: Named[]): { to: Named[]; rest: string; unknown: boolean } => {
    const names = [
      ...EVERYONE.map((name) => ({ name, to: members })),
      ...members.flatMap((m) => [{ name: m.name, to: [m] }]),
    ].sort((a, b) => b.name.length - a.name.length);
    const to = new Map<string, Named>();
    let rest = text.trim();
    while (rest.startsWith('@')) {
      const body = rest.slice(1);
      const hit = names.find((n) => body.toLowerCase().startsWith(n.name.toLowerCase()) && /^($|[\s,，:：、@])/.test(body.slice(n.name.length)));
      if (!hit) return { to: [...to.values()], rest, unknown: true };
      for (const m of hit.to) to.set(m.id, m);
      rest = body.slice(hit.name.length).replace(/^[\s,，:：、]+/, '');
    }
    return { to: [...to.values()], rest, unknown: false };
  };

  async function onText(raw: string): Promise<void> {
    const t = options.texts();
    const text = raw.trim();
    const command = /^\/([a-z]+)(?:@\w+)?$/i.exec(text)?.[1]?.toLowerCase();
    if (command === 'start' || command === 'help') return say(t.help);
    const list = await teams();
    if (!list) return say(t.offline);
    const channel = list.find((c) => c.id === settings.channelId);
    if (command === 'team') return askTeam(list);
    if (command === 'status') {
      const names = await partnerNames();
      const p = options.pulse();
      return say(t.status(channel?.name ?? null, (p?.working ?? []).map((id) => names.get(id) ?? id), p?.asks ?? 0));
    }
    if (!channel) return askTeam(list);
    const members = await membersOf(channel);
    const { to, rest, unknown } = addressed(text, members);
    if (to.length && !unknown) return rest ? deliver(channel, text, to) : say(t.empty);
    if (!to.length && members.length === 1) return deliver(channel, text, members);
    if (!members.length) return say(t.sendFailed);
    prune(questions, (v) => v.at, QUESTION_TTL_MS);
    const id = randomUUID();
    questions.set(id, { text, channelId: channel.id, at: now() });
    await say(t.who, [
      ...members.slice(0, 40).map((m) => ({ text: m.name, value: `send:${id}:${m.id}` })),
      ...(members.length > 1 && members.length <= MAX_RECIPIENTS ? [{ text: t.everyone, value: `send:${id}:*` }] : []),
    ]);
  }

  async function onChoice(value: string): Promise<void> {
    const t = options.texts();
    const list = await teams();
    if (!list) return say(t.offline);
    if (value.startsWith('team:')) {
      const channel = list.find((c) => c.id === value.slice(5));
      if (!channel) return say(t.gone);
      const saved = await serial(() => save({ ...settings, channelId: channel.id }));
      return say(saved ? t.teamSet(channel.name) : t.sendFailed);
    }
    const [, id = '', who = ''] = value.split(':');
    const question = questions.get(id);
    // One question sends once, whichever button comes first.
    questions.delete(id);
    const channel = question && now() - question.at < QUESTION_TTL_MS ? list.find((c) => c.id === question.channelId) : undefined;
    if (!question || !channel) return say(t.gone);
    const members = await membersOf(channel);
    const to = who === '*' ? members : members.filter((m) => m.id === who);
    if (!to.length) return say(t.gone);
    await deliver(channel, question.text, to);
  }

  const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

  /** The partner's answer to that message, or null when it left no text. */
  const replyTo = async (activity: DirectActivity): Promise<string | null> => {
    for (let i = 0; i < 2; i++) {
      if (i) await wait(1_500);
      const page = await get<MessagePage>(`/v1/channels/${encodeURIComponent(activity.channelId)}/messages?limit=30`);
      const hit = page?.items
        .filter((m) => m.authorId === activity.partnerId && m.replyTo?.id === activity.messageId)
        .sort((a, b) => b.channelSeq - a.channelSeq)[0];
      if (hit?.text.trim()) return hit.text.trim();
    }
    return null;
  };

  const settle = async (activity: DirectActivity, task: Task) => {
    const t = options.texts();
    const channel = (await teams())?.find((c) => c.id === activity.channelId);
    const name = (channel && (await membersOf(channel)).find((m) => m.id === activity.partnerId)?.name) || activity.partnerId;
    if (activity.phase === 'failed') return say(t.failed(name));
    if (activity.phase === 'interrupted') return say(t.interrupted(name));
    task.partners.delete(activity.partnerId);
    const text = await replyTo(activity);
    await say(text ? `${name}\n${text}` : t.silent(name));
  };

  const onEvent = (event: Event): void => {
    if (!bridge) return;
    const message = event.kind === 'messageCreated' ? event.message : null;
    if (message?.kind === 'responder') {
      const asked = progress.get(message.channelId);
      if (asked === undefined) return;
      progress.delete(message.channelId);
      if (now() - asked < PROGRESS_TTL_MS) void say(message.text);
      return;
    }
    const a = event.kind === 'activityChanged' ? event.activity : null;
    if (!a || !a.messageId || (a.phase !== 'completed' && a.phase !== 'failed' && a.phase !== 'interrupted')) return;
    // The task's own run, or the run an injected sentence went into.
    const task = tasks.get(a.messageId) ??
      [...tasks.values()].find((x) => x.channelId === a.channelId && x.injected.has(a.partnerId) && x.partners.has(a.partnerId));
    if (!task || task.channelId !== a.channelId || !task.partners.has(a.partnerId)) return;
    // The stream can repeat a final state after a reconnect.
    const key = `${a.runId ?? a.messageId}:${a.partnerId}:${a.phase}`;
    if (told.has(key)) return;
    told.add(key);
    if (told.size > MAX_TRACKED * 2) told.delete(told.values().next().value!);
    answered.set(`${a.channelId}:${a.partnerId}`, now());
    void settle(a, task).catch(() => undefined);
  };

  const relaying = () => bridge !== null && bridge.getPaired() !== null && bridge.status().state !== 'stopped';

  return {
    async start(): Promise<void> {
      await serial(async () => {
        await load();
        await sync();
      });
    },

    async stop(): Promise<void> {
      disposed = true;
      forget();
      await halt();
    },

    async status(): Promise<TelegramEntryResult<TelegramEntryStatus>> {
      const encryption = options.encryption() ? 'available' as const : 'unavailable' as const;
      const token = encryption === 'available' ? await store.getToken() : { ok: true as const, data: null };
      const state = await store.getState();
      if (!token.ok && token.code !== 'CORRUPT') return fail(token.code);
      if (!state.ok && state.code !== 'CORRUPT') return fail(state.code);
      const damaged = !token.ok || !state.ok;
      const live = bridge?.status();
      const pending = bridge?.pairingCode() ?? null;
      const paired = bridge ? bridge.getPaired() : state.ok ? state.data.pairing : null;
      return {
        ok: true,
        data: {
          enabled: settings.enabled,
          channelId: settings.channelId,
          token: token.ok && token.data ? { set: true, masked: maskTelegramToken(token.data) } : { set: false },
          bot: settings.bot,
          paired: paired?.displayName ?? null,
          code: pending ? { code: pending.code, expiresAt: pending.expiresAt } : null,
          encryption,
          state: !settings.enabled ? 'off' : live ? (live.state === 'idle' ? 'running' : live.state) : 'stopped',
          ...(damaged ? { reason: 'CORRUPT' } : live?.reason ? { reason: live.reason } : {}),
        },
      };
    },

    patch(value: unknown): Promise<TelegramEntryResult<null>> {
      const clean = parseTelegramPatch(value);
      if (!clean) return Promise.resolve(fail('INVALID'));
      return serial(async () => {
        if (clean.enabled) {
          const token = await store.getToken();
          if (!token.ok) return fail(token.code);
          if (!token.data) return fail('MISSING');
        }
        if (!(await save({ ...settings, ...clean }))) return fail('STORAGE');
        if (clean.enabled === false) forget();
        // Turning it on again is also how a stopped connection is retried.
        await sync();
        return { ok: true as const, data: null };
      });
    },

    /** Asks Telegram who the bot is first. A token that does not work is never stored. */
    setToken(value: unknown): Promise<TelegramEntryResult<{ bot: string | null }>> {
      const token = typeof value === 'string' ? value.trim() : '';
      if (!isValidTelegramToken(token) || !token.includes(':')) return Promise.resolve(fail('INVALID'));
      if (!options.encryption()) return Promise.resolve(fail('UNAVAILABLE'));
      return serial(async () => {
        const me = await options.createClient(token).getMe();
        if (!me.ok) return fail(me.code);
        if (!me.data.isBot) return fail('INVALID');
        await halt();
        forget();
        const saved = await store.setToken(token);
        if (!saved.ok) {
          await sync();
          return fail(saved.code);
        }
        const bot = me.data.username;
        if (!(await save({ ...settings, bot }))) return fail('STORAGE');
        await sync();
        return { ok: true as const, data: { bot } };
      });
    },

    removeToken(): Promise<TelegramEntryResult<null>> {
      return serial(async () => {
        await halt();
        forget();
        const removed = await store.removeToken();
        if (!removed.ok) return fail(removed.code);
        return (await save({ ...settings, enabled: false, bot: null })) ? { ok: true as const, data: null } : fail('STORAGE');
      });
    },

    beginPairing(): TelegramEntryResult<{ code: string; expiresAt: number }> {
      if (!bridge || bridge.status().state === 'stopped') return fail('STOPPED');
      const begun = bridge.beginPairing();
      return begun.ok ? { ok: true, data: { code: begun.code, expiresAt: begun.expiresAt } } : fail('ALREADY_PAIRED');
    },

    cancelPairing(): TelegramEntryResult<null> {
      bridge?.cancelPairing();
      return { ok: true, data: null };
    },

    unpair(): Promise<TelegramEntryResult<null>> {
      return serial(async () => {
        forget();
        const cleared = bridge ? await bridge.unpair() : (await store.clearPairing()).ok;
        return cleared ? { ok: true as const, data: null } : fail('STORAGE');
      });
    },

    onEvent,
    relaying,

    /** A desktop notification, for someone who is not at the desk. Names and state only. */
    relay(toast: TelegramRelay): void {
      if (!relaying()) return;
      prune(answered, (v) => v, ANSWERED_MS);
      if (toast.partnerIds.length && toast.partnerIds.every((id) => answered.has(`${toast.channelId}:${id}`))) return;
      void say([toast.title, toast.body].filter(Boolean).join('\n'));
    },

    /** Called with every count. Speaks only when it grew while nobody was looking at the app. */
    onWaiting(count: number, away: boolean): void {
      const before = waiting;
      waiting = count;
      if (before !== null && count > before && away && relaying()) void say(options.texts().waiting(count));
    },
  };
}
