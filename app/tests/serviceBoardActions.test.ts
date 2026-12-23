// @vitest-environment node
// S79: svc:createTask / svc:setTaskStatus / svc:setTaskBlockedBy / svc:assignTask main-process
// handlers (sender check, argument validation, forward). Uses a fake LocalClient.
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { IpcMainInvokeEvent } from 'electron';
import type { ControlSettingsStore } from '../src/main/control/settingsStore';

type Handler = (event: unknown, ...args: unknown[]) => unknown;

const fake = vi.hoisted(() => {
  const calls: unknown[][] = [];
  const defaultRequest = async (...args: unknown[]) => {
    calls.push(args);
    return { id: 'e1', kind: 'collaborationChanged' };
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
const TASK_ID = '11111111-2222-4333-8444-555555555555';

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

describe('svc:createTask', () => {
  it('forwards channel, request id and fields to POST /v1/channels/{channel}/tasks', async () => {
    await expect(callSvc('svc:createTask', 'lab', 'req-1', '第一张', '说明', ['t1'], 'codex')).resolves.toEqual({
      ok: true,
      data: { id: 'e1', kind: 'collaborationChanged' },
    });
    expect(fake.calls).toEqual([
      ['/v1/channels/lab/tasks', 'POST', { requestId: 'req-1', title: '第一张', description: '说明', blockedBy: ['t1'], ownerId: 'codex' }],
    ]);
  });

  it('treats null/undefined optional fields as empty dependency list and null owner/description', async () => {
    await callSvc('svc:createTask', 'lab', 'req-2', '标题', null, null, null);
    expect(fake.calls).toEqual([
      ['/v1/channels/lab/tasks', 'POST', { requestId: 'req-2', title: '标题', description: null, blockedBy: [], ownerId: null }],
    ]);
  });

  it('rejects malformed arguments without touching the service', async () => {
    const bad: unknown[][] = [
      ['bad/channel', 'r', '标题', null, [], null],
      ['lab', '', '标题', null, [], null],
      ['lab', 'r', '', null, [], null],
      ['lab', 'r', '   ', null, [], null],
      ['lab', 'r', 'x'.repeat(201), null, [], null],
      ['lab', 'r', '坏\u0001标题', null, [], null],
      ['lab', 'r', 42, null, [], null],
      ['lab', 'r', '标题', 'x'.repeat(4001), [], null],
      ['lab', 'r', '标题', '带\u0000', [], null],
      ['lab', 'r', '标题', null, 'nope', null],
      ['lab', 'r', '标题', null, ['bad id'], null],
      ['lab', 'r', '标题', null, Array.from({ length: 51 }, (_, i) => 't' + i), null],
      ['lab', 'r', '标题', null, [], 'bad/owner'],
    ];
    for (const args of bad) {
      await expect(callSvc('svc:createTask', ...args)).resolves.toEqual({ ok: false, code: 'INVALID' });
    }
    expect(fake.calls).toEqual([]);
  });
});

describe('svc:setTaskStatus', () => {
  it('forwards one of the three statuses with expectedUpdatedAt', async () => {
    await callSvc('svc:setTaskStatus', TASK_ID, 'req-3', 'in_progress', 12);
    expect(fake.calls).toEqual([
      [`/v1/tasks/${TASK_ID}/status`, 'POST', { requestId: 'req-3', status: 'in_progress', expectedUpdatedAt: 12 }],
    ]);
  });

  it('rejects legacy/unknown statuses, bad ids and bad stamps', async () => {
    const bad: unknown[][] = [
      ['bad/id', 'r', 'pending', 0],
      [TASK_ID, 'bad/id', 'pending', 0],
      [TASK_ID, 'r', 'done', 0],
      [TASK_ID, 'r', 'completed ', 0],
      [TASK_ID, 'r', 'pending', -1],
      [TASK_ID, 'r', 'pending', 1.5],
      [TASK_ID, 'r', 'pending', '0'],
      [TASK_ID, 'r', 'pending', undefined],
    ];
    for (const args of bad) {
      await expect(callSvc('svc:setTaskStatus', ...args)).resolves.toEqual({ ok: false, code: 'INVALID' });
    }
    expect(fake.calls).toEqual([]);
  });

  it('passes through service errors such as 409 stale revision', async () => {
    fake.client!.request.mockRejectedValueOnce(Object.assign(new Error('REVISION_CONFLICT'), { status: 409 }));
    await expect(callSvc('svc:setTaskStatus', TASK_ID, 'req-4', 'completed', 5)).resolves.toEqual({
      ok: false,
      code: 'REVISION_CONFLICT',
      status: 409,
    });
  });
});

describe('svc:setTaskBlockedBy', () => {
  it('forwards the dependency list and stamp', async () => {
    await callSvc('svc:setTaskBlockedBy', TASK_ID, 'req-5', ['t1', 't2'], 7);
    expect(fake.calls).toEqual([
      [`/v1/tasks/${TASK_ID}/blocked-by`, 'POST', { requestId: 'req-5', blockedBy: ['t1', 't2'], expectedUpdatedAt: 7 }],
    ]);
  });

  it('accepts an empty list but rejects more than 50 entries or bad shapes', async () => {
    await callSvc('svc:setTaskBlockedBy', TASK_ID, 'req-6', [], 0);
    expect(fake.calls).toEqual([[`/v1/tasks/${TASK_ID}/blocked-by`, 'POST', { requestId: 'req-6', blockedBy: [], expectedUpdatedAt: 0 }]]);
    fake.calls.length = 0;
    const bad: unknown[][] = [
      [TASK_ID, 'r', ['a b'], 0],
      [TASK_ID, 'r', Array.from({ length: 51 }, (_, i) => 't' + i), 0],
      [TASK_ID, 'r', 't1', 0],
      [TASK_ID, 'r', [1], 0],
      [TASK_ID, 'r', [], -5],
      ['bad/id', 'r', [], 0],
    ];
    for (const args of bad) {
      await expect(callSvc('svc:setTaskBlockedBy', ...args)).resolves.toEqual({ ok: false, code: 'INVALID' });
    }
    expect(fake.calls).toEqual([]);
  });
});

describe('svc:assignTask', () => {
  it('forwards a partner id or null with the stamp', async () => {
    await callSvc('svc:assignTask', TASK_ID, 'req-7', 'codex', 9);
    await callSvc('svc:assignTask', TASK_ID, 'req-8', null, 10);
    expect(fake.calls).toEqual([
      [`/v1/tasks/${TASK_ID}/assign`, 'POST', { requestId: 'req-7', partnerId: 'codex', expectedUpdatedAt: 9 }],
      [`/v1/tasks/${TASK_ID}/assign`, 'POST', { requestId: 'req-8', partnerId: null, expectedUpdatedAt: 10 }],
    ]);
  });

  it('rejects malformed partner ids and stamps', async () => {
    const bad: unknown[][] = [
      [TASK_ID, 'r', '', 0],
      [TASK_ID, 'r', 'bad/partner', 0],
      [TASK_ID, 'r', 3, 0],
      [TASK_ID, 'r', undefined, 0],
      [TASK_ID, 'r', 'codex', -1],
      ['bad/id', 'r', 'codex', 0],
    ];
    for (const args of bad) {
      await expect(callSvc('svc:assignTask', ...args)).resolves.toEqual({ ok: false, code: 'INVALID' });
    }
    expect(fake.calls).toEqual([]);
  });
});

it('forwards desktop-only versioned delete and sibling order changes', async () => {
  await callSvc('svc:deleteTask', TASK_ID, 'req-del', 8);
  await callSvc('svc:reorderTask', TASK_ID, 'req-pos', null, 9);
  expect(fake.calls).toEqual([
    [`/v1/tasks/${TASK_ID}/delete`, 'POST', { requestId: 'req-del', expectedUpdatedAt: 8 }],
    [`/v1/tasks/${TASK_ID}/reorder`, 'POST', { requestId: 'req-pos', beforeId: null, expectedUpdatedAt: 9 }],
  ]);
  await expect(callSvc('svc:deleteTask', TASK_ID, 'r', -1)).resolves.toEqual({ ok: false, code: 'INVALID' });
  await expect(callSvc('svc:reorderTask', TASK_ID, 'r', 'bad/id', 9)).resolves.toEqual({ ok: false, code: 'INVALID' });
});

describe('board action sender checks', () => {
  it('rejects calls from a window other than the main window', async () => {
    for (const [channel, args] of [
      ['svc:createTask', ['lab', 'r', '标题', null, [], null]],
      ['svc:setTaskStatus', [TASK_ID, 'r', 'pending', 0]],
      ['svc:setTaskBlockedBy', [TASK_ID, 'r', [], 0]],
      ['svc:assignTask', [TASK_ID, 'r', null, 0]],
      ['svc:deleteTask', [TASK_ID, 'r', 0]],
      ['svc:reorderTask', [TASK_ID, 'r', null, 0]],
    ] as const) {
      const handler = fake.handlers.get(channel)!;
      await expect(Promise.resolve(handler({}, ...args))).resolves.toEqual({ ok: false, code: 'FORBIDDEN' });
    }
    expect(fake.calls).toEqual([]);
  });
});
