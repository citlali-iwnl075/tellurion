// @vitest-environment node
// S76: svc:prioritizeRun main-process handler (sender check, run id validation, forward).
// Uses a fake LocalClient so nothing touches the network or the disk.
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { IpcMainInvokeEvent } from 'electron';
import type { ControlSettingsStore } from '../src/main/control/settingsStore';

type Handler = (event: unknown, ...args: unknown[]) => unknown;

const fake = vi.hoisted(() => {
  const calls: unknown[][] = [];
  const defaultRequest = async (...args: unknown[]) => {
    calls.push(args);
    return { runId: 'r1', queue: [] };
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

function prioritize(...args: unknown[]): Promise<unknown> {
  const handler = fake.handlers.get('svc:prioritizeRun');
  expect(handler).toBeDefined();
  return Promise.resolve(handler!(win as unknown as IpcMainInvokeEvent, ...args)) as Promise<unknown>;
}

beforeAll(async () => {
  await loadService();
});
beforeEach(() => {
  fake.reset();
});

describe('svc:prioritizeRun', () => {
  it('forwards one valid run id to POST /v1/runs/{id}/prioritize and returns the updated activity', async () => {
    await expect(prioritize('run_1')).resolves.toEqual({ ok: true, data: { runId: 'r1', queue: [] } });
    expect(fake.calls).toEqual([['/v1/runs/run_1/prioritize', 'POST']]);
  });

  it('rejects missing or malformed run ids without touching the service', async () => {
    for (const bad of [undefined, null, '', 42, 'bad id', '../x', 'a/b', 'a'.repeat(161)]) {
      await expect(prioritize(bad)).resolves.toEqual({ ok: false, code: 'INVALID' });
    }
    expect(fake.calls).toEqual([]);
  });

  it('rejects calls from a window other than the main window', async () => {
    const handler = fake.handlers.get('svc:prioritizeRun')!;
    await expect(Promise.resolve(handler({}, 'run_1'))).resolves.toEqual({ ok: false, code: 'FORBIDDEN' });
    expect(fake.calls).toEqual([]);
  });

  it('extra arguments do not change the forwarded path or method', async () => {
    await prioritize('run_1', '/v1/other', 'POST');
    expect(fake.calls).toEqual([['/v1/runs/run_1/prioritize', 'POST']]);
  });

  it('passes through the service error code and status (e.g. 409 for a run that is not queued)', async () => {
    fake.client.request.mockRejectedValueOnce(Object.assign(new Error('REVISION_CONFLICT'), { status: 409 }));
    await expect(prioritize('run_1')).resolves.toEqual({ ok: false, code: 'REVISION_CONFLICT', status: 409 });
  });
});
