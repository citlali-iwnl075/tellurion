// @vitest-environment node
// S256: first-round recipient cap (12) in the main process. svc:send must refuse more than 12
// recipients BEFORE anything runs — progress question, mid-turn interjection or attachment upload —
// answering the fixed code TOO_MANY_RECIPIENTS with zero side effects (also on same-id retries).
// Team member totals (16) are a separate limit and stay untouched.
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { IpcMainInvokeEvent } from 'electron';
import type { AttachmentIpcController, PendingAttachment } from '../src/main/attachments/attachmentIpc';
import type { ControlSettingsStore } from '../src/main/control/settingsStore';

type Handler = (event: unknown, ...args: unknown[]) => unknown;
type Call = { kind: 'request' | 'blob'; args: unknown[] };

const CHANNEL = '11111111-2222-4333-8444-555555555555';

const fake = vi.hoisted(() => {
  const calls: Call[] = [];
  let nextId = 0;
  const defaultRequest = async (...args: unknown[]) => {
    calls.push({ kind: 'request', args });
    if (args[0] === '/v1/attachments') {
      nextId += 1;
      return { id: `att_${nextId}` };
    }
    if (args[0] === '/v1/channels') {
      return {
        items: [
          {
            id: '11111111-2222-4333-8444-555555555555',
            teamId: 'team-1',
            kind: 'team',
            name: '测试队',
            channelSeq: 4,
            memberIds: ['claude', 'codex'],
            members: [
              { partnerId: 'claude', nickname: '小克' },
              { partnerId: 'codex', nickname: '小娜' },
            ],
            responder: 'auto',
          },
        ],
      };
    }
    if (typeof args[0] === 'string' && args[0].endsWith('/activities')) {
      return [{ partnerId: 'claude', phase: 'running', queued: 0, busySince: 1000, steps: ['provider.request'] }];
    }
    if (args[0] === '/v1/teams' && args[1] === 'POST') {
      return { team: { teamId: 't1', name: '新队', workspaceDir: '/tmp/w' }, directs: [], message: null };
    }
    return { id: 'm-sent', seq: 7, kind: 'message', channelId: '11111111-2222-4333-8444-555555555555', requestId: 'x' };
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
    activePartners: vi.fn((): string[] => []),
    sendToRun: vi.fn((): { injected: boolean } => ({ injected: false })),
  };
  const startLocal = vi.fn(async () => client);
  const provide = vi.fn(async () => ({ text: '正在做，快好了' }));
  const state: { controller: Partial<AttachmentIpcController> | null } = { controller: null };
  const getAttachmentController = vi.fn(() => state.controller);
  const handlers = new Map<string, Handler>();
  const reset = () => {
    calls.length = 0;
    nextId = 0;
    client.request.mockReset();
    client.request.mockImplementation(defaultRequest);
    client.uploadBlob.mockReset();
    client.uploadBlob.mockImplementation(defaultUpload);
    client.activePartners.mockReset();
    client.activePartners.mockReturnValue([]);
    client.sendToRun.mockReset();
    client.sendToRun.mockReturnValue({ injected: false });
    provide.mockClear();
  };
  return { calls, client, startLocal, provide, state, getAttachmentController, handlers, reset };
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
  providerStore: () => ({ providers: {}, views: () => [] }),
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
vi.mock('../../protocol/providers.mjs', () => ({ provide: fake.provide }));
vi.mock('../src/main/attachments/attachmentIpc', () => ({ getAttachmentController: fake.getAttachmentController }));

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

function send(...args: unknown[]): Promise<unknown> {
  const handler = fake.handlers.get('svc:send');
  expect(handler).toBeDefined();
  return Promise.resolve(handler!(win as unknown as IpcMainInvokeEvent, ...args)) as Promise<unknown>;
}
function invoke(channel: string, ...args: unknown[]): Promise<unknown> {
  const handler = fake.handlers.get(channel);
  expect(handler).toBeDefined();
  return Promise.resolve(handler!(win as unknown as IpcMainInvokeEvent, ...args)) as Promise<unknown>;
}

const ids = (n: number, prefix = '11111111-2222-4333-8444-') =>
  Array.from({ length: n }, (_, i) => `${prefix}${String(i + 1).padStart(12, '0')}`);
// The svc:send route validates every recipient as an id; ids must be non-trivial strings.
const RECIPIENTS_12 = ids(12);
const RECIPIENTS_13 = ids(13);
const REFUSED = { ok: false, code: 'TOO_MANY_RECIPIENTS' };

const requestCalls = () => fake.calls.filter((c) => c.kind === 'request');
const messagePosts = () => requestCalls().filter((c) => c.args[0] === `/v1/channels/${CHANNEL}/messages`);
const responderPosts = () => requestCalls().filter((c) => typeof c.args[0] === 'string' && c.args[0].endsWith('/responder'));

const attachmentA: PendingAttachment = {
  token: 'tok_a',
  meta: { name: 'notes.txt', ext: 'txt', size: 11, kind: 'text', sha256: 'a'.repeat(64), mime: 'text/plain' },
  bytes: Buffer.from('hello world', 'utf8'),
  excerpt: { text: 'hello world', truncated: false, chars: 11 },
};
function fakeStash(items: PendingAttachment[]) {
  const stash = new Map(items.map((item) => [item.token, item] as const));
  const peek = vi.fn((tokens: readonly string[]) => {
    const found: PendingAttachment[] = [];
    for (const token of tokens) {
      const item = stash.get(token);
      if (!item) return { ok: false as const, code: 'UNKNOWN_TOKEN' };
      found.push(item);
    }
    return { ok: true as const, data: found };
  });
  const take = vi.fn((tokens: readonly string[]) => {
    const out = peek(tokens);
    if (out.ok) for (const token of tokens) stash.delete(token);
    return out;
  });
  fake.state.controller = {
    peek: peek as unknown as AttachmentIpcController['peek'],
    take: take as unknown as AttachmentIpcController['take'],
    stats: () => ({ count: stash.size, bytes: 0 }),
    dispose: () => undefined,
  };
  return { peek, take, has: (token: string) => stash.has(token), size: () => stash.size };
}

beforeAll(async () => {
  const service = await loadService();
  expect(service.serviceClient()).toBe(fake.client);
});
beforeEach(async () => {
  await loadService();
  fake.reset();
  fake.client.request.mockClear();
  fake.client.uploadBlob.mockClear();
  fake.getAttachmentController.mockClear();
  fake.state.controller = null;
});

describe('svc:send first-round recipient cap (S256)', () => {
  it('accepts exactly 12 recipients and posts them to the service', async () => {
    const requestId = crypto.randomUUID();
    const res = await send(CHANNEL, requestId, '大家好', null, RECIPIENTS_12, null, null);
    expect(res).toMatchObject({ ok: true });
    const posts = messagePosts();
    expect(posts).toHaveLength(1);
    expect(posts[0]!.args[2]).toMatchObject({ requestId, text: '大家好', recipientIds: RECIPIENTS_12 });
  });

  it('refuses 13 recipients with the fixed code before any service call', async () => {
    const requestId = crypto.randomUUID();
    const res = await send(CHANNEL, requestId, '大家好', null, RECIPIENTS_13, null, null);
    expect(res).toEqual(REFUSED);
    expect(fake.calls).toHaveLength(0);
    expect(fake.client.request).not.toHaveBeenCalled();
  });

  it('refuses a foreign sender with FORBIDDEN (13 recipients) and touches nothing', async () => {
    const handler = fake.handlers.get('svc:send')!;
    const res = await (handler({} as IpcMainInvokeEvent, CHANNEL, crypto.randomUUID(), '大家好', null, RECIPIENTS_13, null, null) as Promise<unknown>);
    expect(res).toEqual({ ok: false, code: 'FORBIDDEN' });
    expect(fake.calls).toHaveLength(0);
  });

  it('some partners busy: 13 recipients still means zero mid-turn interjections and zero sends', async () => {
    fake.client.activePartners.mockReturnValue(['11111111-2222-4333-8444-000000000001']);
    fake.client.sendToRun.mockReturnValue({ injected: true });
    const res = await send(CHANNEL, crypto.randomUUID(), '顺便补充一条', null, RECIPIENTS_13, null, null);
    expect(res).toEqual(REFUSED);
    expect(fake.client.activePartners).not.toHaveBeenCalled();
    expect(fake.client.sendToRun).not.toHaveBeenCalled();
    expect(fake.calls).toHaveLength(0);
  });

  it('progress question + 13 recipients: zero model calls, zero interjection, zero responder post', async () => {
    fake.client.activePartners.mockReturnValue(RECIPIENTS_13);
    fake.client.sendToRun.mockReturnValue({ injected: true });
    const res = await send(CHANNEL, crypto.randomUUID(), '进度怎么样了？', null, RECIPIENTS_13, null, null);
    expect(res).toEqual(REFUSED);
    expect(fake.provide).not.toHaveBeenCalled();
    expect(fake.client.sendToRun).not.toHaveBeenCalled();
    expect(fake.calls).toHaveLength(0);
    await new Promise((r) => setTimeout(r, 20));
    expect(responderPosts()).toHaveLength(0);
  });

  it('attachment + 13 recipients: zero attachment metadata POSTs, zero blob uploads, stash untouched', async () => {
    const stash = fakeStash([attachmentA]);
    const res = await send(CHANNEL, crypto.randomUUID(), '请看附件', null, RECIPIENTS_13, null, ['tok_a']);
    expect(res).toEqual(REFUSED);
    expect(fake.getAttachmentController).not.toHaveBeenCalled();
    expect(stash.peek).not.toHaveBeenCalled();
    expect(stash.take).not.toHaveBeenCalled();
    expect(stash.has('tok_a')).toBe(true);
    expect(stash.size()).toBe(1);
    expect(fake.client.uploadBlob).not.toHaveBeenCalled();
    expect(fake.calls).toHaveLength(0);
  });

  it('attachment + 12 recipients still uploads and sends as before', async () => {
    fakeStash([attachmentA]);
    const requestId = crypto.randomUUID();
    const res = await send(CHANNEL, requestId, '请看附件', null, RECIPIENTS_12, null, ['tok_a']);
    expect(res).toMatchObject({ ok: true });
    expect(requestCalls().map((c) => c.args[0])).toEqual(['/v1/attachments', `/v1/channels/${CHANNEL}/messages`]);
    expect(fake.client.uploadBlob).toHaveBeenCalledTimes(1);
    const sent = messagePosts()[0]!.args[2] as Record<string, unknown>;
    expect(sent).toMatchObject({ requestId, text: '请看附件', recipientIds: RECIPIENTS_12, attachments: ['att_1'] });
  });

  it('same requestId retried: every attempt returns the same fixed code with zero side effects, and never blocks a corrected send', async () => {
    const requestId = crypto.randomUUID();
    fake.client.activePartners.mockReturnValue(['claude']);
    fake.client.sendToRun.mockReturnValue({ injected: true });

    // First attempt and retry with 13 recipients: same fixed code, still nothing touched.
    expect(await send(CHANNEL, requestId, '大家好', null, RECIPIENTS_13, null, null)).toEqual(REFUSED);
    expect(await send(CHANNEL, requestId, '大家好', null, RECIPIENTS_13, null, null)).toEqual(REFUSED);
    expect(fake.client.sendToRun).not.toHaveBeenCalled();
    expect(fake.calls).toHaveLength(0);

    // The refused id was not reserved: the same request with 12 recipients goes through once.
    expect(await send(CHANNEL, requestId, '大家好', null, RECIPIENTS_12, null, null)).toMatchObject({ ok: true });
    expect(messagePosts()).toHaveLength(1);
    expect(messagePosts()[0]!.args[2]).toMatchObject({ requestId, recipientIds: RECIPIENTS_12 });
  });
});

describe('cron recipient cap stays in sync (S256)', () => {
  const job = (recipientIds: string[]) => ({
    requestId: crypto.randomUUID(),
    name: '晨报',
    expr: '0 9 * * *',
    channelId: CHANNEL,
    text: '早上好',
    onMissed: 'skip',
    recipientIds,
  });

  it('createCronJob: 12 accepted, 13 refused with TOO_MANY_RECIPIENTS and no service call', async () => {
    const ok = job(RECIPIENTS_12);
    expect(await invoke('svc:createCronJob', ok)).toMatchObject({ ok: true });
    expect(requestCalls()).toHaveLength(1);
    expect(requestCalls()[0]!.args[0]).toBe('/v1/cron/jobs');
    fake.reset();

    const bad = job(RECIPIENTS_13);
    expect(await invoke('svc:createCronJob', bad)).toEqual(REFUSED);
    expect(await invoke('svc:createCronJob', bad)).toEqual(REFUSED);
    expect(requestCalls()).toHaveLength(0);
  });

  it('updateCronJob: 13 recipients refused before the service is called', async () => {
    expect(await invoke('svc:updateCronJob', 'job-1', { requestId: crypto.randomUUID(), expectedUpdatedAt: 1, recipientIds: RECIPIENTS_13 })).toEqual(REFUSED);
    expect(requestCalls()).toHaveLength(0);
  });
});

describe('team member total is a separate limit (S256)', () => {
  it('createTeam still allows 16 members (only recipients are capped at 12)', async () => {
    const requestId = crypto.randomUUID();
    const sixteen = ids(16);
    const res = await invoke('svc:createTeam', { requestId, name: '大队', memberIds: sixteen, firstMessage: null, nicknames: null });
    expect(res).toMatchObject({ ok: true });
    expect(requestCalls().map((c) => c.args[0])).toContain('/v1/teams');
    fake.reset();
    const seventeen = ids(17);
    expect(await invoke('svc:createTeam', { requestId: crypto.randomUUID(), name: '超队', memberIds: seventeen, firstMessage: null, nicknames: null })).toEqual({ ok: false, code: 'INVALID' });
    expect(requestCalls()).toHaveLength(0);
  });
});
