// @vitest-environment node
// S85b: preload activities uses exactly(1) and runSteps uses exactly(2) so missing or extra
// arguments never reach main.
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
  activities: (...args: unknown[]) => Promise<unknown>;
  runSteps: (...args: unknown[]) => Promise<unknown>;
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

describe('preload activities', () => {
  it('forwards exactly one argument to svc:activities', async () => {
    await service().activities('general');
    expect(fake.invoke).toHaveBeenLastCalledWith('svc:activities', 'general');
  });

  it('missing or extra arguments answer INVALID and never reach main', async () => {
    await expect(service().activities()).resolves.toEqual({ ok: false, code: 'INVALID' });
    await expect(service().activities('general', 'extra')).resolves.toEqual({ ok: false, code: 'INVALID' });
    expect(fake.invoke).not.toHaveBeenCalled();
  });
});

describe('preload runSteps', () => {
  it('forwards exactly two arguments to svc:runSteps', async () => {
    const ids = ['r1', 'r2'];
    await service().runSteps('general', ids);
    expect(fake.invoke).toHaveBeenLastCalledWith('svc:runSteps', 'general', ids);
  });

  it('missing or extra arguments answer INVALID and never reach main', async () => {
    await expect(service().runSteps()).resolves.toEqual({ ok: false, code: 'INVALID' });
    await expect(service().runSteps('general')).resolves.toEqual({ ok: false, code: 'INVALID' });
    await expect(service().runSteps('general', ['r1'], 'extra')).resolves.toEqual({ ok: false, code: 'INVALID' });
    expect(fake.invoke).not.toHaveBeenCalled();
  });
});
