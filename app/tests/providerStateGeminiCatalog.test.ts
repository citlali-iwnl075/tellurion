// @vitest-environment node
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { bindPartnerRegistry, registerProviderIpc } from '../src/main/providers';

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

const read = (...args: unknown[]) => fake.handlers.get('providers:geminiCatalog')!(...args);
const state = (...args: unknown[]) => fake.handlers.get('providers:state')!(...args);

// Shape of `agy models` (S308): notice line, then `<id>\t<Display name>` lines.
const LISTING = [
  'Fetching available models...',
  'gemini-4-neon-high\tGemini Neon (High)',
  'gemini-4-neon-low\tGemini Neon (Low)',
  'gemini-helium-high\tGemini Helium (High)',
  'gemini-helium-xhigh\tGemini Helium (XHigh)',
  'gemini-helium-medium\tGemini Helium (Medium)',
  'gemini-helium-low\tGemini Helium (Low)',
  'gemini-pro-orchestrator\tOrchestrator (Carbon)',
].join('\n');

const EXE = 'C:\\fake\\agy\\bin\\agy.exe';
let work = '';

beforeAll(() => {
  work = mkdtempSync(join(tmpdir(), 'tellurion-state-gemini-'));
  fake.dir = join(work, 'userdata');
  mkdirSync(fake.dir, { recursive: true });
});
afterAll(() => rmSync(work, { recursive: true, force: true }));

describe('providers:state geminiCatalog (S308)', () => {
  it('lists the CLI families next to the provider views and passes the agy path', async () => {
    const ran: string[] = [];
    registerProviderIpc(() => null, {
      geminiExe: () => EXE,
      geminiRun: async (exe) => {
        ran.push(exe);
        return LISTING;
      },
    });
    const result = (await state('main')) as { ok: boolean; geminiCatalog: unknown };
    expect(result.ok).toBe(true);
    expect(ran).toEqual([]);
    expect(result.geminiCatalog).toBeNull();
    const listed = await read('main') as {ok: boolean; data: unknown};
    expect(listed.ok).toBe(true);
    expect(ran).toEqual([EXE]);
    expect(listed.data).toEqual({
      models: [
        { id: 'gemini-4-neon', efforts: ['low', 'high'] },
        { id: 'gemini-helium', efforts: ['low', 'medium', 'high', 'xhigh'] },
      ],
    });
  });

  it('returns geminiCatalog: null without running anything when agy is not configured', async () => {
    const ran: string[] = [];
    registerProviderIpc(() => null, {
      geminiExe: () => null,
      geminiRun: async (exe) => {
        ran.push(exe);
        return LISTING;
      },
    });
    const result = (await state('main')) as { ok: boolean; geminiCatalog: unknown };
    expect(result.ok).toBe(true);
    expect(result.geminiCatalog).toBeNull();
    expect(ran).toEqual([]);
  });

  it('returns geminiCatalog: null when the listing fails or is junk', async () => {
    registerProviderIpc(() => null, { geminiExe: () => EXE, geminiRun: async () => null });
    const failed = (await state('main')) as { ok: boolean; geminiCatalog: unknown };
    expect(failed.ok).toBe(true);
    expect(await read('main')).toMatchObject({ok:true,data:null});
    expect(failed.geminiCatalog).toBeNull();

    registerProviderIpc(() => null, { geminiExe: () => EXE, geminiRun: async () => 'Fetching available models...\n' });
    const junk = (await state('main')) as { ok: boolean; geminiCatalog: unknown };
    expect(junk.ok).toBe(true);
    expect(await read('main')).toMatchObject({ok:true,data:null});
    expect(junk.geminiCatalog).toBeNull();
  });

  it('rejects a sender that is not the main window before listing anything', async () => {
    const ran: string[] = [];
    registerProviderIpc(() => null, {
      geminiExe: () => EXE,
      geminiRun: async (exe) => {
        ran.push(exe);
        return LISTING;
      },
    });
    expect(await read('main', 'arbitrary path')).toEqual({ok:false,code:'INVALID'});
    expect(await read('other')).toEqual({ok:false,code:'FORBIDDEN'});
    expect(await state('other')).toEqual({ ok: false, code: 'FORBIDDEN' });
    expect(ran).toEqual([]);
  });
});

it('does not start a catalog process for an empty roster and reloads on restore', async () => {
  const run = vi.fn(async () => LISTING);
  let items: {id:string}[] = [];
  registerProviderIpc(() => null, {geminiExe:()=>EXE, geminiRun:run});
  bindPartnerRegistry({request: async () => ({seq:1,items})} as never);
  try {
    expect(await read('main')).toMatchObject({ok:true, data:null});
    expect(run).not.toHaveBeenCalled();
    items = [{id:'gemini'}];
    expect(await read('main')).toMatchObject({ok:true, data:{models:expect.any(Array)}});
    expect(run).toHaveBeenCalledTimes(1);
  } finally { bindPartnerRegistry(null); }
});
