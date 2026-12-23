// @vitest-environment node
// S154 (#113): main-side notification wiring — settings IPC, toast on unfocused completion,
// click → focus + notify:open, locale, cache invalidation, destroy.
import * as fsp from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BrowserWindow } from 'electron';
import type { Channel, DirectActivity, Event as WireEvent, Partner } from '../../protocol/index';

const fake = vi.hoisted(() => {
  class FakeNotification {
    static instances: FakeNotification[] = [];
    title: string;
    body: string;
    shown = false;
    closed = false;
    handlers = new Map<string, () => void>();
    constructor(options: { title: string; body: string }) {
      this.title = options.title;
      this.body = options.body;
      FakeNotification.instances.push(this);
    }
    on(event: string, cb: () => void): void {
      this.handlers.set(event, cb);
    }
    show(): void {
      this.shown = true;
    }
    close(): void {
      this.closed = true;
    }
    emit(event: string): void {
      this.handlers.get(event)?.();
    }
  }
  return {
    handlers: new Map<string, (event: unknown, ...args: unknown[]) => unknown>(),
    listeners: new Map<string, (event: unknown, ...args: unknown[]) => void>(),
    FakeNotification,
  };
});

vi.mock('electron', () => ({
  ipcMain: {
    handle: (channel: string, handler: (event: unknown, ...args: unknown[]) => unknown): void => {
      fake.handlers.set(channel, handler);
    },
    removeHandler: (channel: string): void => {
      fake.handlers.delete(channel);
    },
    on: (channel: string, listener: (event: unknown, ...args: unknown[]) => void): void => {
      fake.listeners.set(channel, listener);
    },
    removeListener: (channel: string, listener: (event: unknown, ...args: unknown[]) => void): void => {
      if (fake.listeners.get(channel) === listener) fake.listeners.delete(channel);
    },
  },
  app: { getPath: () => 'C:\\unused-user-data', getLocale: () => 'zh-CN' },
  Notification: fake.FakeNotification,
}));

vi.mock('../src/main/ipcGuard', () => ({
  senderIs: (event: unknown, win: unknown) => win !== null && win !== undefined && event === win,
}));

import { currentUiLocale, destroyRunNotify, notifySettled, registerRunNotifyIpc, runNotifyOnEvent, type RunNotifyOptions } from '../src/main/notify/runNotify';

const T0 = 1_800_000_000_000;

interface FakeWin {
  win: BrowserWindow;
  state: { focused: boolean; minimized: boolean; destroyed: boolean; shows: number; focuses: number; restores: number };
  sent: Array<{ channel: string; payload: unknown }>;
}

function makeWin(focused = false): FakeWin {
  const state = { focused, minimized: false, destroyed: false, shows: 0, focuses: 0, restores: 0 };
  const sent: Array<{ channel: string; payload: unknown }> = [];
  const win = {
    isDestroyed: () => state.destroyed,
    isFocused: () => state.focused,
    isMinimized: () => state.minimized,
    restore: () => {
      state.minimized = false;
      state.restores += 1;
    },
    show: () => {
      state.shows += 1;
    },
    focus: () => {
      state.focuses += 1;
    },
    webContents: {
      send: (channel: string, payload: unknown) => {
        sent.push({ channel, payload });
      },
    },
  } as unknown as BrowserWindow;
  return { win, state, sent };
}

function act(
  channelId: string,
  partnerId: string,
  phase: DirectActivity['phase'],
  over: Partial<DirectActivity> = {}
): DirectActivity {
  return {
    channelId,
    partnerId,
    seq: 1,
    runId: null,
    messageId: null,
    phase,
    queued: 0,
    busySince: null,
    thinkingSeconds: 0,
    steps: [],
    ...over,
  };
}

function ev(seq: number, activity: DirectActivity, createdAt: number): WireEvent {
  return { seq, kind: 'activityChanged', channelId: activity.channelId, createdAt, activity } as unknown as WireEvent;
}

function channelList(teamName = '开发团队'): Channel[] {
  return [
    {
      id: 'team-1',
      teamId: 'team-1',
      kind: 'team',
      name: teamName,
      partnerId: null,
      members: [
        { partnerId: 'claude', nickname: '小克', role: 'owner', joinedAt: T0 },
        { partnerId: 'codex', nickname: '龙娘', role: 'member', joinedAt: T0 },
      ],
      createdAt: T0,
      updatedAt: T0,
    },
    {
      id: 'direct-1',
      teamId: 'team-1',
      kind: 'direct',
      name: 'Gemini',
      partnerId: 'gemini',
      members: [],
      createdAt: T0,
      updatedAt: T0,
    },
  ] as unknown as Channel[];
}

const partners: Partner[] = [
  { id: 'claude', name: 'Claude', product: 'claude-code', color: '#d97757', initial: 'C' },
  { id: 'codex', name: 'Codex', product: 'codex', color: '#10a37f', initial: 'C' },
  { id: 'gemini', name: 'Gemini', product: 'gemini', color: '#4285f4', initial: 'G' },
] as unknown as Partner[];

interface Env {
  dir: string;
  fw: FakeWin;
  clock: { value: number };
  requests: { calls: number; channels: Channel[]; offline: boolean };
}

const dirs: string[] = [];

async function makeEnv(options: { dir?: string; health?: RunNotifyOptions['health']; focused?: boolean; systemLocale?: string; offline?: boolean; relay?: RunNotifyOptions['relay'] } = {}): Promise<Env> {
  const dir = options.dir ?? await fsp.mkdtemp(join(tmpdir(), 'tellurion-notify-ipc-'));
  if (!options.dir) dirs.push(dir);
  const clock = { value: T0 };
  const fw = makeWin(options.focused ?? false);
  const requests = { calls: 0, channels: channelList(), offline: options.offline ?? false };
  registerRunNotifyIpc(() => fw.win, {
    userDataPath: dir,
    now: () => clock.value,
    health: options.health,
    relay: options.relay,
    systemLocale: () => options.systemLocale ?? 'zh-CN',
    request: () => {
      if (requests.offline) return null;
      return async (path: string) => {
        requests.calls += 1;
        if (path === '/v1/channels') return { items: requests.channels };
        if (path === '/v1/partners') return { items: partners };
        throw new Error(`unexpected ${path}`);
      };
    },
  });
  return { dir, fw, clock, requests };
}

function call(channel: string, event: unknown, ...args: unknown[]): unknown {
  const handler = fake.handlers.get(channel);
  expect(handler, `handler for ${channel}`).toBeTypeOf('function');
  return handler!(event, ...args);
}

async function feedLongRun(
  clock: { value: number },
  channelId: string,
  partnerId: string,
  runId: string,
  outcome: 'completed' | 'failed' = 'completed'
): Promise<void> {
  runNotifyOnEvent(ev(1, act(channelId, partnerId, 'running', { runId, busySince: clock.value }), clock.value));
  clock.value += 40_000;
  runNotifyOnEvent(ev(2, act(channelId, partnerId, outcome, { runId }), clock.value));
  await vi.advanceTimersByTimeAsync(10_000);
}

beforeEach(() => {
  fake.handlers.clear();
  fake.listeners.clear();
  fake.FakeNotification.instances.length = 0;
  vi.useFakeTimers();
});

afterEach(async () => {
  destroyRunNotify();
  vi.useRealTimers();
  for (const dir of dirs.splice(0)) await fsp.rm(dir, { recursive: true, force: true });
});

describe('S419 second place for notices', () => {
  it('still gets them with desktop notices off, and never gets the user\'s prompt', async () => {
    const send = vi.fn();
    const { fw, clock } = await makeEnv({ relay: { active: () => true, send } });
    await call('notify:patch', fw.win, { enabled: false });
    await feedLongRun(clock, 'team-1', 'claude', 'r1');
    expect(send).toHaveBeenLastCalledWith({ title: '小克', body: '回复了 · 开发团队', channelId: 'team-1', partnerIds: ['claude'] });
    const done = { 'zh-CN': '视频好了', 'zh-TW': '', en: '', ja: '' };
    notifySettled(done, '我的提示词', 'team-1', 'claude');
    await vi.advanceTimersByTimeAsync(0);
    expect(send).toHaveBeenLastCalledWith({ title: '视频好了', body: '小克 · 开发团队', channelId: 'team-1', partnerIds: [] });
    expect(fake.FakeNotification.instances).toHaveLength(0);
  });
});

describe('S154 notify settings IPC', () => {
  it('notify:get defaults to enabled and rejects other senders / extra args', async () => {
    const { fw } = await makeEnv();
    const other = makeWin();
    await expect(call('notify:get', fw.win)).resolves.toEqual({ ok: true, data: { enabled: true } });
    await expect(call('notify:get', other.win)).resolves.toEqual({ ok: false, code: 'FORBIDDEN' });
    await expect(call('notify:get', fw.win, 'x')).resolves.toEqual({ ok: false, code: 'INVALID' });
  });

  it('notify:patch validates, persists and guards the sender', async () => {
    const { dir, fw } = await makeEnv();
    const other = makeWin();
    await expect(call('notify:patch', fw.win, { enabled: false })).resolves.toEqual({ ok: true, data: { enabled: false } });
    await expect(call('notify:get', fw.win)).resolves.toEqual({ ok: true, data: { enabled: false } });
    const raw = JSON.parse(await fsp.readFile(join(dir, 'notify', 'settings.json'), 'utf8'));
    expect(raw).toEqual({ version: 1, enabled: false });
    await expect(call('notify:patch', other.win, { enabled: true })).resolves.toEqual({ ok: false, code: 'FORBIDDEN' });
    await expect(call('notify:patch', fw.win, { enabled: 'yes' })).resolves.toEqual({ ok: false, code: 'INVALID' });
    await expect(call('notify:patch', fw.win)).resolves.toEqual({ ok: false, code: 'INVALID' });
    await expect(call('notify:patch', fw.win, { enabled: true }, 'extra')).resolves.toEqual({ ok: false, code: 'INVALID' });
    await expect(call('notify:get', fw.win)).resolves.toEqual({ ok: true, data: { enabled: false } });
  });

  it('notify:setLocale only accepts the four app languages from the main window', async () => {
    const { fw, clock } = await makeEnv({ systemLocale: 'zh-CN' });
    const other = makeWin();
    const listener = fake.listeners.get('notify:setLocale');
    expect(listener).toBeTypeOf('function');
    listener!(other.win, 'en'); // ignored
    await feedLongRun(clock, 'team-1', 'claude', 'r1');
    expect(fake.FakeNotification.instances).toHaveLength(1);
    expect(fake.FakeNotification.instances[0].body).toBe('回复了 · 开发团队');

    fake.FakeNotification.instances.length = 0;
    listener!(fw.win, 'klingon'); // ignored
    listener!(fw.win, 42); // ignored
    await feedLongRun(clock, 'team-1', 'claude', 'r2');
    expect(fake.FakeNotification.instances[0].body).toBe('回复了 · 开发团队');

    fake.FakeNotification.instances.length = 0;
    listener!(fw.win, 'en');
    await feedLongRun(clock, 'team-1', 'claude', 'r3');
    expect(fake.FakeNotification.instances[0]).toMatchObject({ title: '小克', body: 'Replied · 开发团队' });
  });

  it('currentUiLocale reports the renderer language only after notify:setLocale, and resets on destroy', async () => {
    expect(currentUiLocale()).toBeNull();
    const { fw } = await makeEnv({ systemLocale: 'zh-CN' });
    // System locale alone does not count as the UI language.
    expect(currentUiLocale()).toBeNull();
    const other = makeWin();
    const listener = fake.listeners.get('notify:setLocale');
    expect(listener).toBeTypeOf('function');
    listener!(other.win, 'ja'); // other sender ignored
    expect(currentUiLocale()).toBeNull();
    listener!(fw.win, 'ja');
    expect(currentUiLocale()).toBe('ja');
    listener!(fw.win, 'klingon'); // invalid value ignored
    expect(currentUiLocale()).toBe('ja');
    listener!(fw.win, 'zh-TW');
    expect(currentUiLocale()).toBe('zh-TW');
    destroyRunNotify();
    expect(currentUiLocale()).toBeNull();
  });
});

describe('S154 notify end-to-end', () => {
  it('shows one Windows toast for a long run when unfocused; click focuses the window and opens the team', async () => {
    const { fw, clock } = await makeEnv({ systemLocale: 'zh-CN' });
    await feedLongRun(clock, 'team-1', 'claude', 'r1');
    expect(fake.FakeNotification.instances).toHaveLength(1);
    const toast = fake.FakeNotification.instances[0];
    expect(toast).toMatchObject({ title: '小克', body: '回复了 · 开发团队', shown: true });

    fw.state.minimized = true;
    toast.emit('click');
    expect(fw.state.focuses).toBe(1);
    expect(fw.state.shows).toBe(1);
    expect(fw.state.restores).toBe(1);
    expect(fw.state.minimized).toBe(false);
    expect(fw.sent).toEqual([{ channel: 'notify:open', payload: { channelId: 'team-1', teamId: 'team-1', direct: false } }]);
  });

  it('failed runs say 没完成; direct chats open the parallel view', async () => {
    const { fw, clock } = await makeEnv();
    await feedLongRun(clock, 'direct-1', 'gemini', 'r1', 'failed');
    const toast = fake.FakeNotification.instances[0];
    expect(toast).toMatchObject({ title: 'Gemini', body: '没完成' });
    toast.emit('click');
    expect(fw.sent).toEqual([{ channel: 'notify:open', payload: { channelId: 'direct-1', teamId: 'team-1', direct: true } }]);
  });

  it('stays quiet when the window has focus, and does not focus/send when the window is gone', async () => {
    const { fw, clock } = await makeEnv({ focused: true });
    await feedLongRun(clock, 'team-1', 'claude', 'r1');
    expect(fake.FakeNotification.instances).toHaveLength(0);

    fw.state.focused = false;
    await feedLongRun(clock, 'team-1', 'claude', 'r2');
    expect(fake.FakeNotification.instances).toHaveLength(1);
    const toast = fake.FakeNotification.instances[0];
    fw.state.destroyed = true;
    toast.emit('click');
    expect(fw.state.focuses).toBe(0);
    expect(fw.sent).toHaveLength(0);
  });

  it('the settings switch off silences toasts and turning it back on restores them', async () => {
    const { fw, clock } = await makeEnv();
    await expect(call('notify:patch', fw.win, { enabled: false })).resolves.toEqual({ ok: true, data: { enabled: false } });
    await feedLongRun(clock, 'team-1', 'claude', 'r1');
    expect(fake.FakeNotification.instances).toHaveLength(0);

    await expect(call('notify:patch', fw.win, { enabled: true })).resolves.toEqual({ ok: true, data: { enabled: true } });
    await feedLongRun(clock, 'team-1', 'claude', 'r2');
    expect(fake.FakeNotification.instances).toHaveLength(1);
  });

  it('merges two partners from the same team into one toast', async () => {
    const { clock } = await makeEnv();
    runNotifyOnEvent(ev(1, act('team-1', 'claude', 'running', { runId: 'r1', busySince: clock.value }), clock.value));
    runNotifyOnEvent(ev(2, act('team-1', 'codex', 'running', { runId: 'r2', busySince: clock.value }), clock.value));
    clock.value += 40_000;
    runNotifyOnEvent(ev(3, act('team-1', 'claude', 'completed', { runId: 'r1' }), clock.value));
    await vi.advanceTimersByTimeAsync(3000);
    clock.value += 3000;
    runNotifyOnEvent(ev(4, act('team-1', 'codex', 'completed', { runId: 'r2' }), clock.value));
    await vi.advanceTimersByTimeAsync(7000);
    expect(fake.FakeNotification.instances).toHaveLength(1);
    expect(fake.FakeNotification.instances[0]).toMatchObject({ title: '开发团队', body: '2 位伙伴回复了' });
  });

  it('re-reads channel names after channelsChanged', async () => {
    const { clock, requests } = await makeEnv();
    await feedLongRun(clock, 'team-1', 'claude', 'r1');
    expect(fake.FakeNotification.instances[0].body).toBe('回复了 · 开发团队');
    const callsBefore = requests.calls;

    requests.channels = channelList('改名后的团队');
    runNotifyOnEvent({ seq: 9, kind: 'channelsChanged', createdAt: clock.value } as unknown as WireEvent);
    await feedLongRun(clock, 'team-1', 'claude', 'r2');
    expect(fake.FakeNotification.instances[1].body).toBe('回复了 · 改名后的团队');
    expect(requests.calls).toBeGreaterThan(callsBefore);
  });

  it('unknown channels, offline service or partner names missing skip the toast', async () => {
    const { clock } = await makeEnv();
    await feedLongRun(clock, 'ghost-channel', 'claude', 'r1');
    expect(fake.FakeNotification.instances).toHaveLength(0);

    const offline = await makeEnv({ offline: true });
    await feedLongRun(offline.clock, 'team-1', 'claude', 'r2');
    expect(fake.FakeNotification.instances).toHaveLength(0);
  });

  it('destroy cancels pending timers, closes toasts and removes IPC handlers', async () => {
    const { fw, clock } = await makeEnv();
    runNotifyOnEvent(ev(1, act('team-1', 'claude', 'running', { runId: 'r1', busySince: clock.value }), clock.value));
    clock.value += 40_000;
    runNotifyOnEvent(ev(2, act('team-1', 'claude', 'completed', { runId: 'r1' }), clock.value));
    destroyRunNotify();
    await vi.advanceTimersByTimeAsync(20_000);
    expect(fake.FakeNotification.instances).toHaveLength(0);
    expect(fake.handlers.has('notify:get')).toBe(false);
    expect(fake.handlers.has('notify:patch')).toBe(false);
    expect(fake.listeners.has('notify:setLocale')).toBe(false);
    expect(() => runNotifyOnEvent(ev(3, act('team-1', 'claude', 'running', { runId: 'r2' }), clock.value))).not.toThrow();
    void fw;
  });
});

describe('S468 local-only partner reports', () => {
  // Work has to run for 30 seconds before its end is worth a report. The half step keeps it ahead of its own ending.
  const began = (seq: number) => ({ seq: seq - 0.5, at: T0 - 30_000, partnerId: 'claude', runId: String(seq),
    phase: 'running', evidence: 'none', channelId: 'team-1' });
  it('silences the open channel only while focused and still reports deterioration and recovery', async () => {
    vi.useFakeTimers({shouldAdvanceTime:true});
    let seq = 0;
    const client = { async request(path: string) {
      if (path === '/v1/partners') return { items: partners, seq };
      if (path === '/v1/quota') return { items: [] };
      if (path === '/v1/internal/partner-limits') return [];
      return { running: [], events: !seq ? [] : [began(seq), { seq, at: T0, partnerId: 'claude', runId: String(seq),
        phase: seq === 2 ? 'interrupted' : seq === 3 ? 'failed' : 'completed',
        evidence: seq === 2 ? 'disconnected' : seq === 3 ? 'login' : 'reply', channelId: 'team-1' }] };
    }};
    const { fw } = await makeEnv({ focused: true, health: {
      client: () => client as unknown as import('../../protocol/local.mjs').LocalClient,
      missing: () => false, polish: async () => '',
    }});
    await call('notify:patch', fw.win, { enabled: true });
    fake.listeners.get('partnerHealth:viewing')!(fw.win, 'team-1');
    for (; seq < 5; seq++) await call('partnerHealth:check', fw.win);
    await vi.advanceTimersByTimeAsync(10000);
    expect(fw.sent.filter(e => e.channel === 'partnerHealth:report')).toMatchObject([
      { payload: { items: [{kind:'worse'}, {kind:'recovered'}] } },
    ]);
    fw.state.focused = false;
    await call('partnerHealth:check', fw.win);
    await vi.advanceTimersByTimeAsync(10000);
    expect(fake.FakeNotification.instances[0].body).toBe('小克在「开发团队」做完了。');
  });

  it.each([true, false])('batches, checks sender, survives restart, respects opt-out (focused %s)', async focused => {
    // Windows file replacement can need a timed retry while the startup read closes.
    vi.useFakeTimers({shouldAdvanceTime:true});
    const patch = async (win: unknown, enabled: boolean) => {
      expect(await call('notify:patch', win, { enabled })).toMatchObject({ok:true});
    };
    const send = vi.fn();
    let seq = 0;
    const client = {
      async request(path: string) {
        if (path === '/v1/partners') return { items: partners, seq };
        if (path === '/v1/quota') return { items: [] };
        if (path === '/v1/internal/partner-limits') return [];
        if (path !== '/v1/internal/partner-health?after=' + (seq ? seq - 1 : 0) &&
            path !== '/v1/internal/partner-health?after=' + seq) throw Error('unexpected ' + path);
        return { running: [], events: !seq ? [] : [began(seq), { seq, at: T0, partnerId: partners[(seq - 1) % 2].id, runId: String(seq),
          phase: 'completed', evidence: 'reply', channelId: 'team-1' }] };
      },
    };
    const health: NonNullable<RunNotifyOptions['health']> = {
      client: () => client as unknown as NonNullable<ReturnType<NonNullable<RunNotifyOptions['health']>['client']>>,
      missing: () => false, polish: async () => '',
    };
    const options = { focused, relay: { active: () => true, send }, health };
    const { dir, fw } = await makeEnv(options);
    await patch(fw.win, true);
    expect(call('partnerHealth:check', makeWin(true).win)).toBeNull();
    expect(call('partnerHealth:check', fw.win, 123)).toBeNull();
    const check = async (win: unknown) => expect(await call('partnerHealth:check', win)).not.toBeNull();
    await check(fw.win);
    seq++;
    await check(fw.win);
    seq++;
    await check(fw.win);
    await vi.advanceTimersByTimeAsync(10_000);
    const reports = fw.sent.filter(e => e.channel === 'partnerHealth:report');
    expect(reports).toHaveLength(focused ? 1 : 0);
    if (focused) expect(reports[0].payload).toMatchObject({ text: '小克在「开发团队」做完了。\n龙娘在「开发团队」做完了。', items: [{kind:'finished',name:'小克'}, {kind:'finished',name:'龙娘'}] });
    expect(fake.FakeNotification.instances).toHaveLength(focused ? 0 : 1);
    expect(send).not.toHaveBeenCalled();
    destroyRunNotify();
    const next = await makeEnv({ ...options, dir });
    await patch(next.fw.win, true);
    await check(next.fw.win);
    await vi.advanceTimersByTimeAsync(10_000);
    seq++;
    await check(next.fw.win);
    await patch(next.fw.win, false);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(next.fw.sent.filter(e => e.channel === 'partnerHealth:report')).toEqual([]);
    expect(fake.FakeNotification.instances).toHaveLength(focused ? 0 : 1);
    expect(send).not.toHaveBeenCalled();
  });
});
