// @vitest-environment node
// S76: preload window.tellurion.service.prioritizeRun forwards exactly one run id.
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
  interrupt: (...args: unknown[]) => Promise<unknown>;
  prioritizeRun: (...args: unknown[]) => Promise<unknown>;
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

describe('preload window.tellurion.service.prioritizeRun', () => {
  it('forwards exactly one run id to svc:prioritizeRun', async () => {
    await service().prioritizeRun('run_1');
    expect(fake.invoke).toHaveBeenCalledWith('svc:prioritizeRun', 'run_1');
  });

  it('missing or extra arguments answer INVALID and never reach main', async () => {
    await expect(service().prioritizeRun()).resolves.toEqual({ ok: false, code: 'INVALID' });
    await expect(service().prioritizeRun('run_1', 'run_2')).resolves.toEqual({ ok: false, code: 'INVALID' });
    expect(fake.invoke).not.toHaveBeenCalled();
  });

  it('keeps interrupt available alongside prioritizeRun', () => {
    expect(typeof service().interrupt).toBe('function');
  });
});
