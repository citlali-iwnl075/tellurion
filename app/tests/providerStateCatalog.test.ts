// @vitest-environment node
import { copyFileSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { registerProviderIpc } from '../src/main/providers';

const fake = vi.hoisted(() => ({
  dir: '',
  handlers: new Map<string, (...args: unknown[]) => unknown>(),
}));
vi.mock('electron', () => ({
  app: { getPath: () => fake.dir },
  dialog: { showOpenDialog: async () => ({ canceled: true, filePaths: [] }) },
  ipcMain: { handle: (name: string, handler: (...args: unknown[]) => unknown) => fake.handlers.set(name, handler) },
  safeStorage: {
    isEncryptionAvailable: () => false,
    encryptString: (s: string) => Buffer.from(s),
    decryptString: (b: Buffer) => b.toString(),
  },
}));
vi.mock('../src/main/ipcGuard', () => ({ senderIs: (e: unknown) => e === 'main' }));

const state = (...args: unknown[]) => fake.handlers.get('providers:state')!(...args);

const fixtures = join(process.cwd(), 'tests', 'codex', 'fixtures');
let work = '';
let codexDir = '';

beforeAll(() => {
  work = mkdtempSync(join(tmpdir(), 'tellurion-state-'));
  fake.dir = join(work, 'userdata');
  mkdirSync(fake.dir, { recursive: true });
  codexDir = join(work, 'codex');
  mkdirSync(codexDir, { recursive: true });
  copyFileSync(join(fixtures, 'models_cache.0.177.1.json'), join(codexDir, 'models_cache.json'));
  copyFileSync(join(fixtures, 'models_cache.0.167.0.json'), join(codexDir, 'models_cache.codex_work_desktop.json'));
  // S308: `geminiRun` injected so this test never spawns a real `agy models` listing.
  registerProviderIpc(() => null, { codexDir, geminiRun: async () => null });
});
afterAll(() => rmSync(work, { recursive: true, force: true }));

describe('providers:state codexCatalog (S145)', () => {
  it('returns the Codex catalog from the CLI cache next to the provider views', async () => {
    const result = (await state('main')) as { ok: boolean; data: unknown[]; codexCatalog: unknown };
    expect(result.ok).toBe(true);
    expect(Array.isArray(result.data)).toBe(true);
    expect(result.codexCatalog).toEqual({
      version: '0.177.1',
      models: [
        { id: 'gpt-6.3-astra', efforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent'] },
        { id: 'gpt-6-luna', efforts: ['low', 'medium', 'high', 'xhigh', 'max'] },
        { id: 'gpt-6.2-sol', efforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'] },
      ],
    });
  });

  it('rejects a sender that is not the main window', async () => {
    expect(await state('other')).toEqual({ ok: false, code: 'FORBIDDEN' });
  });

  it('returns codexCatalog: null when the cache folder has no usable file', async () => {
    registerProviderIpc(() => null, { codexDir: join(work, 'missing'), geminiRun: async () => null });
    const result = (await state('main')) as { ok: boolean; codexCatalog: unknown };
    expect(result.ok).toBe(true);
    expect(result.codexCatalog).toBeNull();
  });
});
