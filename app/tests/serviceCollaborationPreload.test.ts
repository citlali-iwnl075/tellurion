// @vitest-environment node
// S121: preload collaboration bridge. The renderer may call it with 2 arguments
// (channelId, afterTask); beforeSummary defaults to null so main always receives 3.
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
  collaboration: (...args: unknown[]) => Promise<unknown>;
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

describe('preload collaboration bridge', () => {
  it('keeps 2-argument calls working by defaulting beforeSummary to null', async () => {
    await service().collaboration('lab', null);
    expect(fake.invoke).toHaveBeenLastCalledWith('svc:collaboration', 'lab', null, null);
    await service().collaboration('lab', 'task-7');
    expect(fake.invoke).toHaveBeenLastCalledWith('svc:collaboration', 'lab', 'task-7', null);
  });

  it('forwards an explicit beforeSummary cursor', async () => {
    await service().collaboration('lab', null, '42');
    expect(fake.invoke).toHaveBeenLastCalledWith('svc:collaboration', 'lab', null, '42');
    await service().collaboration('lab', 'task-7', null);
    expect(fake.invoke).toHaveBeenLastCalledWith('svc:collaboration', 'lab', 'task-7', null);
  });
});
