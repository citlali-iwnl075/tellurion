// @vitest-environment node
// S85b: svc:activities(channelId) and svc:runSteps(channelId, replyIds) main-process handlers
// (sender check, argument validation, forward). Uses a fake LocalClient.
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { IpcMainInvokeEvent } from 'electron';
import type { ControlSettingsStore } from '../src/main/control/settingsStore';

type Handler = (event: unknown, ...args: unknown[]) => unknown;

const fake = vi.hoisted(() => {
  const calls: unknown[][] = [];
  const defaultRequest = async (...args: unknown[]): Promise<unknown> => {
    calls.push(args);
    return { id: 'e1', kind: 'channelsChanged' };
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

describe('svc:activities', () => {
  it('forwards the channel id to GET /v1/channels/{channel}/activities and returns the list', async () => {
    const list = [
      { channelId: 'general', partnerId: 'claude', seq: 1, runId: null, messageId: null, phase: 'idle', queued: 0, busySince: null, thinkingSeconds: 0, steps: [], queue: [] },
      { channelId: 'general', partnerId: 'codex', seq: 2, runId: null, messageId: null, phase: 'idle', queued: 0, busySince: null, thinkingSeconds: 0, steps: [], queue: [] },
    ];
    fake.client.request.mockResolvedValueOnce(list);
    await expect(callSvc('svc:activities', 'general')).resolves.toEqual({ ok: true, data: list });
    expect(fake.client.request.mock.calls).toEqual([['/v1/channels/general/activities']]);
  });

  it('rejects malformed channel ids without calling the service', async () => {
    for (const bad of ['bad/id', '', 'x'.repeat(129), undefined, null, 42, ['general']]) {
      await expect(callSvc('svc:activities', bad)).resolves.toEqual({ ok: false, code: 'INVALID' });
    }
    expect(fake.calls).toEqual([]);
  });

  it('passes through service errors (unknown channel 404)', async () => {
    fake.client.request.mockRejectedValueOnce(Object.assign(new Error('NOT_FOUND'), { status: 404 }));
    await expect(callSvc('svc:activities', 'nope')).resolves.toEqual({ ok: false, code: 'NOT_FOUND', status: 404 });
  });

  it('rejects calls from a window other than the main window', async () => {
    const handler = fake.handlers.get('svc:activities')!;
    await expect(Promise.resolve(handler({}, 'general'))).resolves.toEqual({ ok: false, code: 'FORBIDDEN' });
    expect(fake.calls).toEqual([]);
  });
});

describe('svc:runSteps', () => {
  it('forwards one reply id as GET /v1/channels/{channel}/steps?replyIds=…', async () => {
    const page = { items: [] };
    fake.client.request.mockResolvedValueOnce(page);
    await expect(callSvc('svc:runSteps', 'general', ['r1'])).resolves.toEqual({ ok: true, data: page });
    expect(fake.client.request.mock.calls).toEqual([['/v1/channels/general/steps?replyIds=r1']]);
  });

  it('joins several ids with commas and percent-encodes each one', async () => {
    await callSvc('svc:runSteps', 'dm-abc', ['a/b', '字', 'r-3']);
    expect(fake.calls).toEqual([['/v1/channels/dm-abc/steps?replyIds=a%2Fb,%E5%AD%97,r-3']]);
  });

  it('accepts 1 and 100 ids (64 UTF-8 bytes each)', async () => {
    const hundred = Array.from({ length: 100 }, (_, i) => 'r' + i);
    await callSvc('svc:runSteps', 'general', hundred);
    expect(fake.calls).toHaveLength(1);
    expect(fake.calls[0][0]).toBe(`/v1/channels/general/steps?replyIds=${hundred.join(',')}`);
    const max = ['x'.repeat(64), '字'.repeat(21)];
    await callSvc('svc:runSteps', 'general', max);
    expect(fake.calls).toHaveLength(2);
  });

  it('rejects empty, oversized, duplicate or malformed id lists without calling the service', async () => {
    const bad: unknown[] = [
      undefined,
      null,
      'r1',
      [],
      Array.from({ length: 101 }, (_, i) => 'r' + i),
      ['r1', 'r1'],
      [1],
      [''],
      [' r1'],
      ['r1 '],
      ['r\u0007'],
      ['x'.repeat(65)],
      ['字'.repeat(22)],
      ['a'.repeat(64) + 'b'],
    ];
    for (const replyIds of bad) {
      await expect(callSvc('svc:runSteps', 'general', replyIds)).resolves.toEqual({ ok: false, code: 'INVALID' });
    }
    await expect(callSvc('svc:runSteps', 'bad/id', ['r1'])).resolves.toEqual({ ok: false, code: 'INVALID' });
    expect(fake.calls).toEqual([]);
  });

  it('passes through service errors (400 and 404)', async () => {
    fake.client.request.mockRejectedValueOnce(Object.assign(new Error('INVALID'), { status: 400 }));
    await expect(callSvc('svc:runSteps', 'general', ['r1'])).resolves.toEqual({ ok: false, code: 'INVALID', status: 400 });
    fake.client.request.mockRejectedValueOnce(Object.assign(new Error('NOT_FOUND'), { status: 404 }));
    await expect(callSvc('svc:runSteps', 'nope', ['r1'])).resolves.toEqual({ ok: false, code: 'NOT_FOUND', status: 404 });
  });

  it('rejects calls from a window other than the main window', async () => {
    const handler = fake.handlers.get('svc:runSteps')!;
    await expect(Promise.resolve(handler({}, 'general', ['r1']))).resolves.toEqual({ ok: false, code: 'FORBIDDEN' });
    expect(fake.calls).toEqual([]);
  });
});
