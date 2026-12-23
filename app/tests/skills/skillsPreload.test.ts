// @vitest-environment node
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

interface SkillsBridge {
  pendingDraft: (...args: unknown[]) => Promise<unknown>;
  dismissDraft: (...args: unknown[]) => Promise<unknown>;
  onDraftChanged: (cb: () => void) => () => void;
  list: (...args: unknown[]) => Promise<unknown>;
  install: (...args: unknown[]) => Promise<unknown>;
  remove: (...args: unknown[]) => Promise<unknown>;
  createLocal: (...args: unknown[]) => Promise<unknown>;
}

function skills(): SkillsBridge {
  const tellurion = fake.exposed as { skills?: SkillsBridge } | null;
  expect(tellurion, 'contextBridge payload').not.toBeNull();
  expect(tellurion!.skills, 'skills bridge').toBeDefined();
  return tellurion!.skills!;
}

beforeEach(() => {
  fake.invoke.mockReset();
  fake.invoke.mockResolvedValue({ ok: true, data: null });
});

describe('preload window.tellurion.skills', () => {
  it('exposes list/install/remove/createLocal with exactly the skills IPC channels', () => {
    expect(Object.keys(skills()).sort()).toEqual(['createLocal', 'dismissDraft', 'install', 'list', 'onDraftChanged', 'pendingDraft', 'remove']);
  });

  it('keeps draft review in the app and removes the change listener', async () => {
    await expect(skills().pendingDraft(1)).resolves.toEqual({ ok: false, code: 'INVALID' });
    await expect(skills().dismissDraft()).resolves.toEqual({ ok: false, code: 'INVALID' });
    expect(fake.invoke).not.toHaveBeenCalled();
    await skills().pendingDraft();
    await skills().dismissDraft('id');
    expect(fake.invoke.mock.calls).toEqual([['skills:pendingDraft'], ['skills:dismissDraft', 'id']]);
    const off = skills().onDraftChanged(() => {});
    off();
    expect(fake.removeListener).toHaveBeenCalledWith('skills:draftChanged', fake.on.mock.calls.at(-1)?.[1]);
  });

  it('forwards list() without arguments', async () => {
    await skills().list();
    expect(fake.invoke).toHaveBeenCalledWith('skills:list');
  });

  it('forwards install(id) and remove(id) with exactly one argument', async () => {
    await skills().install('mermaid');
    expect(fake.invoke).toHaveBeenCalledWith('skills:install', 'mermaid');
    fake.invoke.mockClear();
    await skills().remove('mermaid');
    expect(fake.invoke).toHaveBeenCalledWith('skills:remove', 'mermaid');
  });

  it('forwards createLocal(input) with exactly one argument (S194)', async () => {
    const input = { name: 'weekly-report', description: '写周报', content: '1. 汇总…' };
    await skills().createLocal(input);
    expect(fake.invoke).toHaveBeenCalledWith('skills:createLocal', input);
  });

  it('answers INVALID without IPC when the argument count is wrong', async () => {
    await expect(skills().list('extra')).resolves.toEqual({ ok: false, code: 'INVALID' });
    await expect(skills().install()).resolves.toEqual({ ok: false, code: 'INVALID' });
    await expect(skills().install('mermaid', 'extra')).resolves.toEqual({ ok: false, code: 'INVALID' });
    await expect(skills().remove()).resolves.toEqual({ ok: false, code: 'INVALID' });
    await expect(skills().remove('mermaid', 'extra')).resolves.toEqual({ ok: false, code: 'INVALID' });
    await expect(skills().createLocal()).resolves.toEqual({ ok: false, code: 'INVALID' });
    await expect(skills().createLocal({ name: 'a' }, 'extra')).resolves.toEqual({ ok: false, code: 'INVALID' });
    expect(fake.invoke).not.toHaveBeenCalled();
  });
});
