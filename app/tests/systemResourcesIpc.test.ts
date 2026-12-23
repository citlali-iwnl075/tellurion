// @vitest-environment node
/**
 * S348: systemResources:read IPC (main/systemResourcesIpc.ts).
 * Covers sender guard, strict zero-argument check, snapshot pass-through,
 * sampler failure → UNAVAILABLE, and idempotent dispose.
 */
import { describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({
  ipcMain: { handle: () => undefined, removeHandler: () => undefined },
}));

vi.mock('../src/main/ipcGuard', () => ({
  senderIs: (event: { sender?: unknown } | null | undefined, win: { webContents?: unknown } | null | undefined) =>
    !!win && !!event && event.sender === win.webContents,
}));

import { SYSTEM_RESOURCES_CHANNELS, registerSystemResourcesIpc } from '../src/main/systemResourcesIpc';
import type { SystemResourcesSnapshot } from '../src/shared/systemResources/types';

type Handler = (event: unknown, ...args: unknown[]) => Promise<unknown>;

function makeFakeIpc() {
  const handlers = new Map<string, Handler>();
  return {
    handlers,
    ipc: {
      handle: (channel: string, fn: Handler) => {
        handlers.set(channel, fn);
      },
      removeHandler: (channel: string) => {
        handlers.delete(channel);
      },
    },
  };
}

const SNAP: SystemResourcesSnapshot = {
  memoryFreeGb: 8, memoryPercent: 62.5,
  cpuPercent: 12,
  gpuPercent: null,
  vramPercent: null,
  diskFreeGb: 123.4,
};

describe('systemResources IPC (S348)', () => {
  it('registers its two channels, each taking zero arguments', () => {
    const { ipc, handlers } = makeFakeIpc();
    const controller = registerSystemResourcesIpc(() => null, { ipcMain: ipc as never, sampler: { read: async () => SNAP } });
    expect([...handlers.keys()]).toEqual(['systemResources:read', 'systemResources:details']);
    expect(SYSTEM_RESOURCES_CHANNELS.read).toBe('systemResources:read');
    controller.dispose();
    expect([...handlers.keys()]).toEqual([]);
  });

  it('answers FORBIDDEN for any other sender or when the main window is gone', async () => {
    const { ipc, handlers } = makeFakeIpc();
    const win = { webContents: { id: 1 } };
    const read = vi.fn(async () => SNAP);
    const controller = registerSystemResourcesIpc(() => win as never, {
      ipcMain: ipc as never,
      senderIs: (event: { sender?: unknown }) => event?.sender === win.webContents,
      sampler: { read },
    });
    const handler = handlers.get('systemResources:read')!;
    expect(await handler({ sender: { id: 2 } })).toEqual({ ok: false, code: 'FORBIDDEN' });
    const controllerNoWindow = registerSystemResourcesIpc(() => null, {
      ipcMain: ipc as never,
      senderIs: (event: { sender?: unknown }, main: unknown) => !!main && event?.sender === (main as typeof win).webContents,
      sampler: { read },
    });
    expect(await handler({ sender: win.webContents })).toEqual({ ok: true, data: SNAP });
    expect(await handler({ sender: win.webContents }, 'extra')).toEqual({ ok: false, code: 'INVALID' });
    expect(read).toHaveBeenCalledTimes(1);
    controllerNoWindow.dispose();
    controller.dispose();
  });

  it('passes the sampler snapshot through and maps a throwing sampler to UNAVAILABLE', async () => {
    const { ipc, handlers } = makeFakeIpc();
    const win = { webContents: { id: 1 } };
    const seen: unknown[] = [];
    const good = registerSystemResourcesIpc(() => win as never, {
      ipcMain: ipc as never,
      senderIs: (event: unknown, main: unknown) => {
        seen.push([event, main]);
        return event === win.webContents && main === win;
      },
      sampler: { read: async () => SNAP },
    });
    const handler = handlers.get('systemResources:read')!;
    expect(await handler(win.webContents)).toEqual({ ok: true, data: SNAP });
    expect(seen[0]).toEqual([win.webContents, win]);
    good.dispose();

    registerSystemResourcesIpc(() => win as never, {
      ipcMain: ipc as never,
      senderIs: () => true,
      sampler: {
        read: async () => {
          throw new Error('sampler exploded');
        },
      },
    });
    expect(await handlers.get('systemResources:read')!(win.webContents)).toEqual({ ok: false, code: 'UNAVAILABLE' });
  });

  it('uses the real sampler by default and dispose is idempotent', async () => {
    const { ipc, handlers } = makeFakeIpc();
    const win = { webContents: { id: 1 } };
    const controller = registerSystemResourcesIpc(() => win as never, { ipcMain: ipc as never, senderIs: () => true });
    const result = (await handlers.get('systemResources:read')!(win.webContents)) as {
      ok: boolean;
      data?: SystemResourcesSnapshot;
    };
    expect(result.ok).toBe(true);
    expect(Object.keys(result.data ?? {}).sort()).toEqual(
      ['cpuPercent', 'diskFreeGb', 'gpuPercent', 'memoryFreeGb', 'memoryPercent', 'vramPercent'].sort()
    );
    controller.dispose();
    controller.dispose();
    expect(handlers.size).toBe(0);
  });
});
