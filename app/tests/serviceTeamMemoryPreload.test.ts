// @vitest-environment node
// S112: preload team memory bridge methods use exactly(1/2/3/4) so missing or extra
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
  teamMemories: (...args: unknown[]) => Promise<unknown>;
  addTeamMemory: (...args: unknown[]) => Promise<unknown>;
  patchTeamMemory: (...args: unknown[]) => Promise<unknown>;
  deleteTeamMemory: (...args: unknown[]) => Promise<unknown>;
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

describe('preload team memory bridge', () => {
  it('forwards exactly 1/2/3/4 arguments to the svc: memory channels', async () => {
    await service().teamMemories('lab');
    expect(fake.invoke).toHaveBeenLastCalledWith('svc:teamMemories', 'lab');

    await service().addTeamMemory('lab', { requestId: 'r1', text: '记一下' });
    expect(fake.invoke).toHaveBeenLastCalledWith('svc:addTeamMemory', 'lab', { requestId: 'r1', text: '记一下' });

    await service().patchTeamMemory('lab', 'mem-1', { requestId: 'r2', text: '改', expectedRevision: 1 });
    expect(fake.invoke).toHaveBeenLastCalledWith('svc:patchTeamMemory', 'lab', 'mem-1', {
      requestId: 'r2',
      text: '改',
      expectedRevision: 1,
    });

    await service().deleteTeamMemory('lab', 'mem-1', 'r3', 2);
    expect(fake.invoke).toHaveBeenLastCalledWith('svc:deleteTeamMemory', 'lab', 'mem-1', 'r3', 2);
  });

  it('missing or extra arguments answer INVALID and never reach main', async () => {
    await expect(service().teamMemories()).resolves.toEqual({ ok: false, code: 'INVALID' });
    await expect(service().teamMemories('lab', 'extra')).resolves.toEqual({ ok: false, code: 'INVALID' });
    await expect(service().addTeamMemory('lab')).resolves.toEqual({ ok: false, code: 'INVALID' });
    await expect(service().addTeamMemory('lab', { requestId: 'r', text: 'x' }, 'extra')).resolves.toEqual({
      ok: false,
      code: 'INVALID',
    });
    await expect(service().patchTeamMemory('lab', 'mem-1')).resolves.toEqual({ ok: false, code: 'INVALID' });
    await expect(
      service().patchTeamMemory('lab', 'mem-1', { requestId: 'r', text: 'x', expectedRevision: 1 }, 'extra'),
    ).resolves.toEqual({ ok: false, code: 'INVALID' });
    await expect(service().deleteTeamMemory('lab', 'mem-1', 'r3')).resolves.toEqual({ ok: false, code: 'INVALID' });
    await expect(service().deleteTeamMemory('lab', 'mem-1', 'r3', 2, 'extra')).resolves.toEqual({
      ok: false,
      code: 'INVALID',
    });
    expect(fake.invoke).not.toHaveBeenCalled();
  });
});
