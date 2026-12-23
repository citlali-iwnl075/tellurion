// @vitest-environment node
// S245: svc:answer main-process handler — optional `choice` for a task_change proposal.
// Only undefined (legacy answer), 'approve' and 'reject' are accepted; anything else is INVALID
// and never leaves main. Without a choice the request body is exactly the legacy { requestId, reply }.
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { IpcMainInvokeEvent } from 'electron';
import type { ControlSettingsStore } from '../src/main/control/settingsStore';

type Handler = (event: unknown, ...args: unknown[]) => unknown;

const fake = vi.hoisted(() => {
  const calls: unknown[][] = [];
  const defaultRequest = async (...args: unknown[]) => {
    calls.push(args);
    return { seq: 1, questions: [], board: [], submissions: [], cards: [], approvals: [], summaries: [], unreadSummaries: 0 };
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

describe('svc:answer choice (S245)', () => {
  it('forwards a valid approve choice in the request body', async () => {
    await expect(callSvc('svc:answer', 'q-1', 'r-1', null, 'approve')).resolves.toMatchObject({ ok: true });
    expect(fake.calls).toEqual([['/v1/questions/q-1/answer', 'POST', { requestId: 'r-1', reply: null, choice: 'approve' }]]);
  });

  it('forwards a valid reject choice in the request body', async () => {
    await expect(callSvc('svc:answer', 'q-2', 'r-2', null, 'reject')).resolves.toMatchObject({ ok: true });
    expect(fake.calls).toEqual([['/v1/questions/q-2/answer', 'POST', { requestId: 'r-2', reply: null, choice: 'reject' }]]);
  });

  it('allows a choice together with a text reply', async () => {
    await expect(callSvc('svc:answer', 'q-3', 'r-3', '改得好', 'approve')).resolves.toMatchObject({ ok: true });
    expect(fake.calls).toEqual([
      ['/v1/questions/q-3/answer', 'POST', { requestId: 'r-3', reply: '改得好', choice: 'approve' }],
    ]);
  });

  it.each([
    ['unknown string', 'yes'],
    ['wrong case', 'APPROVE'],
    ['empty string', ''],
    ['number', 1],
    ['boolean', true],
    ['null', null],
    ['object', { choice: 'approve' }],
  ])('rejects an invalid choice (%s) with INVALID and sends nothing', async (_name, bad) => {
    await expect(callSvc('svc:answer', 'q-4', 'r-4', null, bad)).resolves.toEqual({ ok: false, code: 'INVALID' });
    expect(fake.calls).toEqual([]);
  });

  it('keeps the legacy 3-argument call working, with no choice key in the body', async () => {
    await expect(callSvc('svc:answer', 'q-5', 'r-5', '收到')).resolves.toMatchObject({ ok: true });
    expect(fake.calls).toEqual([['/v1/questions/q-5/answer', 'POST', { requestId: 'r-5', reply: '收到' }]]);
    expect('choice' in (fake.calls[0][2] as object)).toBe(false);
  });

  it('keeps the legacy null-reply (dismiss) call working', async () => {
    await expect(callSvc('svc:answer', 'q-6', 'r-6', null)).resolves.toMatchObject({ ok: true });
    expect(fake.calls).toEqual([['/v1/questions/q-6/answer', 'POST', { requestId: 'r-6', reply: null }]]);
  });

  it('still rejects a bad reply / bad ids', async () => {
    await expect(callSvc('svc:answer', 'q-7', 'r-7', '   ', 'approve')).resolves.toEqual({ ok: false, code: 'INVALID' });
    await expect(callSvc('svc:answer', 'bad id!', 'r-7', null, 'approve')).resolves.toEqual({ ok: false, code: 'INVALID' });
    await expect(callSvc('svc:answer', 'q-7', 'bad id!', null, 'approve')).resolves.toEqual({ ok: false, code: 'INVALID' });
    expect(fake.calls).toEqual([]);
  });
});
