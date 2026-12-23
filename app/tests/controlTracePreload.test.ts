// @vitest-environment node
// S214 B2/B3: preload desktopControl bridge carries lastTrace / discardTrace / draftSkill with exact arg counts.
import { beforeEach, describe, expect, it, vi } from 'vitest';

const fake = vi.hoisted(() => ({
  exposed: null as unknown,
  invoke: vi.fn(),
  on: vi.fn(),
  removeListener: vi.fn(),
}));

vi.mock('electron', () => ({
  contextBridge: {
    exposeInMainWorld: (_name: string, api: unknown): void => {
      fake.exposed = api;
    },
  },
  ipcRenderer: {
    invoke: fake.invoke,
    on: fake.on,
    removeListener: fake.removeListener,
  },
}));

import '../../src/preload/index';

interface ControlBridge {
  lastTrace: (...args: unknown[]) => Promise<unknown>;
  discardTrace: (...args: unknown[]) => Promise<unknown>;
  draftSkill: (...args: unknown[]) => Promise<unknown>;
}

function control(): ControlBridge {
  const tellurion = fake.exposed as { desktopControl?: ControlBridge } | null;
  expect(tellurion, 'contextBridge payload').not.toBeNull();
  expect(tellurion!.desktopControl, 'desktopControl bridge').toBeDefined();
  return tellurion!.desktopControl!;
}

beforeEach(() => {
  fake.invoke.mockReset();
  fake.invoke.mockResolvedValue({ ok: true, data: null });
});

describe('preload desktopControl trace methods (S214)', () => {
  it('exposes lastTrace, discardTrace and draftSkill alongside the existing methods', () => {
    const keys = Object.keys(control()).sort();
    expect(keys).toEqual(expect.arrayContaining(['lastTrace', 'discardTrace', 'draftSkill', 'send', 'stop']));
  });

  it('forwards lastTrace(channelId) and discardTrace(channelId) with exactly one argument', async () => {
    await control().lastTrace('d-1');
    expect(fake.invoke).toHaveBeenCalledWith('control:lastTrace', 'd-1');
    fake.invoke.mockClear();
    await control().discardTrace('d-1');
    expect(fake.invoke).toHaveBeenCalledWith('control:discardTrace', 'd-1');
  });

  it('forwards draftSkill(channelId, review) with exactly two arguments', async () => {
    const review = { steps: [{ tool: 'desktop_look', ok: true, summary: '查看窗口控件' }] };
    await control().draftSkill('d-1', review);
    expect(fake.invoke).toHaveBeenCalledWith('control:draftSkill', 'd-1', review);
  });

  it('answers INVALID without IPC when the argument count is wrong', async () => {
    await expect(control().lastTrace()).resolves.toEqual({ ok: false, code: 'INVALID' });
    await expect(control().lastTrace('d-1', 'extra')).resolves.toEqual({ ok: false, code: 'INVALID' });
    await expect(control().discardTrace()).resolves.toEqual({ ok: false, code: 'INVALID' });
    await expect(control().discardTrace('d-1', 'extra')).resolves.toEqual({ ok: false, code: 'INVALID' });
    await expect(control().draftSkill('d-1')).resolves.toEqual({ ok: false, code: 'INVALID' });
    await expect(control().draftSkill('d-1', { steps: [] }, 'extra')).resolves.toEqual({ ok: false, code: 'INVALID' });
    expect(fake.invoke).not.toHaveBeenCalled();
  });
});
