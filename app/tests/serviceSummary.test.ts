// @vitest-environment node
// S93: svc:requestSummary / svc:markSummaryRead main-process handlers (sender check,
// argument validation, forward). Uses a fake LocalClient so nothing touches disk.
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { IpcMainInvokeEvent } from 'electron';
import type { ControlSettingsStore } from '../src/main/control/settingsStore';

type Handler = (event: unknown, ...args: unknown[]) => unknown;

const fake = vi.hoisted(() => {
  const calls: unknown[][] = [];
  const defaultRequest = async (...args: unknown[]) => {
    calls.push(args);
    return { id: 'e1', seq: 4, kind: 'collaborationChanged', channelId: 'c1', requestId: 'r1' };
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
const CHANNEL = '11111111-2222-4333-8444-555555555555';
const REQUEST = '22222222-3333-4444-8555-666666666666';
const PARTNER = 'codex';
const ROUND = '33333333-4444-4555-8666-777777777777';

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

function requestSummary(...args: unknown[]): Promise<unknown> {
  const handler = fake.handlers.get('svc:requestSummary');
  expect(handler).toBeDefined();
  return Promise.resolve(handler!(win as unknown as IpcMainInvokeEvent, ...args)) as Promise<unknown>;
}

function markSummaryRead(...args: unknown[]): Promise<unknown> {
  const handler = fake.handlers.get('svc:markSummaryRead');
  expect(handler).toBeDefined();
  return Promise.resolve(handler!(win as unknown as IpcMainInvokeEvent, ...args)) as Promise<unknown>;
}

beforeAll(async () => {
  await loadService();
});
beforeEach(() => {
  fake.reset();
});

describe('svc:requestSummary', () => {
  it('forwards a valid request to POST /v1/channels/{channel}/summaries without redo', async () => {
    await expect(requestSummary(CHANNEL, REQUEST, PARTNER)).resolves.toEqual({
      ok: true,
      data: { id: 'e1', seq: 4, kind: 'collaborationChanged', channelId: 'c1', requestId: 'r1' },
    });
    expect(fake.calls).toEqual([
      ['/v1/channels/' + CHANNEL + '/summaries', 'POST', { requestId: REQUEST, partnerId: PARTNER }],
    ]);
  });

  it('includes redo:true only when asked (null/undefined/false omit it)', async () => {
    await requestSummary(CHANNEL, REQUEST, PARTNER, true);
    await requestSummary(CHANNEL, REQUEST, PARTNER, false);
    await requestSummary(CHANNEL, REQUEST, PARTNER, null);
    expect(fake.calls).toEqual([
      ['/v1/channels/' + CHANNEL + '/summaries', 'POST', { requestId: REQUEST, partnerId: PARTNER, redo: true }],
      ['/v1/channels/' + CHANNEL + '/summaries', 'POST', { requestId: REQUEST, partnerId: PARTNER }],
      ['/v1/channels/' + CHANNEL + '/summaries', 'POST', { requestId: REQUEST, partnerId: PARTNER }],
    ]);
  });

  it('rejects malformed ids, partner ids and redo values without touching the service', async () => {
    for (const bad of [
      [undefined, REQUEST, PARTNER],
      [CHANNEL, undefined, PARTNER],
      [CHANNEL, REQUEST, undefined],
      ['', REQUEST, PARTNER],
      [CHANNEL, '', PARTNER],
      [CHANNEL, REQUEST, ''],
      ['../x', REQUEST, PARTNER],
      [CHANNEL, 'a/b', PARTNER],
      [CHANNEL, REQUEST, 'bad partner'],
      [CHANNEL, REQUEST, PARTNER, 'yes'],
      [CHANNEL, REQUEST, PARTNER, 1],
      [42, REQUEST, PARTNER],
    ]) {
      await expect(requestSummary(...bad)).resolves.toEqual({ ok: false, code: 'INVALID' });
    }
    expect(fake.calls).toEqual([]);
  });

  it('rejects calls from a window other than the main window', async () => {
    const handler = fake.handlers.get('svc:requestSummary')!;
    await expect(Promise.resolve(handler({}, CHANNEL, REQUEST, PARTNER))).resolves.toEqual({
      ok: false,
      code: 'FORBIDDEN',
    });
    expect(fake.calls).toEqual([]);
  });

  it('passes through service error codes and status (SUMMARY_BUSY / NOTHING_TO_SUMMARIZE)', async () => {
    fake.client.request.mockRejectedValueOnce(Object.assign(new Error('SUMMARY_BUSY'), { status: 409 }));
    await expect(requestSummary(CHANNEL, REQUEST, PARTNER)).resolves.toEqual({
      ok: false,
      code: 'SUMMARY_BUSY',
      status: 409,
    });
    fake.client.request.mockRejectedValueOnce(Object.assign(new Error('NOTHING_TO_SUMMARIZE'), { status: 409 }));
    await expect(requestSummary(CHANNEL, REQUEST, PARTNER)).resolves.toEqual({
      ok: false,
      code: 'NOTHING_TO_SUMMARIZE',
      status: 409,
    });
  });
});

describe('svc:markSummaryRead', () => {
  it('forwards a valid request to POST /v1/channels/{channel}/summaries/{round}/read', async () => {
    await expect(markSummaryRead(CHANNEL, ROUND, REQUEST)).resolves.toEqual({
      ok: true,
      data: { id: 'e1', seq: 4, kind: 'collaborationChanged', channelId: 'c1', requestId: 'r1' },
    });
    expect(fake.calls).toEqual([
      ['/v1/channels/' + CHANNEL + '/summaries/' + ROUND + '/read', 'POST', { requestId: REQUEST }],
    ]);
  });

  it('rejects malformed ids and missing arguments without touching the service', async () => {
    for (const bad of [
      [undefined, ROUND, REQUEST],
      [CHANNEL, undefined, REQUEST],
      [CHANNEL, ROUND, undefined],
      ['', ROUND, REQUEST],
      [CHANNEL, '', REQUEST],
      [CHANNEL, ROUND, ''],
      ['../x', ROUND, REQUEST],
      [CHANNEL, 'a/b', REQUEST],
      [CHANNEL, ROUND, 'bad id'],
    ]) {
      await expect(markSummaryRead(...bad)).resolves.toEqual({ ok: false, code: 'INVALID' });
    }
    expect(fake.calls).toEqual([]);
  });

  it('rejects calls from a window other than the main window', async () => {
    const handler = fake.handlers.get('svc:markSummaryRead')!;
    await expect(Promise.resolve(handler({}, CHANNEL, ROUND, REQUEST))).resolves.toEqual({
      ok: false,
      code: 'FORBIDDEN',
    });
    expect(fake.calls).toEqual([]);
  });

  it('passes through NOT_FOUND for an unknown round', async () => {
    fake.client.request.mockRejectedValueOnce(Object.assign(new Error('NOT_FOUND'), { status: 404 }));
    await expect(markSummaryRead(CHANNEL, ROUND, REQUEST)).resolves.toEqual({
      ok: false,
      code: 'NOT_FOUND',
      status: 404,
    });
  });
});
