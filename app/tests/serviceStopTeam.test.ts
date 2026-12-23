// @vitest-environment node
// S118: svc:stopTeam main-process handler (sender check, argument validation,
// forward as POST /v1/teams/{team}/stop). Uses a fake LocalClient.
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { IpcMainInvokeEvent } from 'electron';
import type { ControlSettingsStore } from '../src/main/control/settingsStore';

type Handler = (event: unknown, ...args: unknown[]) => unknown;

const fake = vi.hoisted(() => {
  const calls: unknown[][] = [];
  const defaultRequest = async (...args: unknown[]) => {
    calls.push(args);
    return { interrupted: 0, voided: 0 };
  };
  const client = {
    request: vi.fn(defaultRequest),
    subscribe: vi.fn(),
    stop: vi.fn(),
  };
  const startLocal = vi.fn(async () => client);
  const handlers = new Map<string, Handler>();
  const reset = () => {
    calls.length = 0;
    client.request.mockReset();
    client.request.mockImplementation(defaultRequest);
  };
  return { calls, client, startLocal, handlers, reset };
});

vi.mock('electron', () => ({
  app: { isPackaged: false, getPath: () => '/tmp/tellurion-user', getAppPath: () => '/tmp/tellurion-app' },
  BrowserWindow: class {},
  dialog: { showOpenDialog: vi.fn() },
  ipcMain: {
    handle: (channel: string, listener: Handler) => {
      fake.handlers.set(channel, listener);
    },
  },
}));

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return { ...actual, existsSync: (p: unknown) => (String(p).includes('tellurion-service') ? true : actual.existsSync(p as string)) };
});

vi.mock('../src/main/ipcGuard', () => ({
  senderIs: (event: unknown, win: unknown) => win !== null && win !== undefined && event === win,
}));
vi.mock('../src/main/control/desktopRun', () => ({
  createDesktopRun: () => ({ stop: () => false, begin: () => undefined, send: vi.fn() }),
}));
vi.mock('../src/main/control/nativeDesktop', () => ({ nativeDesktop: () => ({}) }));
vi.mock('../src/main/providers', () => ({
  bindPartnerRegistry: vi.fn(),
  dispatchEnabled: () => false,
  providerStore: () => ({ providers: {} }),
  refreshPartnerKeys: vi.fn(),
}));
vi.mock('../src/main/petAsks', () => ({
  countAsks: () => 0,
  createPulse: () => ({ schedule: vi.fn(), stop: vi.fn() }),
  readRunning: () => [],
}));
vi.mock('../src/main/pet', () => ({ petWindow: () => null }));
vi.mock('../src/main/remoteCapture', () => ({ remoteCaptureCleanup: () => true }));
// Its first (empty) list would race with this file's one-shot replies.
vi.mock('../src/main/duty/dailyQuotaHoldSync', () => ({ createDailyQuotaHoldSync: () => ({ connect() {}, disconnect() {}, dispose() {} }) }));
vi.mock('../src/main/skills/skillStore', () => ({ createSkillStore: vi.fn() }));
vi.mock('../src/main/knowledge/rootsStore', () => ({ createKnowledgeRoots: vi.fn() }));
vi.mock('../src/main/toolDelivery', () => ({ createToolDelivery: vi.fn() }));
vi.mock('../../protocol/local.mjs', () => ({ startLocal: fake.startLocal }));
vi.mock('../src/main/attachments/attachmentIpc', () => ({ getAttachmentController: vi.fn(() => null) }));

const win = { webContents: { send: vi.fn() }, isDestroyed: () => false };

let registered = false;
async function loadService() {
  const service = await import('../src/main/service');
  if (!registered) {
    service.registerServiceIpc(() => win as never, {} as ControlSettingsStore);
    await service.startService();
    registered = true;
  }
  return service;
}

function callSvc(channel: string, ...args: unknown[]): Promise<unknown> {
  const handler = fake.handlers.get(channel);
  expect(handler, channel).toBeDefined();
  return Promise.resolve(handler!(win as unknown as IpcMainInvokeEvent, ...args)) as Promise<unknown>;
}

beforeAll(async () => {
  await loadService();
});
beforeEach(() => {
  fake.reset();
});

describe('svc:stopTeam', () => {
  it('forwards the team id as POST /v1/teams/{team}/stop and returns the counts', async () => {
    fake.client.request.mockResolvedValueOnce({ interrupted: 2, voided: 1 });
    await expect(callSvc('svc:stopTeam', 'home')).resolves.toEqual({
      ok: true,
      data: { interrupted: 2, voided: 1 },
    });
    expect(fake.client.request).toHaveBeenCalledWith('/v1/teams/home/stop', 'POST');
  });

  it('accepts a 128-character team id', async () => {
    const id = 'a'.repeat(128);
    await callSvc('svc:stopTeam', id);
    expect(fake.calls).toEqual([[`/v1/teams/${id}/stop`, 'POST']]);
  });

  it('rejects bad team ids and wrong senders', async () => {
    for (const bad of ['bad/id', '', 'a'.repeat(129), undefined, 42, null]) {
      await expect(callSvc('svc:stopTeam', bad)).resolves.toEqual({ ok: false, code: 'INVALID' });
    }
    const handler = fake.handlers.get('svc:stopTeam')!;
    await expect(Promise.resolve(handler({}, 'home'))).resolves.toEqual({ ok: false, code: 'FORBIDDEN' });
    expect(fake.calls).toEqual([]);
  });

  it('passes through service errors', async () => {
    fake.client.request.mockRejectedValueOnce(Object.assign(new Error('NOT_FOUND'), { status: 404 }));
    await expect(callSvc('svc:stopTeam', 'missing')).resolves.toEqual({
      ok: false,
      code: 'NOT_FOUND',
      status: 404,
    });
    expect(fake.client.request).toHaveBeenCalledWith('/v1/teams/missing/stop', 'POST');
  });
});
