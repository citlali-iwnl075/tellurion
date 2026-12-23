// @vitest-environment node
// S154 (#113): preload window.tellurion.notify bridge (get / patch / setLocale / onOpen).
import { beforeEach, describe, expect, it, vi } from 'vitest';

const fake = vi.hoisted(() => ({
  exposed: null as unknown,
  invoke: vi.fn(),
  on: vi.fn(),
  removeListener: vi.fn(),
  send: vi.fn(),
}));

vi.mock('electron', () => ({
  contextBridge: {
    exposeInMainWorld: (_name: string, api: unknown): void => {
      fake.exposed = api;
    },
  },
  ipcRenderer: {
    invoke: fake.invoke,
    on: fake.on,
    removeListener: fake.removeListener,
    send: fake.send,
  },
}));

import '../../src/preload/index';

interface NotifyOpenTarget {
  channelId: string;
  teamId: string;
  direct: boolean;
}

interface NotifyBridgeLike {
  get: (...args: unknown[]) => Promise<unknown>;
  patch: (...args: unknown[]) => Promise<unknown>;
  setLocale: (locale: string) => void;
  onOpen: (cb: (target: NotifyOpenTarget) => void) => () => void;
}

function notify(): NotifyBridgeLike {
  const tellurion = fake.exposed as { notify?: NotifyBridgeLike } | null;
  expect(tellurion, 'contextBridge payload').not.toBeNull();
  expect(tellurion!.notify, 'notify bridge').toBeDefined();
  return tellurion!.notify!;
}

beforeEach(() => {
  fake.invoke.mockReset();
  fake.invoke.mockResolvedValue({ ok: true, data: { enabled: true } });
  fake.on.mockReset();
  fake.removeListener.mockReset();
  fake.send.mockReset();
});

describe('S154 preload window.tellurion.notify', () => {
  it('exposes exactly get/patch/setLocale/onOpen', () => {
    expect(Object.keys(notify()).sort()).toEqual(['get', 'onOpen', 'patch', 'setLocale']);
  });

  it('forwards get() and patch(enabled) on the notify channels with strict argument counts', async () => {
    await notify().get();
    expect(fake.invoke).toHaveBeenCalledWith('notify:get');
    await notify().patch({ enabled: false });
    expect(fake.invoke).toHaveBeenLastCalledWith('notify:patch', { enabled: false });

    fake.invoke.mockClear();
    await expect(notify().get('x')).resolves.toEqual({ ok: false, code: 'INVALID' });
    await expect(notify().patch()).resolves.toEqual({ ok: false, code: 'INVALID' });
    await expect(notify().patch({ enabled: true }, 'extra')).resolves.toEqual({ ok: false, code: 'INVALID' });
    expect(fake.invoke).not.toHaveBeenCalled();
  });

  it('sends the app locale without waiting for a reply', () => {
    notify().setLocale('ja');
    expect(fake.send).toHaveBeenCalledWith('notify:setLocale', 'ja');
  });

  it('delivers notify:open targets with a valid shape only, and unsubscribes cleanly', () => {
    const seen: NotifyOpenTarget[] = [];
    const off = notify().onOpen((target) => seen.push(target));
    expect(fake.on).toHaveBeenCalledTimes(1);
    const [channel, handler] = fake.on.mock.calls[0] as [string, (event: unknown, payload: unknown) => void];
    expect(channel).toBe('notify:open');

    handler({}, { channelId: 'team-1', teamId: 'team-1', direct: false });
    handler({}, { channelId: 'direct-1', teamId: 'team-1', direct: true });
    handler({}, null);
    handler({}, 'nope');
    handler({}, { channelId: 'x', teamId: 'team-1' });
    handler({}, { channelId: 1, teamId: 'team-1', direct: false });
    expect(seen).toEqual([
      { channelId: 'team-1', teamId: 'team-1', direct: false },
      { channelId: 'direct-1', teamId: 'team-1', direct: true },
    ]);

    off();
    expect(fake.removeListener).toHaveBeenCalledWith('notify:open', handler);
  });
});
