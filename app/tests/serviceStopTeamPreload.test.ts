// @vitest-environment node
// S118: preload stopTeam bridge uses exactly(1) so missing or extra arguments
// never reach main.
import { beforeEach, describe, expect, it, vi } from 'vitest';

const fake = vi.hoisted(() => ({
  exposed: null as unknown,
  invoke: vi.fn(),
  getPathForFile: vi.fn(),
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

interface ServiceBridge {
  stopTeam: (...args: unknown[]) => Promise<unknown>;
}

const service = (): ServiceBridge => {
  const tellurion = fake.exposed as { service?: ServiceBridge } | null;
  expect(tellurion?.service, 'service bridge').toBeDefined();
  return tellurion!.service!;
};

beforeEach(() => {
  fake.invoke.mockReset();
  fake.invoke.mockResolvedValue({ ok: true, data: null });
});

describe('preload stopTeam bridge', () => {
  it('forwards exactly 1 argument to svc:stopTeam', async () => {
    await service().stopTeam('home');
    expect(fake.invoke).toHaveBeenLastCalledWith('svc:stopTeam', 'home');
  });

  it('missing or extra arguments answer INVALID and never reach main', async () => {
    await expect(service().stopTeam()).resolves.toEqual({ ok: false, code: 'INVALID' });
    await expect(service().stopTeam('home', 'extra')).resolves.toEqual({ ok: false, code: 'INVALID' });
    expect(fake.invoke).not.toHaveBeenCalled();
  });
});
