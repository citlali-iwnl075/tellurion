// @vitest-environment node
// S83: preload setTeamNickname uses exactly(4) so missing or extra arguments never reach main.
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
  setTeamNickname: (...args: unknown[]) => Promise<unknown>;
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

describe('preload setTeamNickname', () => {
  it('forwards exactly four arguments to svc:setTeamNickname', async () => {
    await service().setTeamNickname('home', 'codex', 'req-1', '小码');
    expect(fake.invoke).toHaveBeenLastCalledWith('svc:setTeamNickname', 'home', 'codex', 'req-1', '小码');
    await service().setTeamNickname('home', 'codex', 'req-2', null);
    expect(fake.invoke).toHaveBeenLastCalledWith('svc:setTeamNickname', 'home', 'codex', 'req-2', null);
  });

  it('missing or extra arguments answer INVALID and never reach main', async () => {
    await expect(service().setTeamNickname('home', 'codex', 'req-1')).resolves.toEqual({ ok: false, code: 'INVALID' });
    await expect(service().setTeamNickname('home', 'codex', 'req-1', '小码', 'extra')).resolves.toEqual({ ok: false, code: 'INVALID' });
    expect(fake.invoke).not.toHaveBeenCalled();
  });
});
