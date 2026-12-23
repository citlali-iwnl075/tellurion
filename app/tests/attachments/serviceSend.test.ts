// @vitest-environment node
// S67: svc:send main-process upload pipeline (attachment tokens -> metadata POST -> blob PUT -> send).
// Uses a fake LocalClient and a fake attachment controller so nothing touches the network or the disk.
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { IpcMainInvokeEvent } from 'electron';
import type { AttachmentIpcController, PendingAttachment } from '../../src/main/attachments/attachmentIpc';
import type { ControlSettingsStore } from '../../src/main/control/settingsStore';

type Handler = (event: unknown, ...args: unknown[]) => unknown;
type Call = { kind: 'request' | 'blob'; args: unknown[] };

const fake = vi.hoisted(() => {
  const calls: Call[] = [];
  let nextId = 0;
  const defaultRequest = async (...args: unknown[]) => {
    calls.push({ kind: 'request', args });
    if (args[0] === '/v1/attachments') {
      nextId += 1;
      return { id: `att_${nextId}` };
    }
    return { seq: 1, kind: 'event' };
  };
  const defaultUpload = async (...args: unknown[]) => {
    calls.push({ kind: 'blob', args });
    return { id: 'ignored' };
  };
  const client = {
    request: vi.fn(defaultRequest),
    uploadBlob: vi.fn(defaultUpload),
    subscribe: vi.fn(),
    stop: vi.fn(),
  };
  const startLocal = vi.fn(async () => client);
  const state: { controller: Partial<AttachmentIpcController> | null } = { controller: null };
  const getAttachmentController = vi.fn(() => state.controller);
  const handlers = new Map<string, Handler>();
  const reset = () => {
    calls.length = 0;
    nextId = 0;
    // Restore the default (successful) behaviour overwritten by mockImplementation in a test.
    client.request.mockReset();
    client.request.mockImplementation(defaultRequest);
    client.uploadBlob.mockReset();
    client.uploadBlob.mockImplementation(defaultUpload);
  };
  return { calls, client, startLocal, state, getAttachmentController, handlers, reset };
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

vi.mock('../../src/main/ipcGuard', () => ({
  senderIs: (event: unknown, win: unknown) => win !== null && win !== undefined && event === win,
}));
vi.mock('../../src/main/control/desktopRun', () => ({
  createDesktopRun: () => ({ stop: () => false, begin: () => undefined, send: vi.fn() }),
}));
vi.mock('../../src/main/control/nativeDesktop', () => ({ nativeDesktop: () => ({}) }));
vi.mock('../../src/main/providers', () => ({
  bindPartnerRegistry: vi.fn(),
  dispatchEnabled: () => false,
  providerStore: () => ({ providers: {} }),
  refreshPartnerKeys: vi.fn(),
}));
vi.mock('../../src/main/petAsks', () => ({
  countAsks: () => 0,
  createPulse: () => ({ schedule: vi.fn(), stop: vi.fn() }),
  readRunning: () => [],
}));
vi.mock('../../src/main/pet', () => ({ petWindow: () => null }));
vi.mock('../../src/main/remoteCapture', () => ({ remoteCaptureCleanup: () => true }));
// Its first (empty) list would race with this file's one-shot replies.
vi.mock('../../src/main/duty/dailyQuotaHoldSync', () => ({ createDailyQuotaHoldSync: () => ({ connect() {}, disconnect() {}, dispose() {} }) }));
vi.mock('../../src/main/skills/skillStore', () => ({ createSkillStore: vi.fn() }));
vi.mock('../../src/main/knowledge/rootsStore', () => ({ createKnowledgeRoots: vi.fn() }));
vi.mock('../../src/main/toolDelivery', () => ({ createToolDelivery: vi.fn() }));
vi.mock('../../../protocol/local.mjs', () => ({ startLocal: fake.startLocal }));
vi.mock('../../src/main/attachments/attachmentIpc', () => ({ getAttachmentController: fake.getAttachmentController }));

const win = { webContents: { send: vi.fn() }, isDestroyed: () => false };

function pending(over: {
  token: string;
  name: string;
  ext: string;
  kind: PendingAttachment['meta']['kind'];
  mime: string;
  sha256: string;
  bytes: Buffer;
  text: string | null;
  chars: number;
  truncated?: boolean;
}): PendingAttachment {
  return {
    token: over.token,
    meta: { name: over.name, ext: over.ext, size: over.bytes.length, kind: over.kind, sha256: over.sha256, mime: over.mime },
    bytes: over.bytes,
    excerpt: { text: over.text, truncated: over.truncated ?? false, chars: over.chars },
  };
}

const bytesA = Buffer.from('hello world', 'utf8');
const bytesB = Buffer.from([0x89, 0x50, 0x4e, 0x47]);
const bytesC = Buffer.from('PK\x03\x04docx', 'utf8');

const A = pending({ token: 'tok_a', name: 'notes.txt', ext: 'txt', kind: 'text', mime: 'text/plain', sha256: 'a'.repeat(64), bytes: bytesA, text: 'hello world', chars: 11 });
const B = pending({ token: 'tok_b', name: 'photo.png', ext: 'png', kind: 'image', mime: 'image/png', sha256: 'b'.repeat(64), bytes: bytesB, text: null, chars: 0 });
const C = pending({ token: 'tok_c', name: 'report.docx', ext: 'docx', kind: 'office', mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', sha256: 'c'.repeat(64), bytes: bytesC, text: 'Report body', chars: 500, truncated: true });

function metaOf(a: PendingAttachment): Record<string, unknown> {
  return a.meta.kind === 'image'
    ? { name: a.meta.name, mime: a.meta.mime, bytes: a.meta.size, sha256: a.meta.sha256 }
    : { name: a.meta.name, mime: a.meta.mime, bytes: a.meta.size, sha256: a.meta.sha256, textExcerpt: a.excerpt.text, excerptChars: a.excerpt.chars };
}

let registered = false;
async function loadService() {
  const service = await import('../../src/main/service');
  if (!registered) {
    service.registerServiceIpc(() => win as never, {} as ControlSettingsStore);
    await service.startService();
    registered = true;
  }
  return service;
}

function send(...args: unknown[]): Promise<unknown> {
  const handler = fake.handlers.get('svc:send');
  expect(handler).toBeDefined();
  return Promise.resolve(handler!(win as unknown as IpcMainInvokeEvent, ...args)) as Promise<unknown>;
}

type Outcome = { ok: true; data: PendingAttachment[] } | { ok: false; code: string };

function fakeController(outcome: Outcome, takeOutcome?: Outcome) {
  const peek = vi.fn((_tokens: readonly string[]): Outcome => outcome);
  const take = vi.fn((_tokens: readonly string[]): Outcome => takeOutcome ?? outcome);
  fake.state.controller = {
    peek: peek as unknown as AttachmentIpcController['peek'],
    take: take as unknown as AttachmentIpcController['take'],
    stats: () => ({ count: 0, bytes: 0 }),
    dispose: () => undefined,
  };
  return { peek, take };
}

/** A stateful stand-in for the pending stash: peek reads, take removes, unknown tokens fail. */
function fakeStash(items: PendingAttachment[]) {
  const stash = new Map(items.map((item) => [item.token, item] as const));
  const { peek, take } = fakeController({ ok: true, data: [] });
  const lookup = (tokens: readonly string[]): Outcome => {
    const found: PendingAttachment[] = [];
    for (const token of tokens) {
      const item = stash.get(token);
      if (!item) return { ok: false, code: 'UNKNOWN_TOKEN' };
      found.push(item);
    }
    return { ok: true, data: found };
  };
  peek.mockImplementation((tokens: readonly string[]) => lookup(tokens));
  take.mockImplementation((tokens: readonly string[]) => {
    const res = lookup(tokens);
    if (res.ok) for (const token of tokens) stash.delete(token);
    return res;
  });
  return { peek, take, has: (token: string) => stash.has(token), size: () => stash.size };
}

beforeAll(async () => {
  const service = await loadService();
  expect(service.serviceClient()).toBe(fake.client);
});

beforeEach(() => {
  fake.reset();
  fake.client.request.mockClear();
  fake.client.uploadBlob.mockClear();
  fake.getAttachmentController.mockClear();
  fake.state.controller = null;
});

describe('svc:send attachment upload pipeline', () => {
  it('uploads each attachment metadata then blob, in token order, then sends with the created ids', async () => {
    const { peek, take } = fakeController({ ok: true, data: [A, B, C] });
    const res = await send('ch_1', 'req_1', 'hello', null, null, null, ['tok_a', 'tok_b', 'tok_c']);

    expect(res).toEqual({ ok: true, data: { seq: 1, kind: 'event' } });
    expect(peek).toHaveBeenCalledTimes(1);
    expect(peek).toHaveBeenCalledWith(['tok_a', 'tok_b', 'tok_c']);
    expect(take).toHaveBeenCalledTimes(1);
    expect(take).toHaveBeenCalledWith(['tok_a', 'tok_b', 'tok_c']);
    // peek happens before any network call; take happens after the message POST.
    expect(peek.mock.invocationCallOrder[0]).toBeLessThan(fake.client.request.mock.invocationCallOrder[0]);
    expect(fake.client.request).toHaveBeenCalledTimes(4);
    expect(take.mock.invocationCallOrder[0]).toBeGreaterThan(fake.client.request.mock.invocationCallOrder[3]);
    expect(fake.calls).toEqual([
      { kind: 'request', args: ['/v1/attachments', 'POST', metaOf(A)] },
      { kind: 'blob', args: ['/v1/attachments/att_1/blob', bytesA] },
      { kind: 'request', args: ['/v1/attachments', 'POST', metaOf(B)] },
      { kind: 'blob', args: ['/v1/attachments/att_2/blob', bytesB] },
      { kind: 'request', args: ['/v1/attachments', 'POST', metaOf(C)] },
      { kind: 'blob', args: ['/v1/attachments/att_3/blob', bytesC] },
      {
        kind: 'request',
        args: [
          '/v1/channels/ch_1/messages',
          'POST',
          { requestId: 'req_1', text: 'hello', draftRevision: null, attachments: ['att_1', 'att_2', 'att_3'] },
        ],
      },
    ]);

    // The image metadata carries no excerpt fields at all (not even null/0).
    const imageMeta = fake.calls[2].args[2] as Record<string, unknown>;
    expect(Object.keys(imageMeta).sort()).toEqual(['bytes', 'mime', 'name', 'sha256']);
    expect(imageMeta).toEqual({ name: 'photo.png', mime: 'image/png', bytes: bytesB.length, sha256: 'b'.repeat(64) });

    // Text/office metadata carries the excerpt and its full character count.
    const textMeta = fake.calls[0].args[2] as Record<string, unknown>;
    expect(Object.keys(textMeta).sort()).toEqual(['bytes', 'excerptChars', 'mime', 'name', 'sha256', 'textExcerpt']);
    expect(textMeta).toEqual({ name: 'notes.txt', mime: 'text/plain', bytes: bytesA.length, sha256: 'a'.repeat(64), textExcerpt: 'hello world', excerptChars: 11 });
    const officeMeta = fake.calls[4].args[2] as Record<string, unknown>;
    expect(officeMeta).toEqual({
      name: 'report.docx',
      mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      bytes: bytesC.length,
      sha256: 'c'.repeat(64),
      textExcerpt: 'Report body',
      excerptChars: 500,
    });

    // The blob PUT goes to the id the metadata POST returned, with the exact bytes buffer of the pending entry.
    expect(fake.calls[1].args[1]).toBe(bytesA);
    expect(fake.calls[3].args[1]).toBe(bytesB);
    expect(fake.calls[5].args[1]).toBe(bytesC);
  });

  it('keeps recipientIds and replyToId and appends attachments on the send body', async () => {
    fakeController({ ok: true, data: [A] });
    const res = await send('ch_9', 'req_9', 'yo', 4, ['p1', 'p2'], 'm7', ['tok_a']);
    expect(res).toEqual({ ok: true, data: { seq: 1, kind: 'event' } });
    expect(fake.calls[2]).toEqual({
      kind: 'request',
      args: [
        '/v1/channels/ch_9/messages',
        'POST',
        { requestId: 'req_9', text: 'yo', draftRevision: 4, recipientIds: ['p1', 'p2'], replyToId: 'm7', attachments: ['att_1'] },
      ],
    });
  });

  it('accepts the maximum of five unique tokens', async () => {
    const five = ['t1', 't2', 't3', 't4', 't5'];
    const items = five.map((token, i) =>
      pending({ token, name: `f${i}.txt`, ext: 'txt', kind: 'text', mime: 'text/plain', sha256: String(i).repeat(64), bytes: Buffer.from(`b${i}`), text: `t${i}`, chars: 2 }),
    );
    const { peek, take } = fakeController({ ok: true, data: items });
    const res = await send('ch_1', 'req_1', 'five', null, null, null, five);
    expect(res).toEqual({ ok: true, data: { seq: 1, kind: 'event' } });
    expect(peek).toHaveBeenCalledWith(five);
    expect(take).toHaveBeenCalledWith(five);
    const last = fake.calls[fake.calls.length - 1];
    expect(last.kind).toBe('request');
    expect((last.args[2] as { attachments: string[] }).attachments).toEqual(['att_1', 'att_2', 'att_3', 'att_4', 'att_5']);
  });
});

describe('svc:send attachment failures use one fixed code and leak nothing', () => {
  it('returns UPLOAD_FAILED when there is no attachment controller', async () => {
    fake.state.controller = null;
    const res = await send('ch_1', 'req_1', 'hello', null, null, null, ['tok_a']);
    expect(res).toEqual({ ok: false, code: 'UPLOAD_FAILED' });
    expect(fake.calls).toEqual([]);
  });

  it('returns UPLOAD_FAILED (not the peek code) when peek refuses the tokens', async () => {
    const { peek, take } = fakeController({ ok: false, code: 'UNKNOWN_TOKEN' });
    const res = await send('ch_1', 'req_1', 'hello', null, null, null, ['tok_a', 'tok_b']);
    expect(res).toEqual({ ok: false, code: 'UPLOAD_FAILED' });
    expect(peek).toHaveBeenCalledWith(['tok_a', 'tok_b']);
    expect(peek).toHaveBeenCalledTimes(1);
    expect(take).not.toHaveBeenCalled();
    expect(fake.calls).toEqual([]);
  });

  it('returns UPLOAD_FAILED with no path or file name when the metadata POST fails', async () => {
    const { take } = fakeController({ ok: true, data: [A] });
    fake.client.request.mockImplementationOnce(async (...args: unknown[]) => {
      fake.calls.push({ kind: 'request', args });
      throw Object.assign(new Error('too large: notes.txt at D:/secret/notes.txt'), { status: 413 });
    });
    const res = await send('ch_1', 'req_1', 'hello', null, null, null, ['tok_a']);
    expect(res).toEqual({ ok: false, code: 'UPLOAD_FAILED' });
    expect(JSON.stringify(res)).not.toContain('notes.txt');
    expect(JSON.stringify(res)).not.toContain('D:/secret');
    expect(fake.client.uploadBlob).not.toHaveBeenCalled();
    expect(take).not.toHaveBeenCalled();
    expect(fake.calls.some((c) => String(c.args[0]).endsWith('/messages'))).toBe(false);
  });

  it('returns UPLOAD_FAILED when the blob PUT fails and does not send the message', async () => {
    const { take } = fakeController({ ok: true, data: [A, C] });
    fake.client.uploadBlob.mockImplementationOnce(async () => {
      throw Object.assign(new Error('UPLOAD_FAILED'), { status: 500 });
    });
    const res = await send('ch_1', 'req_1', 'hello', null, null, null, ['tok_a', 'tok_c']);
    expect(res).toEqual({ ok: false, code: 'UPLOAD_FAILED' });
    // Metadata for A was posted, then its blob PUT failed: no message, no metadata for C.
    expect(fake.client.request).toHaveBeenCalledTimes(1);
    expect(fake.client.uploadBlob).toHaveBeenCalledTimes(1);
    expect(take).not.toHaveBeenCalled();
    expect(fake.calls.some((c) => String(c.args[0]).endsWith('/messages'))).toBe(false);
  });

  it('returns UPLOAD_FAILED when the second metadata POST fails after the first attachment uploaded', async () => {
    const { take } = fakeController({ ok: true, data: [A, C] });
    let n = 0;
    fake.client.request.mockImplementation(async (...args: unknown[]) => {
      fake.calls.push({ kind: 'request', args });
      if (args[0] === '/v1/attachments') {
        n += 1;
        if (n === 2) throw new Error('STORAGE');
        return { id: `att_${n}` };
      }
      return { seq: 1, kind: 'event' };
    });
    const res = await send('ch_1', 'req_1', 'hello', null, null, null, ['tok_a', 'tok_c']);
    expect(res).toEqual({ ok: false, code: 'UPLOAD_FAILED' });
    expect(fake.client.uploadBlob).toHaveBeenCalledTimes(1);
    expect(take).not.toHaveBeenCalled();
    expect(fake.calls.some((c) => String(c.args[0]).endsWith('/messages'))).toBe(false);
  });

  it('passes the send error through and keeps the tokens when the message POST fails after the uploads', async () => {
    const stash = fakeStash([A]);
    fake.client.request.mockImplementation(async (...args: unknown[]) => {
      fake.calls.push({ kind: 'request', args });
      if (args[0] === '/v1/attachments') return { id: 'att_1' };
      throw Object.assign(new Error('SEND_FAILED'), { status: 0 });
    });
    const res = await send('ch_1', 'req_1', 'hello', null, null, null, ['tok_a']);
    // Message-send errors keep their service/transport code (existing svc:send behaviour).
    expect(res).toEqual({ ok: false, code: 'SEND_FAILED', status: 0 });
    expect(stash.has('tok_a')).toBe(true);
    expect(stash.take).not.toHaveBeenCalled();
  });
});

describe('svc:send keeps the tokens for retry until the service accepts the message', () => {
  it('retries with the same requestId and tokens after a failed send, then the tokens are gone', async () => {
    const stash = fakeStash([A]);
    let n = 0;
    let messages = 0;
    fake.client.request.mockImplementation(async (...args: unknown[]) => {
      fake.calls.push({ kind: 'request', args });
      if (args[0] === '/v1/attachments') {
        n += 1;
        return { id: `att_${n}` };
      }
      messages += 1;
      if (messages === 1) throw Object.assign(new Error('SEND_FAILED'), { status: 0 });
      return { seq: 1, kind: 'event' };
    });

    const first = await send('ch_1', 'req_1', 'hello', null, null, null, ['tok_a']);
    expect(first).toEqual({ ok: false, code: 'SEND_FAILED', status: 0 });
    expect(stash.has('tok_a')).toBe(true);
    expect(stash.take).not.toHaveBeenCalled();

    // Same requestId and same tokens: peek still sees the token, uploads again and sends.
    const second = await send('ch_1', 'req_1', 'hello', null, null, null, ['tok_a']);
    expect(second).toEqual({ ok: true, data: { seq: 1, kind: 'event' } });
    expect(stash.has('tok_a')).toBe(false);
    expect(stash.take).toHaveBeenCalledTimes(1);
    expect(stash.take).toHaveBeenCalledWith(['tok_a']);
    const sentBodies = fake.calls.filter((c) => String(c.args[0]).endsWith('/messages')).map((c) => c.args[2]);
    expect(sentBodies).toEqual([
      { requestId: 'req_1', text: 'hello', draftRevision: null, attachments: ['att_1'] },
      { requestId: 'req_1', text: 'hello', draftRevision: null, attachments: ['att_2'] },
    ]);

    // A further retry with the spent tokens is refused before any network call.
    fake.calls.length = 0;
    const third = await send('ch_1', 'req_1', 'hello', null, null, null, ['tok_a']);
    expect(third).toEqual({ ok: false, code: 'UPLOAD_FAILED' });
    expect(fake.calls).toEqual([]);
  });

  it('keeps the tokens when an upload step fails, so a retry with the same tokens succeeds', async () => {
    const stash = fakeStash([A, B]);
    let blobs = 0;
    fake.client.uploadBlob.mockImplementation(async (...args: unknown[]) => {
      fake.calls.push({ kind: 'blob', args });
      blobs += 1;
      if (blobs === 2) throw Error('UPLOAD_FAILED');
      return { id: 'ignored' };
    });

    const first = await send('ch_1', 'req_1', 'hello', null, null, null, ['tok_a', 'tok_b']);
    expect(first).toEqual({ ok: false, code: 'UPLOAD_FAILED' });
    expect(stash.size()).toBe(2);
    expect(stash.take).not.toHaveBeenCalled();

    const second = await send('ch_1', 'req_1', 'hello', null, null, null, ['tok_a', 'tok_b']);
    expect(second).toEqual({ ok: true, data: { seq: 1, kind: 'event' } });
    expect(stash.size()).toBe(0);
    expect(stash.take).toHaveBeenCalledTimes(1);
    expect(stash.take).toHaveBeenCalledWith(['tok_a', 'tok_b']);
    const last = fake.calls[fake.calls.length - 1];
    expect((last.args[2] as { attachments: string[] }).attachments).toEqual(['att_3', 'att_4']);
  });

  it('calls take only after the message POST resolved', async () => {
    const events: string[] = [];
    const stash = fakeStash([A]);
    const realTake = stash.take.getMockImplementation()!;
    stash.take.mockImplementation((tokens: readonly string[]) => {
      events.push('take');
      return realTake(tokens);
    });
    const realRequest = fake.client.request.getMockImplementation()!;
    fake.client.request.mockImplementation(async (...args: unknown[]) => {
      if (String(args[0]).endsWith('/messages')) events.push('message');
      return realRequest(...args);
    });
    const res = await send('ch_1', 'req_1', 'hello', null, null, null, ['tok_a']);
    expect(res).toEqual({ ok: true, data: { seq: 1, kind: 'event' } });
    expect(events).toEqual(['message', 'take']);
  });
});

describe('svc:send rejects malformed attachmentTokens with INVALID before touching anything', () => {
  const bad: Array<[string, unknown]> = [
    ['a bare string', 'tok_a'],
    ['a number', 5],
    ['an object', { 0: 'tok_a' }],
    ['a non-string element', [123]],
    ['a null element', [null]],
    ['an empty token', ['']],
    ['a token with a space', ['tok a']],
    ['a token with a slash', ['tok/a']],
    ['a token of 129 chars', ['a'.repeat(129)]],
    ['a duplicate token', ['tok_a', 'tok_a']],
    ['six tokens', ['t1', 't2', 't3', 't4', 't5', 't6']],
  ];

  for (const [label, tokens] of bad) {
    it(`rejects ${label}`, async () => {
      const { peek, take } = fakeController({ ok: true, data: [] });
      const res = await send('ch_1', 'req_1', 'hello', null, null, null, tokens);
      expect(res).toEqual({ ok: false, code: 'INVALID' });
      expect(fake.getAttachmentController).not.toHaveBeenCalled();
      expect(peek).not.toHaveBeenCalled();
      expect(take).not.toHaveBeenCalled();
      expect(fake.calls).toEqual([]);
    });
  }

  it('accepts a token of exactly 128 url-safe chars', async () => {
    const token = 'a'.repeat(128);
    const item = pending({ token, name: 'n.txt', ext: 'txt', kind: 'text', mime: 'text/plain', sha256: 'd'.repeat(64), bytes: Buffer.from('x'), text: 'x', chars: 1 });
    const { peek, take } = fakeController({ ok: true, data: [item] });
    const res = await send('ch_1', 'req_1', 'hello', null, null, null, [token]);
    expect(res).toEqual({ ok: true, data: { seq: 1, kind: 'event' } });
    expect(peek).toHaveBeenCalledWith([token]);
    expect(take).toHaveBeenCalledWith([token]);
  });
});

describe('svc:send without attachmentTokens behaves exactly like before', () => {
  const expectedBody = { requestId: 'req_1', text: 'hello', draftRevision: null };

  for (const [label, invoke] of [
    ['omitted', () => send('ch_1', 'req_1', 'hello', null, null, null)],
    ['null', () => send('ch_1', 'req_1', 'hello', null, null, null, null)],
    ['undefined', () => send('ch_1', 'req_1', 'hello', null, null, null, undefined)],
    ['empty array', () => send('ch_1', 'req_1', 'hello', null, null, null, [])],
  ] as Array<[string, () => Promise<unknown>]>) {
    it(`sends the same plain message when attachmentTokens is ${label}`, async () => {
      const { peek, take } = fakeController({ ok: true, data: [A] });
      const res = await invoke();
      expect(res).toEqual({ ok: true, data: { seq: 1, kind: 'event' } });
      expect(peek).not.toHaveBeenCalled();
      expect(take).not.toHaveBeenCalled();
      expect(fake.getAttachmentController).not.toHaveBeenCalled();
      expect(fake.client.uploadBlob).not.toHaveBeenCalled();
      expect(fake.calls).toEqual([
        { kind: 'request', args: ['/v1/channels/ch_1/messages', 'POST', expectedBody] },
      ]);
      const body = fake.calls[0].args[2] as Record<string, unknown>;
      expect(Object.keys(body).sort()).toEqual(['draftRevision', 'requestId', 'text']);
      expect('attachments' in body).toBe(false);
    });
  }

  it('sends the cleaned selection only with a quote, capped by Unicode characters', async () => {
    fakeController({ ok: true, data: [A] });
    await send('ch_1', 'req_excerpt', 'hello', 7, ['p1'], 'm9', null, '  A\n\t' + '🐉'.repeat(200));
    expect(fake.calls[0].args[2]).toMatchObject({ replyToId: 'm9', replyExcerpt: 'A' + '🐉'.repeat(199) });
    await send('ch_1', 'req_noquote', 'hello', 7, ['p1'], null, null, 'ignored');
    expect(fake.calls[1].args[2]).not.toHaveProperty('replyExcerpt');
  });

  it('keeps recipientIds and replyToId without an attachments key', async () => {
    fakeController({ ok: true, data: [A] });
    const res = await send('ch_1', 'req_quote', 'hello', 7, ['p1', 'p2'], 'm9', null);
    expect(res).toEqual({ ok: true, data: { seq: 1, kind: 'event' } });
    expect(fake.calls).toEqual([
      {
        kind: 'request',
        args: [
          '/v1/channels/ch_1/messages',
          'POST',
          { requestId: 'req_quote', text: 'hello', draftRevision: 7, recipientIds: ['p1', 'p2'], replyToId: 'm9' },
        ],
      },
    ]);
    expect('attachments' in (fake.calls[0].args[2] as Record<string, unknown>)).toBe(false);
  });
});
