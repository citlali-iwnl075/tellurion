// @vitest-environment node
import { createHash } from 'node:crypto';
import * as fsp from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BrowserWindow } from 'electron';

const fake = vi.hoisted(() => ({
  handlers: new Map<string, (event: unknown, ...args: unknown[]) => unknown>(),
}));

vi.mock('electron', () => ({
  ipcMain: {
    handle: (channel: string, handler: (event: unknown, ...args: unknown[]) => unknown): void => {
      fake.handlers.set(channel, handler);
    },
  },
  app: { getPath: () => 'C:\\unused-user-data' },
}));

vi.mock('../../src/main/ipcGuard', () => ({
  senderIs: (event: unknown, win: unknown) => win !== null && win !== undefined && event === win,
}));

import { registerSkillsIpc, SKILLS_CHANNELS } from '../../src/main/skills/skillsIpc';
import type { SkillCatalogEntry } from '../../src/main/skills/catalog';
import type { SkillFetchResponse, SkillStore } from '../../src/main/skills/skillStore';

const MAIN_WIN = { id: 1 } as unknown as BrowserWindow;

function call(channel: string, event: unknown, ...args: unknown[]): unknown {
  const handler = fake.handlers.get(channel);
  expect(handler, `handler for ${channel}`).toBeTypeOf('function');
  return handler!(event, ...args);
}

const list = vi.fn();
const install = vi.fn();
const remove = vi.fn();
const createLocal = vi.fn();
let store: SkillStore;

beforeEach(() => {
  fake.handlers.clear();
  list.mockReset();
  install.mockReset();
  remove.mockReset();
  createLocal.mockReset();
  store = { list, install, remove, createLocal } as unknown as SkillStore;
});

describe('skills IPC registration', () => {
  it('registers exactly skills:list, skills:install, skills:remove and skills:createLocal', () => {
    registerSkillsIpc(() => MAIN_WIN, { store });
    expect([...fake.handlers.keys()].sort()).toEqual([
      'skills:createLocal',
      'skills:install',
      'skills:list',
      'skills:remove',
    ]);
    expect(SKILLS_CHANNELS).toEqual({
      list: 'skills:list',
      install: 'skills:install',
      remove: 'skills:remove',
      createLocal: 'skills:createLocal',
    });
  });
});

describe('skills:list', () => {
  it('rejects a sender that is not the main window', async () => {
    registerSkillsIpc(() => MAIN_WIN, { store });
    expect(await call('skills:list', { other: true })).toEqual({ ok: false, code: 'FORBIDDEN' });
    expect(list).not.toHaveBeenCalled();
  });

  it('rejects extra arguments', async () => {
    registerSkillsIpc(() => MAIN_WIN, { store });
    expect(await call('skills:list', MAIN_WIN, 'extra')).toEqual({ ok: false, code: 'INVALID' });
    expect(list).not.toHaveBeenCalled();
  });

  it('returns the store result for a valid main-window call', async () => {
    const payload = { ok: true, data: [{ id: 'mermaid', name: 'mermaid', commit: 'a'.repeat(40), fileCount: 1, installed: false }] };
    list.mockResolvedValue(payload);
    registerSkillsIpc(() => MAIN_WIN, { store });
    expect(await call('skills:list', MAIN_WIN)).toEqual(payload);
    expect(list).toHaveBeenCalledTimes(1);
  });
});

describe('skills:install', () => {
  it('rejects a sender that is not the main window', async () => {
    registerSkillsIpc(() => MAIN_WIN, { store });
    expect(await call('skills:install', {}, 'mermaid')).toEqual({ ok: false, code: 'FORBIDDEN' });
    expect(install).not.toHaveBeenCalled();
  });

  it('rejects wrong argument count and non-string ids before calling the store', async () => {
    registerSkillsIpc(() => MAIN_WIN, { store });
    const badCalls: unknown[][] = [[], ['mermaid', 'extra'], [123], [null], [{}], [['mermaid']], [''], ['a'.repeat(65)]];
    for (const args of badCalls) {
      expect(await call('skills:install', MAIN_WIN, ...args), JSON.stringify(args)).toEqual({
        ok: false,
        code: 'INVALID',
      });
    }
    expect(install).not.toHaveBeenCalled();
  });

  it('rejects ids that are not in the pinned catalog', async () => {
    registerSkillsIpc(() => MAIN_WIN, { store });
    for (const id of ['nope', '../mermaid', 'MERMAID', 'mermaid ']) {
      expect(await call('skills:install', MAIN_WIN, id), id).toEqual({ ok: false, code: 'UNKNOWN_SKILL' });
    }
    expect(install).not.toHaveBeenCalled();
  });

  it('passes a valid catalog id to the store and returns its result', async () => {
    install.mockResolvedValue({ ok: true, data: { id: 'mermaid', name: 'mermaid' } });
    registerSkillsIpc(() => MAIN_WIN, { store });
    expect(await call('skills:install', MAIN_WIN, 'mermaid')).toEqual({
      ok: true,
      data: { id: 'mermaid', name: 'mermaid' },
    });
    expect(install).toHaveBeenCalledWith('mermaid');
  });

  it('passes store error codes through (e.g. BUSY)', async () => {
    install.mockResolvedValue({ ok: false, code: 'BUSY' });
    registerSkillsIpc(() => MAIN_WIN, { store });
    expect(await call('skills:install', MAIN_WIN, 'mermaid')).toEqual({ ok: false, code: 'BUSY' });
  });
});

describe('skills:remove', () => {
  it('rejects a sender that is not the main window', async () => {
    registerSkillsIpc(() => MAIN_WIN, { store });
    expect(await call('skills:remove', {}, 'mermaid')).toEqual({ ok: false, code: 'FORBIDDEN' });
    expect(remove).not.toHaveBeenCalled();
  });

  it('rejects wrong argument count and non-string ids before calling the store', async () => {
    registerSkillsIpc(() => MAIN_WIN, { store });
    const badCalls: unknown[][] = [[], ['mermaid', 'extra'], [123], [null], [{}], [''], ['a'.repeat(65)]];
    for (const args of badCalls) {
      expect(await call('skills:remove', MAIN_WIN, ...args), JSON.stringify(args)).toEqual({
        ok: false,
        code: 'INVALID',
      });
    }
    expect(remove).not.toHaveBeenCalled();
  });

  it('rejects ids that are not in the pinned catalog', async () => {
    registerSkillsIpc(() => MAIN_WIN, { store });
    expect(await call('skills:remove', MAIN_WIN, 'nope')).toEqual({ ok: false, code: 'UNKNOWN_SKILL' });
    expect(await call('skills:remove', MAIN_WIN, '../mermaid')).toEqual({ ok: false, code: 'UNKNOWN_SKILL' });
    expect(remove).not.toHaveBeenCalled();
  });

  it('passes a valid catalog id to the store and returns its result', async () => {
    remove.mockResolvedValue({ ok: true, data: { id: 'mermaid', removed: true } });
    registerSkillsIpc(() => MAIN_WIN, { store });
    expect(await call('skills:remove', MAIN_WIN, 'mermaid')).toEqual({
      ok: true,
      data: { id: 'mermaid', removed: true },
    });
    expect(remove).toHaveBeenCalledWith('mermaid');
  });

  it('accepts a `local:<name>` id for custom skills and passes it to the store (S194)', async () => {
    registerSkillsIpc(() => MAIN_WIN, { store });
    remove.mockResolvedValue({ ok: true, data: { id: 'local:weekly-report', removed: true } });
    expect(await call('skills:remove', MAIN_WIN, 'local:weekly-report')).toEqual({
      ok: true,
      data: { id: 'local:weekly-report', removed: true },
    });
    expect(remove).toHaveBeenCalledWith('local:weekly-report');
    // Malformed local ids still never reach the store.
    remove.mockClear();
    for (const bad of ['local:', 'local:../x', 'local:UPPER', 'local:abc/def', 'local:a']) {
      expect(await call('skills:remove', MAIN_WIN, bad), bad).toEqual({ ok: false, code: 'UNKNOWN_SKILL' });
    }
    expect(remove).not.toHaveBeenCalled();
  });
});

describe('skills:createLocal (S194)', () => {
  const goodInput = { name: 'weekly-report', description: '把一周的工作写成周报', content: '1. 先列出三件大事\n2. 每件一句话' };

  it('rejects a sender that is not the main window', async () => {
    registerSkillsIpc(() => MAIN_WIN, { store });
    expect(await call('skills:createLocal', { other: true }, goodInput)).toEqual({ ok: false, code: 'FORBIDDEN' });
    expect(createLocal).not.toHaveBeenCalled();
  });

  it('rejects wrong argument count and wrong shapes before calling the store', async () => {
    registerSkillsIpc(() => MAIN_WIN, { store });
    const badCalls: unknown[][] = [
      [],
      [goodInput, 'extra'],
      ['weekly-report'],
      [null],
      [[goodInput]],
      [{}],
      [{ name: 'weekly-report', description: '说明' }],
      [{ ...goodInput, extra: 'x' }],
      [{ ...goodInput, content: 123 }],
      [{ ...goodInput, name: null }],
    ];
    for (const args of badCalls) {
      expect(await call('skills:createLocal', MAIN_WIN, ...args), JSON.stringify(args)).toEqual({
        ok: false,
        code: 'INVALID',
      });
    }
    expect(createLocal).not.toHaveBeenCalled();
  });

  it('passes the three string fields to the store and returns its result', async () => {
    const saved = { name: 'weekly-report', description: '把一周的工作写成周报', createdAt: '2026-12-18T00:00:00.000Z' };
    createLocal.mockResolvedValue({ ok: true, data: saved });
    registerSkillsIpc(() => MAIN_WIN, { store });
    expect(await call('skills:createLocal', MAIN_WIN, goodInput)).toEqual({ ok: true, data: saved });
    expect(createLocal).toHaveBeenCalledWith(goodInput);
  });

  it('passes store error codes through (e.g. INVALID_NAME / CONFLICT)', async () => {
    registerSkillsIpc(() => MAIN_WIN, { store });
    for (const code of ['INVALID_NAME', 'INVALID_DESCRIPTION', 'INVALID_CONTENT', 'TOO_LARGE', 'CONFLICT', 'STORAGE', 'BUSY']) {
      createLocal.mockResolvedValueOnce({ ok: false, code });
      expect(await call('skills:createLocal', MAIN_WIN, goodInput), code).toEqual({ ok: false, code });
    }
  });
});

describe('skills IPC end-to-end with a real store', () => {
  const encoder = new TextEncoder();
  const sha256 = (data: Uint8Array): string => createHash('sha256').update(data).digest('hex');
  const tempDirs: string[] = [];

  afterEach(async () => {
    for (const dir of tempDirs.splice(0)) {
      await fsp.rm(dir, { recursive: true, force: true });
    }
  });

  it('installs, lists and removes through the IPC handlers using a fake fetch', async () => {
    const userData = await fsp.mkdtemp(join(tmpdir(), 'tellurion-skills-ipc-'));
    tempDirs.push(userData);
    const content = encoder.encode('hello mermaid');
    const entry: SkillCatalogEntry = {
      id: 'mermaid',
      name: 'mermaid',
      repo: 'example/skills',
      commit: 'b'.repeat(40),
      subdir: '',
      license: 'MIT',
      rootLicense: false,
      individualFiles: false,
      files: { 'SKILL.md': sha256(content) },
    };
    const fetchCalls: string[] = [];
    registerSkillsIpc(() => MAIN_WIN, {
      userDataPath: userData,
      catalog: [entry],
      randomName: () => 'ipcstage',
      fetch: async (url) => {
        fetchCalls.push(url);
        return new Response(content, { status: 200 }) as unknown as SkillFetchResponse;
      },
    });

    expect(await call('skills:list', MAIN_WIN)).toEqual({
      ok: true,
      data: [{ id: 'mermaid', name: 'mermaid', commit: 'b'.repeat(40), fileCount: 1, installed: false }],
    });

    expect(await call('skills:install', MAIN_WIN, 'mermaid')).toEqual({
      ok: true,
      data: { id: 'mermaid', name: 'mermaid' },
    });
    expect(fetchCalls).toEqual([
      `https://raw.githubusercontent.com/example/skills/${'b'.repeat(40)}/SKILL.md`,
    ]);
    expect(await fsp.readFile(join(userData, 'skills', 'mermaid', 'SKILL.md'), 'utf8')).toBe('hello mermaid');

    expect(await call('skills:list', MAIN_WIN)).toMatchObject({
      ok: true,
      data: [{ id: 'mermaid', installed: true }],
    });

    expect(await call('skills:remove', MAIN_WIN, 'mermaid')).toEqual({
      ok: true,
      data: { id: 'mermaid', removed: true },
    });
    expect(await call('skills:list', MAIN_WIN)).toMatchObject({
      ok: true,
      data: [{ id: 'mermaid', installed: false }],
    });
  });
});
