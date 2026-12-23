// @vitest-environment node
// S156 (#100): preload bridge for the floating command bar window and the shortcut state on desktopControl.
import { beforeEach, describe, expect, it, vi } from 'vitest';

const fake = vi.hoisted(() => ({
  exposed: null as unknown,
  invoke: vi.fn(),
  on: vi.fn(),
  removeListener: vi.fn(),
  getPathForFile: vi.fn(),
}));

vi.mock('electron', () => ({
  contextBridge: {
    exposeInMainWorld: (_name: string, api: unknown): void => {
      fake.exposed = api;
    },
  },
  ipcRenderer: { invoke: fake.invoke, on: fake.on, removeListener: fake.removeListener },
  webUtils: { getPathForFile: fake.getPathForFile },
}));

import '../src/preload/index';

interface CommandBarBridge {
  submit: (...args: unknown[]) => Promise<unknown>;
  hide: (...args: unknown[]) => Promise<unknown>;
  onOpened: (cb: () => void) => () => void;
}

interface Exposed {
  desktopControl: { commandBarState: (...args: unknown[]) => Promise<unknown> };
  commandBar?: CommandBarBridge;
}

const exposed = (): Exposed => {
  expect(fake.exposed, 'window.tellurion').toBeTruthy();
  return fake.exposed as Exposed;
};

const bar = (): CommandBarBridge => {
  const bridge = exposed().commandBar;
  expect(bridge, 'commandBar bridge').toBeDefined();
  return bridge!;
};

beforeEach(() => {
  fake.invoke.mockReset();
  fake.invoke.mockResolvedValue({ ok: true, data: null });
  fake.on.mockReset();
  fake.removeListener.mockReset();
});

describe('preload commandBar bridge', () => {
  it('forwards submit(raw, channelId) to commandBar:submit', async () => {
    await bar().submit('hello', 'team-a');
    expect(fake.invoke).toHaveBeenCalledWith('commandBar:submit', 'hello', 'team-a');
    await bar().submit('hello', null);
    expect(fake.invoke).toHaveBeenLastCalledWith('commandBar:submit', 'hello', null);
  });

  it('submit with a missing or extra argument answers INVALID without IPC', async () => {
    await expect(bar().submit('hello')).resolves.toEqual({ ok: false, code: 'INVALID' });
    await expect(bar().submit('hello', null, 'extra')).resolves.toEqual({ ok: false, code: 'INVALID' });
    expect(fake.invoke).not.toHaveBeenCalled();
  });

  it('forwards hide() to commandBar:hide and rejects extra arguments locally', async () => {
    await bar().hide();
    expect(fake.invoke).toHaveBeenCalledWith('commandBar:hide');
    await expect(bar().hide('extra')).resolves.toEqual({ ok: false, code: 'INVALID' });
    expect(fake.invoke).toHaveBeenCalledTimes(1);
  });

  it('onOpened registers on commandBar:opened, calls back without a payload, and unsubscribes', () => {
    const cb = vi.fn();
    const off = bar().onOpened(cb);
    expect(fake.on).toHaveBeenCalledWith('commandBar:opened', expect.any(Function));
    const handler = fake.on.mock.calls[0][1] as (event: unknown, value: unknown) => void;
    handler({}, undefined);
    expect(cb).toHaveBeenCalledTimes(1);
    expect(cb).toHaveBeenCalledWith();

    off();
    expect(fake.removeListener).toHaveBeenCalledWith('commandBar:opened', handler);
  });

  it('exposes desktopControl.commandBarState on control:commandBarState', async () => {
    await exposed().desktopControl.commandBarState();
    expect(fake.invoke).toHaveBeenCalledWith('control:commandBarState');
    expect(Object.keys(exposed().commandBar ?? {}).sort()).toEqual(['hide', 'onOpened', 'submit']);
  });

  it('keeps the existing service send and control stop bridges intact', () => {
    const host = exposed() as unknown as {
      service?: { send?: unknown };
      remoteStrip?: unknown;
      desktopControl?: { get?: unknown; patch?: unknown };
    };
    expect(typeof host.service?.send).toBe('function');
    expect(host.remoteStrip).toBeDefined();
    expect(typeof host.desktopControl?.get).toBe('function');
    expect(typeof host.desktopControl?.patch).toBe('function');
  });
});
