// @vitest-environment node
// S198 (#135): preload exposes `window.tellurion.customModels` with exact argument counts.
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

interface CustomModelsBridge {
  get: (...args: unknown[]) => Promise<unknown>;
  setPartner: (...args: unknown[]) => Promise<unknown>;
}

const bridge = (): CustomModelsBridge => {
  const tellurion = fake.exposed as { customModels?: CustomModelsBridge } | null;
  expect(tellurion, 'contextBridge payload').not.toBeNull();
  expect(tellurion!.customModels, 'customModels bridge').toBeDefined();
  return tellurion!.customModels!;
};

beforeEach(() => {
  fake.invoke.mockReset();
  fake.invoke.mockResolvedValue({ ok: true, data: { claude: [], codex: [], gemini: [], deepseek: [] } });
  fake.on.mockReset();
  fake.removeListener.mockReset();
});

describe('preload window.tellurion.customModels (S198 #135)', () => {
  it('exposes get and setPartner and keeps the toolDelivery bridge', () => {
    expect(typeof bridge().get).toBe('function');
    expect(typeof bridge().setPartner).toBe('function');
    const tellurion = fake.exposed as { toolDelivery?: unknown; customModels?: unknown };
    expect(tellurion.toolDelivery).toBeDefined();
    expect(tellurion.customModels).toBeDefined();
  });

  it('forwards get with zero arguments and setPartner with exactly two', async () => {
    await bridge().get();
    expect(fake.invoke).toHaveBeenCalledWith('customModels:get');
    fake.invoke.mockClear();
    await bridge().setPartner('claude', ['claude-next']);
    expect(fake.invoke).toHaveBeenCalledWith('customModels:setPartner', 'claude', ['claude-next']);
  });

  it('answers INVALID without IPC when the argument count is wrong', async () => {
    await expect(bridge().get('extra')).resolves.toEqual({ ok: false, code: 'INVALID' });
    await expect(bridge().setPartner()).resolves.toEqual({ ok: false, code: 'INVALID' });
    await expect(bridge().setPartner('claude')).resolves.toEqual({ ok: false, code: 'INVALID' });
    await expect(bridge().setPartner('claude', ['x'], 'extra')).resolves.toEqual({ ok: false, code: 'INVALID' });
    expect(fake.invoke).not.toHaveBeenCalled();
  });
});
