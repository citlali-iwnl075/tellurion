// @vitest-environment node
// S87: retrying svc:send with the same requestId and attachment tokens must send the same
// uploaded attachment ids (the service fingerprints the whole SendMessage per requestId), and
// fresh ids when the requestId or payload changes.
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { IpcMainInvokeEvent } from 'electron';
import type { ControlSettingsStore } from '../src/main/control/settingsStore';

type Handler = (event: unknown, ...args: unknown[]) => unknown;

const fake = vi.hoisted(() => {
  const calls: unknown[][] = [];
  const blobs: unknown[][] = [];
  const client = {
    request: vi.fn(),
    uploadBlob: vi.fn(),
    subscribe: vi.fn(),
    stop: vi.fn(),
  };
  const startLocal = vi.fn(async () => client);
  const handlers = new Map<string, Handler>();
  const controller = {
    peek: vi.fn(),
    take: vi.fn(),
  };
  const reset = () => {
    calls.length = 0;
    blobs.length = 0;
    client.request.mockReset();
    client.uploadBlob.mockReset();
    controller.peek.mockReset();
    controller.take.mockReset();
    const pending = [
      { meta: { name: 'a.txt', mime: 'text/plain', size: 3, sha256: 'h1', kind: 'file' }, excerpt: { text: 'abc', chars: 3 }, bytes: new Uint8Array([1, 2, 3]) },
      { meta: { name: 'b.txt', mime: 'text/plain', size: 4, sha256: 'h2', kind: 'file' }, excerpt: { text: 'defg', chars: 4 }, bytes: new Uint8Array([4, 5, 6, 7]) },
    ];
    controller.peek.mockImplementation((tokens: string[]) => ({
      ok: true,
      data: pending.slice(0, Math.min(tokens.length, pending.length)),
    }));
    client.uploadBlob.mockImplementation(async (...args: unknown[]) => {
      blobs.push(args);
      return { ok: true };
    });
  };
  return { calls, blobs, client, startLocal, handlers, controller, reset };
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
vi.mock('../src/main/attachments/attachmentIpc', () => ({
  getAttachmentController: () => fake.controller,
}));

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

let uploadSeq = 0;

/** Routes uploads to att-1, att-2, … and message POSTs to `message`. */
function install(message: (body: unknown) => unknown): void {
  fake.client.request.mockImplementation(async (...args: unknown[]) => {
    const [path, method, body] = args;
    fake.calls.push(args);
    if (path === '/v1/attachments' && method === 'POST') {
      uploadSeq += 1;
      return { id: `att-${uploadSeq}` };
    }
    if (path === '/v1/channels/general/messages' && method === 'POST') return message(body);
    throw Error('unexpected request ' + String(path));
  });
}

function send(requestId: string, text: string, tokens: string[]): Promise<unknown> {
  return callSvc('svc:send', 'general', requestId, text, null, undefined, undefined, tokens);
}

const messagePosts = () =>
  fake.calls.filter((c) => c[0] === '/v1/channels/general/messages').map((c) => (c[2] as { attachments?: string[] }).attachments);
const uploadPosts = () => fake.calls.filter((c) => c[0] === '/v1/attachments' && c[1] === 'POST');
const transportFailure = () => Promise.reject(new TypeError('fetch failed'));
const answer = (seq: number) => ({ seq, kind: 'messageCreated', message: { id: `m-${seq}` } });

beforeAll(async () => {
  await loadService();
});
beforeEach(() => {
  uploadSeq = 0;
  fake.reset();
});

describe('svc:send retry with attachments', () => {
  it('checks the original desktop receipt with GET and consumes recovered upload tokens once', async () => {
    install(transportFailure);
    await expect(send('receipt-391', 'hello', ['tok-1'])).resolves.toEqual({ ok: false, code: 'NETWORK' });
    expect(fake.controller.take).not.toHaveBeenCalled();
    const get = vi.fn(async () => answer(7));
    fake.client.request.mockImplementation(get);
    await expect(callSvc('svc:sentMessage', 'general', '../bad')).resolves.toMatchObject({ ok: false });
    expect(get).not.toHaveBeenCalled();
    await expect(callSvc('svc:sentMessage', 'general', 'receipt-391')).resolves.toEqual({ ok: true, data: answer(7) });
    await callSvc('svc:sentMessage', 'general', 'receipt-391');
    expect(get).toHaveBeenCalledWith('/v1/channels/general/messages/by-request/receipt-391');
    expect(fake.controller.take).toHaveBeenCalledExactlyOnceWith(['tok-1']);
    expect(messagePosts()).toHaveLength(1);
  });

  it('reuses the uploaded ids across transport retries of the same requestId and takes the tokens once', async () => {
    let attempt = 0;
    install(() => {
      attempt += 1;
      return attempt < 3 ? transportFailure() : answer(7);
    });
    const tokens = ['tok-1', 'tok-2'];
    // S257: transport failures now come back as the fixed code NETWORK (not the raw message).
    await expect(send('send-retry-1', 'hello', tokens)).resolves.toEqual({ ok: false, code: 'NETWORK' });
    await expect(send('send-retry-1', 'hello', tokens)).resolves.toEqual({ ok: false, code: 'NETWORK' });
    await expect(send('send-retry-1', 'hello', tokens)).resolves.toEqual({ ok: true, data: answer(7) });
    // Two attachment uploads total (not six), and every message POST carries the same ids.
    expect(uploadPosts()).toHaveLength(2);
    expect(fake.blobs).toHaveLength(2);
    expect(messagePosts()).toEqual([
      ['att-1', 'att-2'],
      ['att-1', 'att-2'],
      ['att-1', 'att-2'],
    ]);
    expect(fake.controller.take).toHaveBeenCalledTimes(1);
    expect(fake.controller.take).toHaveBeenCalledWith(tokens);
  });

  it('uploads fresh ids for a different requestId', async () => {
    install(() => transportFailure());
    await send('send-retry-2a', 'hello', ['tok-1', 'tok-2']);
    install(() => answer(8));
    await expect(send('send-retry-2b', 'hello', ['tok-1', 'tok-2'])).resolves.toEqual({ ok: true, data: answer(8) });
    expect(uploadPosts()).toHaveLength(4);
    expect(messagePosts()).toEqual([
      ['att-1', 'att-2'],
      ['att-3', 'att-4'],
    ]);
  });

  it('uploads fresh ids when the payload changes under the same requestId', async () => {
    install(() => transportFailure());
    await send('send-retry-3', 'hello', ['tok-1', 'tok-2']);
    install(() => answer(9));
    await expect(send('send-retry-3', 'hello changed', ['tok-1', 'tok-2'])).resolves.toEqual({ ok: true, data: answer(9) });
    expect(uploadPosts()).toHaveLength(4);
    expect(messagePosts()).toEqual([
      ['att-1', 'att-2'],
      ['att-3', 'att-4'],
    ]);
  });

  it('forgets the cached ids after a definite refusal from the service', async () => {
    install(() => Promise.reject(Object.assign(new Error('REQUEST_ID_REUSED'), { status: 409 })));
    await expect(send('send-retry-4', 'hello', ['tok-1', 'tok-2'])).resolves.toEqual({
      ok: false,
      code: 'REQUEST_ID_REUSED',
      status: 409,
    });
    expect(fake.controller.take).not.toHaveBeenCalled();
    install(() => answer(10));
    await expect(send('send-retry-4', 'hello', ['tok-1', 'tok-2'])).resolves.toEqual({ ok: true, data: answer(10) });
    expect(messagePosts()).toEqual([
      ['att-1', 'att-2'],
      ['att-3', 'att-4'],
    ]);
  });

  it('keeps at most 16 remembered sends', async () => {
    install(() => transportFailure());
    for (let i = 0; i < 17; i += 1) await send(`send-retry-5-${i}`, 'hello', ['tok-1']);
    install(() => answer(11));
    await expect(send('send-retry-5-0', 'hello', ['tok-1'])).resolves.toEqual({ ok: true, data: answer(11) });
    // The oldest entry was evicted, so this retry uploads again instead of reusing att-1.
    expect(messagePosts().at(-1)).toEqual(['att-18']);
  });

  it('does not upload or peek for a plain send without tokens', async () => {
    install(() => answer(12));
    await expect(send('send-retry-6', 'hello', [])).resolves.toEqual({ ok: true, data: answer(12) });
    expect(uploadPosts()).toHaveLength(0);
    expect(fake.client.uploadBlob).not.toHaveBeenCalled();
    expect(fake.controller.peek).not.toHaveBeenCalled();
    expect(fake.controller.take).not.toHaveBeenCalled();
  });
});
