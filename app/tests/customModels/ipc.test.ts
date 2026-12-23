// @vitest-environment node
// S198 (#135): customModels IPC — sender check, argument count/shape, persistence, dispose.
import * as fsp from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { BrowserWindow } from 'electron';

const fake = vi.hoisted(() => ({
  handlers: new Map<string, (event: unknown, ...args: unknown[]) => unknown>(),
  userData: 'C:\\unused-user-data',
}));

vi.mock('electron', () => ({
  ipcMain: {
    handle: (channel: string, handler: (event: unknown, ...args: unknown[]) => unknown): void => {
      fake.handlers.set(channel, handler);
    },
    removeHandler: (channel: string): void => {
      fake.handlers.delete(channel);
    },
  },
  app: { getPath: () => fake.userData },
}));

vi.mock('../../src/main/ipcGuard', () => ({
  senderIs: (event: unknown, win: unknown): boolean => win !== null && win !== undefined && event === win,
}));

import { CUSTOM_MODELS_CHANNELS, registerCustomModelsIpc } from '../../src/main/customModelsIpc';
import type { CustomModelsStore } from '../../src/main/customModelsStore';
import { emptyCustomModels, type CustomModelsResult } from '../../src/shared/customModels/types';

const tempDirs: string[] = [];

async function makeTemp(prefix: string): Promise<string> {
  const dir = await fsp.mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  fake.handlers.clear();
  fake.userData = 'C:\\unused-user-data';
  for (const dir of tempDirs.splice(0)) {
    await fsp.rm(dir, { recursive: true, force: true });
  }
});

interface Controller {
  dispose(): void;
}

describe('registerCustomModelsIpc (S198 #135)', () => {
  const win = { id: 1 } as unknown as BrowserWindow;

  function handler(channel: string): (event: unknown, ...args: unknown[]) => unknown {
    const h = fake.handlers.get(channel);
    if (!h) throw new Error(`no handler for ${channel}`);
    return h;
  }

  it('registers exactly the two customModels channels and serves get / setPartner', async () => {
    const userData = await makeTemp('tellurion-cm-ipc-');
    const controller = registerCustomModelsIpc(() => win, { userDataPath: userData });
    expect([...fake.handlers.keys()].sort()).toEqual([CUSTOM_MODELS_CHANNELS.get, CUSTOM_MODELS_CHANNELS.setPartner].sort());
    expect(CUSTOM_MODELS_CHANNELS.get).toBe('customModels:get');
    expect(CUSTOM_MODELS_CHANNELS.setPartner).toBe('customModels:setPartner');

    expect(await handler(CUSTOM_MODELS_CHANNELS.get)(win)).toEqual({ ok: true, data: emptyCustomModels() });
    expect(await handler(CUSTOM_MODELS_CHANNELS.setPartner)(win, 'claude', ['claude-next', 'claude-v5'])).toEqual({
      ok: true,
      data: { ...emptyCustomModels(), claude: ['claude-next', 'claude-v5'] },
    });
    expect(await handler(CUSTOM_MODELS_CHANNELS.setPartner)(win, 'deepseek', ['deepseek-v5'])).toEqual({
      ok: true,
      data: { ...emptyCustomModels(), claude: ['claude-next', 'claude-v5'], deepseek: ['deepseek-v5'] },
    });
    expect(await handler(CUSTOM_MODELS_CHANNELS.get)(win)).toEqual({
      ok: true,
      data: { ...emptyCustomModels(), claude: ['claude-next', 'claude-v5'], deepseek: ['deepseek-v5'] },
    });
    const raw = JSON.parse(await fsp.readFile(join(userData, 'custom-models', 'models.json'), 'utf8')) as unknown;
    expect(raw).toEqual({
      version: 1,
      partners: { ...emptyCustomModels(), claude: ['claude-next', 'claude-v5'], deepseek: ['deepseek-v5'] },
    });
    controller.dispose();
  });

  it('defaults to app.getPath("userData") when no userDataPath is passed', async () => {
    const userData = await makeTemp('tellurion-cm-ipc-path-');
    fake.userData = userData;
    const controller = registerCustomModelsIpc(() => win);
    expect(await handler(CUSTOM_MODELS_CHANNELS.setPartner)(win, 'codex', ['gpt-next'])).toEqual({
      ok: true,
      data: { ...emptyCustomModels(), codex: ['gpt-next'] },
    });
    await expect(fsp.readFile(join(userData, 'custom-models', 'models.json'), 'utf8')).resolves.toContain('gpt-next');
    controller.dispose();
  });

  it('rejects every call from another sender / when there is no window', async () => {
    const userData = await makeTemp('tellurion-cm-ipc-guard-');
    const sentinel = { ok: true } as unknown as BrowserWindow;
    const controller = registerCustomModelsIpc(() => win, { userDataPath: userData });
    expect(await handler(CUSTOM_MODELS_CHANNELS.get)(sentinel)).toEqual({ ok: false, code: 'FORBIDDEN' });
    expect(await handler(CUSTOM_MODELS_CHANNELS.setPartner)(sentinel, 'claude', ['claude-next'])).toEqual({
      ok: false,
      code: 'FORBIDDEN',
    });
    controller.dispose();

    const noWindow = registerCustomModelsIpc(() => null, { userDataPath: userData });
    expect(await handler(CUSTOM_MODELS_CHANNELS.get)(win)).toEqual({ ok: false, code: 'FORBIDDEN' });
    expect(await handler(CUSTOM_MODELS_CHANNELS.setPartner)(win, 'claude', ['claude-next'])).toEqual({
      ok: false,
      code: 'FORBIDDEN',
    });
    noWindow.dispose();
    expect(fake.handlers.size).toBe(0);
  });

  it('enforces the exact argument count and the list shape', async () => {
    const userData = await makeTemp('tellurion-cm-ipc-args-');
    const controller = registerCustomModelsIpc(() => win, { userDataPath: userData });
    expect(await handler(CUSTOM_MODELS_CHANNELS.get)(win, 'extra')).toEqual({ ok: false, code: 'INVALID' });
    expect(await handler(CUSTOM_MODELS_CHANNELS.setPartner)(win)).toEqual({ ok: false, code: 'INVALID' });
    expect(await handler(CUSTOM_MODELS_CHANNELS.setPartner)(win, 'claude')).toEqual({ ok: false, code: 'INVALID' });
    expect(await handler(CUSTOM_MODELS_CHANNELS.setPartner)(win, 'claude', ['ok'], 'extra')).toEqual({
      ok: false,
      code: 'INVALID',
    });
    // Unknown partner / custom API partner ids are rejected.
    expect(await handler(CUSTOM_MODELS_CHANNELS.setPartner)(win, 'gemini-cli', ['x'])).toEqual({
      ok: false,
      code: 'INVALID',
    });
    expect(await handler(CUSTOM_MODELS_CHANNELS.setPartner)(win, 'custom-123', ['x'])).toEqual({
      ok: false,
      code: 'INVALID',
    });
    expect(await handler(CUSTOM_MODELS_CHANNELS.setPartner)(win, 'claude', 'claude-next')).toEqual({
      ok: false,
      code: 'INVALID',
    });
    expect(await handler(CUSTOM_MODELS_CHANNELS.setPartner)(win, 'claude', ['bad id'])).toEqual({
      ok: false,
      code: 'INVALID',
    });
    const over = Array.from({ length: 21 }, (_, i) => `m-${i}`);
    expect(await handler(CUSTOM_MODELS_CHANNELS.setPartner)(win, 'claude', over)).toEqual({
      ok: false,
      code: 'LIMIT',
    });
    controller.dispose();
  });

  it('uses an injected store and removes both handlers on dispose (idempotent)', async () => {
    const calls: string[] = [];
    const result: CustomModelsResult<ReturnType<typeof emptyCustomModels>> = {
      ok: true,
      data: { ...emptyCustomModels(), gemini: ['gemini-next'] },
    };
    const stub: CustomModelsStore = {
      file: 'X:/stub/models.json',
      get: async () => {
        calls.push('get');
        return result;
      },
      setPartner: async (partner, models) => {
        calls.push(`set:${String(partner)}:${JSON.stringify(models)}`);
        return result;
      },
    };
    const controller: Controller = registerCustomModelsIpc(() => win, { store: stub });
    expect(await handler(CUSTOM_MODELS_CHANNELS.get)(win)).toEqual(result);
    expect(await handler(CUSTOM_MODELS_CHANNELS.setPartner)(win, 'gemini', ['gemini-next'])).toEqual(result);
    expect(calls).toEqual(['get', 'set:gemini:["gemini-next"]']);

    controller.dispose();
    controller.dispose();
    expect(fake.handlers.size).toBe(0);
  });
});
