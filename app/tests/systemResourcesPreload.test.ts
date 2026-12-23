// @vitest-environment node
// S348: preload bridge for systemResources:read (window.tellurion.systemResources).
import { describe, expect, it, vi } from 'vitest';

const fake = vi.hoisted(() => ({
  exposed: null as unknown,
  invoke: vi.fn(),
  getPathForFile: vi.fn(() => ''),
}));

vi.mock('electron', () => ({
  contextBridge: {
    exposeInMainWorld: (_name: string, api: unknown): void => {
      fake.exposed = api;
    },
  },
  ipcRenderer: { invoke: fake.invoke, on: vi.fn(), removeListener: vi.fn() },
  webUtils: { getPathForFile: fake.getPathForFile },
}));

import '../src/preload/index';

interface SystemResourcesBridge {
  read: (...args: unknown[]) => Promise<unknown>;
}

const bridge = (): SystemResourcesBridge =>
  (fake.exposed as { systemResources: SystemResourcesBridge }).systemResources;

describe('systemResources preload bridge (S348)', () => {
  it('exposes tellurion.systemResources.read and forwards it to systemResources:read with no args', async () => {
    fake.invoke.mockResolvedValueOnce({ ok: true, data: { memoryPercent: 1 } });
    expect(typeof bridge().read).toBe('function');
    await expect(bridge().read()).resolves.toEqual({ ok: true, data: { memoryPercent: 1 } });
    expect(fake.invoke).toHaveBeenLastCalledWith('systemResources:read');
  });

  it('forwards details the same way (S493)', async () => {
    fake.invoke.mockResolvedValueOnce({ ok: false, code: 'UNAVAILABLE' });
    await (bridge() as unknown as { details(): Promise<unknown> }).details();
    expect(fake.invoke).toHaveBeenLastCalledWith('systemResources:details');
  });

  it('rejects unexpected arguments locally (INVALID, no IPC)', async () => {
    const before = fake.invoke.mock.calls.length;
    await expect(bridge().read('extra')).resolves.toEqual({ ok: false, code: 'INVALID' });
    expect(fake.invoke.mock.calls.length).toBe(before);
  });
});
