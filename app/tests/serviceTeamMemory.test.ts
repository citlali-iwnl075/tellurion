// @vitest-environment node
// S112: svc:teamMemories / svc:addTeamMemory / svc:patchTeamMemory / svc:deleteTeamMemory
// main-process handlers (sender check, argument validation, forward). Uses a fake LocalClient.
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { IpcMainInvokeEvent } from 'electron';
import type { ControlSettingsStore } from '../src/main/control/settingsStore';

type Handler = (event: unknown, ...args: unknown[]) => unknown;

const fake = vi.hoisted(() => {
  const calls: unknown[][] = [];
  const defaultRequest = async (...args: unknown[]) => {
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

describe('svc:teamMemories', () => {
  it('forwards the team id as GET /v1/teams/{team}/memories', async () => {
    await expect(callSvc('svc:teamMemories', 'lab')).resolves.toEqual({
      ok: true,
      data: { id: 'e1', kind: 'channelsChanged' },
    });
    expect(fake.calls).toEqual([['/v1/teams/lab/memories']]);
  });

  it('rejects bad team ids and wrong senders', async () => {
    for (const bad of ['bad/id', '', 'a'.repeat(129), undefined, 42]) {
      await expect(callSvc('svc:teamMemories', bad)).resolves.toEqual({ ok: false, code: 'INVALID' });
    }
    const handler = fake.handlers.get('svc:teamMemories')!;
    await expect(Promise.resolve(handler({}, 'lab'))).resolves.toEqual({ ok: false, code: 'FORBIDDEN' });
    expect(fake.calls).toEqual([]);
  });
});

describe('svc:addTeamMemory', () => {
  it('forwards requestId, text and the optional sourceMessageId', async () => {
    await callSvc('svc:addTeamMemory', 'lab', { requestId: 'req-1', text: ' 一起用简体中文 ' });
    await callSvc('svc:addTeamMemory', 'lab', { requestId: 'req-2', text: '第二条', sourceMessageId: 'msg-9' });
    await callSvc('svc:addTeamMemory', 'lab', { requestId: 'req-3', text: '没有来源', sourceMessageId: null });
    expect(fake.calls).toEqual([
      ['/v1/teams/lab/memories', 'POST', { requestId: 'req-1', text: ' 一起用简体中文 ' }],
      ['/v1/teams/lab/memories', 'POST', { requestId: 'req-2', text: '第二条', sourceMessageId: 'msg-9' }],
      ['/v1/teams/lab/memories', 'POST', { requestId: 'req-3', text: '没有来源' }],
    ]);
  });

  it('accepts 200 characters and rejects blank/201/control text and bad shapes', async () => {
    await callSvc('svc:addTeamMemory', 'lab', { requestId: 'req-ok', text: '字'.repeat(200) });
    expect(fake.calls).toHaveLength(1);
    fake.calls.length = 0;

    const badReqs: unknown[] = [
      { requestId: 'req-1', text: '' },
      { requestId: 'req-1', text: ' \n\t ' },
      { requestId: 'req-1', text: '字'.repeat(201) },
      { requestId: 'req-1', text: '坏\u0007字' },
      { requestId: 'req-1', text: 42 },
      { requestId: 'bad/id', text: '文字' },
      { requestId: '', text: '文字' },
      { text: '文字' },
      { requestId: 'req-1', text: '文字', sourceMessageId: 'bad/id' },
      { requestId: 'req-1', text: '文字', sourceMessageId: 7 },
      null,
      'not-an-object',
    ];
    for (const req of badReqs) {
      await expect(callSvc('svc:addTeamMemory', 'lab', req)).resolves.toEqual({ ok: false, code: 'INVALID' });
    }
    await expect(callSvc('svc:addTeamMemory', 'bad/id', { requestId: 'req-1', text: '文字' })).resolves.toEqual({
      ok: false,
      code: 'INVALID',
    });
    expect(fake.calls).toEqual([]);
  });

  it('passes through service errors and checks the sender', async () => {
    fake.client.request.mockRejectedValueOnce(Object.assign(new Error('TOO_LARGE'), { status: 413 }));
    await expect(callSvc('svc:addTeamMemory', 'lab', { requestId: 'req-1', text: '第五十一条' })).resolves.toEqual({
      ok: false,
      code: 'TOO_LARGE',
      status: 413,
    });
    const handler = fake.handlers.get('svc:addTeamMemory')!;
    await expect(
      Promise.resolve(handler({}, 'lab', { requestId: 'req-2', text: '越权' })),
    ).resolves.toEqual({ ok: false, code: 'FORBIDDEN' });
    expect(fake.calls).toHaveLength(0);
  });
});

describe('svc:patchTeamMemory', () => {
  it('forwards team, memory id and the patch body via PATCH', async () => {
    await callSvc('svc:patchTeamMemory', 'lab', 'mem-1', {
      requestId: 'req-1',
      text: '改好的',
      expectedRevision: 2,
    });
    expect(fake.calls).toEqual([
      ['/v1/teams/lab/memories/mem-1', 'PATCH', { requestId: 'req-1', text: '改好的', expectedRevision: 2 }],
    ]);
  });

  it('rejects bad ids, text, expectedRevision and wrong senders', async () => {
    const good = { requestId: 'req-1', text: '改好的', expectedRevision: 2 };
    for (const bad of [
      { ...good, requestId: 'bad/id' },
      { ...good, text: '   ' },
      { ...good, text: '字'.repeat(201) },
      { ...good, expectedRevision: 0 },
      { ...good, expectedRevision: -1 },
      { ...good, expectedRevision: 1.5 },
      { ...good, expectedRevision: '2' },
      { ...good, expectedRevision: undefined },
      null,
    ]) {
      await expect(callSvc('svc:patchTeamMemory', 'lab', 'mem-1', bad)).resolves.toEqual({
        ok: false,
        code: 'INVALID',
      });
    }
    await expect(callSvc('svc:patchTeamMemory', 'lab', 'bad/id', good)).resolves.toEqual({ ok: false, code: 'INVALID' });
    await expect(callSvc('svc:patchTeamMemory', 'bad/id', 'mem-1', good)).resolves.toEqual({
      ok: false,
      code: 'INVALID',
    });
    expect(fake.calls).toEqual([]);

    fake.client.request.mockRejectedValueOnce(Object.assign(new Error('REVISION_CONFLICT'), { status: 409 }));
    await expect(callSvc('svc:patchTeamMemory', 'lab', 'mem-1', good)).resolves.toEqual({
      ok: false,
      code: 'REVISION_CONFLICT',
      status: 409,
    });
    const handler = fake.handlers.get('svc:patchTeamMemory')!;
    await expect(Promise.resolve(handler({}, 'lab', 'mem-1', good))).resolves.toEqual({ ok: false, code: 'FORBIDDEN' });
  });
});

describe('svc:deleteTeamMemory', () => {
  it('forwards team, memory id, requestId and expectedRevision via DELETE body', async () => {
    await callSvc('svc:deleteTeamMemory', 'lab', 'mem-1', 'req-1', 3);
    expect(fake.calls).toEqual([
      ['/v1/teams/lab/memories/mem-1', 'DELETE', { requestId: 'req-1', expectedRevision: 3 }],
    ]);
  });

  it('rejects bad arguments and wrong senders, passes through service errors', async () => {
    for (const args of [
      ['bad/id', 'mem-1', 'req-1', 3],
      ['lab', 'bad/id', 'req-1', 3],
      ['lab', 'mem-1', 'bad/id', 3],
      ['lab', 'mem-1', 'req-1', 0],
      ['lab', 'mem-1', 'req-1', 2.5],
      ['lab', 'mem-1', 'req-1', '3'],
      ['lab', 'mem-1', 'req-1', undefined],
    ]) {
      await expect(callSvc('svc:deleteTeamMemory', ...args)).resolves.toEqual({ ok: false, code: 'INVALID' });
    }
    expect(fake.calls).toEqual([]);

    fake.client.request.mockRejectedValueOnce(Object.assign(new Error('NOT_FOUND'), { status: 404 }));
    await expect(callSvc('svc:deleteTeamMemory', 'lab', 'mem-1', 'req-2', 3)).resolves.toEqual({
      ok: false,
      code: 'NOT_FOUND',
      status: 404,
    });
    const handler = fake.handlers.get('svc:deleteTeamMemory')!;
    await expect(Promise.resolve(handler({}, 'lab', 'mem-1', 'req-3', 3))).resolves.toEqual({
      ok: false,
      code: 'FORBIDDEN',
    });
  });
});
