// @vitest-environment node
// S79: preload board-action methods use exactly(...) so missing or extra arguments never reach main.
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
  createTask: (...args: unknown[]) => Promise<unknown>;
  setTaskStatus: (...args: unknown[]) => Promise<unknown>;
  setTaskBlockedBy: (...args: unknown[]) => Promise<unknown>;
  assignTask: (...args: unknown[]) => Promise<unknown>;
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

describe('preload board action methods', () => {
  it('forwards the exact argument lists to their svc channels', async () => {
    await service().createTask('lab', 'req-1', '标题', '说明', ['t1'], 'codex');
    expect(fake.invoke).toHaveBeenLastCalledWith('svc:createTask', 'lab', 'req-1', '标题', '说明', ['t1'], 'codex');
    await service().setTaskStatus('t1', 'req-2', 'completed', 5);
    expect(fake.invoke).toHaveBeenLastCalledWith('svc:setTaskStatus', 't1', 'req-2', 'completed', 5);
    await service().setTaskBlockedBy('t1', 'req-3', [], 6);
    expect(fake.invoke).toHaveBeenLastCalledWith('svc:setTaskBlockedBy', 't1', 'req-3', [], 6);
    await service().assignTask('t1', 'req-4', null, 7);
    expect(fake.invoke).toHaveBeenLastCalledWith('svc:assignTask', 't1', 'req-4', null, 7);
  });

  it('missing or extra arguments answer INVALID and never reach main', async () => {
    await expect(service().createTask('lab', 'req-1', '标题', '说明', [])).resolves.toEqual({ ok: false, code: 'INVALID' });
    await expect(service().createTask('lab', 'req-1', '标题', '说明', [], null, 'extra')).resolves.toEqual({ ok: false, code: 'INVALID' });
    await expect(service().setTaskStatus('t1', 'req-2', 'completed')).resolves.toEqual({ ok: false, code: 'INVALID' });
    await expect(service().setTaskStatus('t1', 'req-2', 'completed', 5, 'extra')).resolves.toEqual({ ok: false, code: 'INVALID' });
    await expect(service().setTaskBlockedBy('t1', 'req-3', [])).resolves.toEqual({ ok: false, code: 'INVALID' });
    await expect(service().setTaskBlockedBy('t1', 'req-3', [], 6, 'extra')).resolves.toEqual({ ok: false, code: 'INVALID' });
    await expect(service().assignTask('t1', 'req-4', null)).resolves.toEqual({ ok: false, code: 'INVALID' });
    await expect(service().assignTask('t1', 'req-4', null, 7, 'extra')).resolves.toEqual({ ok: false, code: 'INVALID' });
    expect(fake.invoke).not.toHaveBeenCalled();
  });
});
