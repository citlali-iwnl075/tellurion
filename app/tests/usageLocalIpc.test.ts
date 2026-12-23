// @vitest-environment node
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { BrowserWindow } from 'electron';

const fake = vi.hoisted(() => ({
  handlers: new Map<string, (event: unknown, ...args: unknown[]) => unknown>(),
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
  app: { getPath: () => 'C:\\unused-user-data' },
}));

vi.mock('../src/main/ipcGuard', () => ({
  senderIs: (event: unknown, win: unknown) => win !== null && win !== undefined && event === win,
}));

import {
  destroyUsageLocalIpc,
  registerUsageLocalIpc,
  USAGE_LOCAL_CHANNEL,
  type UsageLocalIpcController,
} from '../src/main/usage/usageLocalIpc';
import type { LocalUsageData, LocalUsageResult } from '../src/shared/usageLocal/types';
import type { LocalUsageService } from '../src/main/usage/usageLocal';

const MAIN_WIN = { id: 1 } as unknown as BrowserWindow;
const OTHER_WIN = { id: 2 } as unknown as BrowserWindow;

const tempDirs: string[] = [];
const controllers: UsageLocalIpcController[] = [];

afterEach(async () => {
  destroyUsageLocalIpc();
  for (const c of controllers.splice(0)) c.dispose();
  for (const d of tempDirs.splice(0)) await rm(d, { recursive: true, force: true });
  vi.restoreAllMocks();
});

function call(channel: string, event: unknown, ...args: unknown[]): unknown {
  const handler = fake.handlers.get(channel);
  expect(handler, `handler for ${channel}`).toBeTypeOf('function');
  return handler!(event, ...args);
}

function sampleData(overrides: Partial<LocalUsageData> = {}): LocalUsageData {
  return {
    scanning: false,
    partial: false,
    updatedAt: 1000,
    rows: [
      {
        partner: 'claude',
        day: '2026-12-15',
        model: 'claude-sonnet-4-5',
        input: 100,
        output: 20,
        cacheRead: 50,
        cacheWrite: 10,
        requests: 2,
      },
    ],
    totals: { input: 100, output: 20, cacheRead: 50, cacheWrite: 10, requests: 2 },
    skipped: { tooLarge: 0, unreadable: 0, pending: 0 },
    ...overrides,
  };
}

function fakeService(result?: LocalUsageResult): { service: LocalUsageService; snapshot: ReturnType<typeof vi.fn>; scan: ReturnType<typeof vi.fn>; dispose: ReturnType<typeof vi.fn> } {
  const snapshot = vi.fn(async (): Promise<LocalUsageResult> => result ?? { ok: true, data: sampleData() });
  const scan = vi.fn(async (): Promise<LocalUsageResult> => result ?? { ok: true, data: sampleData() });
  const dispose = vi.fn();
  return { service: { snapshot, scan, dispose }, snapshot, scan, dispose };
}

function register(options: Parameters<typeof registerUsageLocalIpc>[1], getMain: () => BrowserWindow | null = () => MAIN_WIN): UsageLocalIpcController {
  const c = registerUsageLocalIpc(getMain, options);
  controllers.push(c);
  return c;
}

describe('usage:local IPC guard', () => {
  it('registers the handler on usage:local and rejects calls from another window with FORBIDDEN', async () => {
    const f = fakeService();
    register({ service: f.service });
    expect([...fake.handlers.keys()]).toEqual([USAGE_LOCAL_CHANNEL]);
    const res = await call(USAGE_LOCAL_CHANNEL, OTHER_WIN);
    expect(res).toEqual({ ok: false, code: 'FORBIDDEN' });
    expect(f.snapshot).not.toHaveBeenCalled();
  });

  it('rejects calls with arguments as INVALID without touching the service', async () => {
    const f = fakeService();
    register({ service: f.service });
    expect(await call(USAGE_LOCAL_CHANNEL, MAIN_WIN, 'extra')).toEqual({ ok: false, code: 'INVALID' });
    expect(await call(USAGE_LOCAL_CHANNEL, MAIN_WIN, null)).toEqual({ ok: false, code: 'INVALID' });
    expect(f.snapshot).not.toHaveBeenCalled();
  });

  it('passes through the service snapshot and returns SCAN_FAILED when it throws', async () => {
    const f = fakeService();
    register({ service: f.service });
    expect(await call(USAGE_LOCAL_CHANNEL, MAIN_WIN)).toEqual({ ok: true, data: sampleData() });
    expect(f.snapshot).toHaveBeenCalledTimes(1);

    const boom: LocalUsageService = {
      snapshot: vi.fn(async () => {
        throw new Error('boom');
      }),
      scan: vi.fn(async () => ({ ok: false as const, code: 'SCAN_FAILED' as const })),
      dispose: vi.fn(),
    };
    register({ service: boom });
    expect(await call(USAGE_LOCAL_CHANNEL, MAIN_WIN)).toEqual({ ok: false, code: 'SCAN_FAILED' });
  });

  it('returns DISPOSED when a stale handler reference is invoked after dispose', async () => {
    const f = fakeService();
    const controller = register({ service: f.service });
    const handler = fake.handlers.get(USAGE_LOCAL_CHANNEL)!;
    controller.dispose();
    expect(fake.handlers.has(USAGE_LOCAL_CHANNEL)).toBe(false);
    expect(f.dispose).toHaveBeenCalledTimes(1);
    expect(await handler(MAIN_WIN)).toEqual({ ok: false, code: 'DISPOSED' });
  });

  it('a second registration disposes the previous controller and destroy removes the active one', () => {
    const first = fakeService();
    const second = fakeService();
    const c1 = register({ service: first.service });
    const c2 = register({ service: second.service });
    expect(first.dispose).toHaveBeenCalledTimes(1);
    expect(second.dispose).not.toHaveBeenCalled();
    c1.dispose(); // idempotent, must not touch the new active controller
    expect(fake.handlers.has(USAGE_LOCAL_CHANNEL)).toBe(true);
    destroyUsageLocalIpc();
    expect(second.dispose).toHaveBeenCalledTimes(1);
    expect(c2).toBeDefined();
    expect(fake.handlers.has(USAGE_LOCAL_CHANNEL)).toBe(false);
  });
});

describe('usage:local end to end with the real scanner', () => {
  it('returns scanning immediately on the first call, then aggregated numbers (and no text or paths)', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'tellurion-usage-ipc-'));
    tempDirs.push(dir);
    const home = join(dir, 'home');
    const userData = join(dir, 'userData');
    const claudeFile = join(home, '.claude', 'projects', 'my-secret-project', 'sess-secret.jsonl');
    await mkdir(dirname(claudeFile), { recursive: true });
    const ts = new Date(2026, 11, 15, 12, 0, 0).toISOString();
    const assistant = JSON.stringify({
      type: 'assistant',
      timestamp: ts,
      requestId: 'req-1',
      message: {
        id: 'msg_1',
        model: 'claude-sonnet-4-5',
        content: [{ type: 'text', text: 'TOP SECRET IPC CHAT' }],
        usage: { input_tokens: 10, output_tokens: 4, cache_read_input_tokens: 6, cache_creation_input_tokens: 2 },
      },
    });
    await writeFile(claudeFile, assistant + '\n', 'utf8');

    register({ userDataPath: userData, homeDir: home, env: {}, limits: { refreshMs: 60_000 } });

    let res = (await call(USAGE_LOCAL_CHANNEL, MAIN_WIN)) as LocalUsageResult;
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.data.scanning).toBe(true);

    for (let i = 0; i < 200 && res.ok && res.data.scanning; i++) {
      await new Promise((resolve) => setTimeout(resolve, 5));
      res = (await call(USAGE_LOCAL_CHANNEL, MAIN_WIN)) as LocalUsageResult;
    }
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.data.scanning).toBe(false);
    expect(res.data.rows).toEqual([
      {
        partner: 'claude',
        day: '2026-12-15',
        model: 'claude-sonnet-4-5',
        input: 18,
        output: 4,
        cacheRead: 6,
        cacheWrite: 2,
        requests: 1,
      },
    ]);
    const text = JSON.stringify(res);
    expect(text).not.toContain('TOP SECRET');
    expect(text).not.toContain('my-secret-project');
    expect(text).not.toContain('sess-secret');
    expect(text).not.toContain('msg_1');
    expect(text).not.toContain(dir);
  });
});
