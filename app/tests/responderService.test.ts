// @vitest-environment node
// S159: main-process responder wiring — svc:setTeamResponder, svc:responderStatus,
// svc:requestSummary(partnerId='responder'), svc:send progress-question hook (responder answer /
// 'off' / rate-limited still delivered to the partner). Fake LocalClient + fake provide().
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { IpcMainInvokeEvent } from 'electron';
import type { ControlSettingsStore } from '../src/main/control/settingsStore';

type Handler = (event: unknown, ...args: unknown[]) => unknown;

const VIEWS = [
  { id: 'deepseek', kind: 'api', path: null, hasKey: true, billing: 'api' },
  { id: 'claude', kind: 'cli', path: 'C:/bin/claude', hasKey: false, billing: 'subscription' },
  { id: 'codex', kind: 'cli', path: 'C:/bin/codex', hasKey: false, billing: 'subscription' },
  { id: 'gemini', kind: 'cli', path: 'C:/bin/gemini', hasKey: false, billing: 'subscription' },
];

const CHANNEL = '11111111-2222-4333-8444-555555555555';
let REQUEST: string;
const ROUND = '33333333-4444-4555-8666-777777777777';

const fake = vi.hoisted(() => {
  const ROUND_ID = '33333333-4444-4555-8666-777777777777';
  const calls: { path: string; method: string | undefined; body: unknown }[] = [];
  let responderState = 'auto';
  let active: string[] | undefined;
  let failMessage = false;
  let teamKind = 'team';
  let activities: unknown[] = [];
  let providerAnswer: (job: unknown, cfg: unknown) => Promise<{ text: string }> = async () => ({ text: '正在做，快好了' });
  let summariesResponder = { roundId: ROUND_ID, version: 1, prompt: '总结提示词', rangeStartSeq: 1, rangeEndSeq: 4, requestMessageId: 'm-req' };

  const request = async (path: string, method?: string, body?: unknown) => {
    calls.push({ path, method, body });
    if (path === '/v1/partners') return { items: VIEWS.filter(v => !active || active.includes(v.id)), seq: 1 };
    if (failMessage && path.endsWith('/messages') && method === 'POST') {
      failMessage = false;
      throw new Error('TIMEOUT');
    }
    if (path === '/v1/channels') {
      return {
        items: [
          {
            id: CHANNEL,
            teamId: 'team-1',
            kind: teamKind,
            name: '测试队',
            channelSeq: 4,
            memberIds: ['claude', 'codex'],
            members: [
              { partnerId: 'claude', nickname: '小克' },
              { partnerId: 'codex', nickname: '小娜' },
            ],
            responder: responderState,
          },
        ],
      };
    }
    if (path === `/v1/channels/${CHANNEL}/activities`) return activities;
    if (path === `/v1/channels/${CHANNEL}/summaries/responder` && method === 'POST') return { ...summariesResponder };
    if (path === `/v1/channels/${CHANNEL}/summaries/${ROUND_ID}/responder-complete` && method === 'POST') {
      return { id: 'm-sum', seq: 9, kind: 'collaborationChanged', channelId: CHANNEL, requestId: REQUEST };
    }
    if (path === `/v1/channels/${CHANNEL}/responder` && method === 'POST') {
      return { id: 'm-resp', seq: 8, kind: 'message', channelId: CHANNEL, requestId: REQUEST };
    }
    if (path === `/v1/channels/${CHANNEL}/messages` && method === 'POST') {
      return { id: 'm-sent', seq: 7, kind: 'message', channelId: CHANNEL, requestId: REQUEST };
    }
    if (path.startsWith('/v1/teams/')) {
      return { team: { id: 'team-1', name: '测试队', responder: (body as { responder?: string })?.responder ?? 'auto' }, directs: [], message: null };
    }
    return { id: 'e1', seq: 4, kind: 'collaborationChanged', channelId: CHANNEL, requestId: REQUEST };
  };

  const client = {
    request: vi.fn(request),
    subscribe: vi.fn(),
    stop: vi.fn(),
    // S177: mid-turn insert hooks (default: no active runs, nothing injected)
    activePartners: vi.fn((): string[] => []),
    sendToRun: vi.fn((): { injected: boolean } => ({ injected: false })),
  };
  const startLocal = vi.fn(async () => client);
  const provide = vi.fn(async (job: unknown, cfg: unknown) => {
    calls.push({ path: '<provide>', method: undefined, body: job });
    return providerAnswer(job, cfg);
  });
  const handlers = new Map<string, Handler>();
  const reset = () => {
    calls.length = 0;
    client.request.mockClear();
    client.activePartners.mockReset();
    client.activePartners.mockReturnValue([]);
    client.sendToRun.mockReset();
    client.sendToRun.mockReturnValue({ injected: false });
    provide.mockClear();
    responderState = 'auto';
    active = undefined;
    failMessage = false;
    teamKind = 'team';
    activities = [{ partnerId: 'claude', phase: 'running', queued: 0, busySince: 1000, steps: ['provider.request'] }];
    providerAnswer = async () => ({ text: '正在做，快好了' });
    summariesResponder = { roundId: ROUND_ID, version: 1, prompt: '总结提示词', rangeStartSeq: 1, rangeEndSeq: 4, requestMessageId: 'm-req' };
  };
  return {
    calls,
    client,
    startLocal,
    provide,
    handlers,
    reset,
    setActive: (ids: string[]) => { active = ids; },
    failNextMessage: () => { failMessage = true; },
    setResponderState: (v: string) => {
      responderState = v;
    },
    setTeamKind: (v: string) => {
      teamKind = v;
    },
    setActivities: (v: unknown[]) => {
      activities = v;
    },
    setProviderAnswer: (fn: (job: unknown, cfg: unknown) => Promise<{ text: string }>) => {
      providerAnswer = fn;
    },
  };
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
  // No workers on startup. Only the fake model is enabled for these direct-call tests.
  dispatchEnabled: () => registered,
  providerStore: () => ({
    providers: {
      deepseek: { billing: 'api', apiKey: 'sk-test' },
      claude: { billing: 'subscription', path: 'C:/bin/claude' },
      codex: { billing: 'subscription', path: 'C:/bin/codex' },
      gemini: { billing: 'subscription', path: 'C:/bin/gemini', model: null },
    },
    views: () => VIEWS,
  }),
  refreshPartnerKeys: vi.fn(),
}));
vi.mock('../src/main/petAsks', () => ({
  countAsks: () => 0,
  createPulse: () => ({ schedule: vi.fn(), stop: vi.fn(), current: () => ({ quota: [] }) }),
  readRunning: () => [],
}));
vi.mock('../src/main/pet', () => ({ petWindow: () => null }));
vi.mock('../src/main/remoteCapture', () => ({ remoteCaptureCleanup: () => true }));
// Its first (empty) list would race with this file's one-shot replies.
vi.mock('../src/main/duty/dailyQuotaHoldSync', () => ({ createDailyQuotaHoldSync: () => ({ connect() {}, disconnect() {}, dispose() {} }) }));
vi.mock('../src/main/skills/skillStore', () => ({ createSkillStore: vi.fn() }));
vi.mock('../src/main/knowledge/rootsStore', () => ({ createKnowledgeRoots: vi.fn() }));
vi.mock('../src/main/toolDelivery', () => ({ createToolDelivery: vi.fn() }));
vi.mock('../src/main/codexCatalog', () => ({
  createCodexCatalogReader: () => ({ read: async () => ({ models: [] }), peek: () => ({ models: [] }) }),
}));
vi.mock('../src/main/attachments/attachmentIpc', () => ({ getAttachmentController: vi.fn(() => null) }));
vi.mock('../../protocol/local.mjs', () => ({ startLocal: fake.startLocal }));
vi.mock('../../protocol/providers.mjs', () => ({ provide: fake.provide }));

const win = { webContents: { send: vi.fn() }, isDestroyed: () => false };

let registered = false;
async function loadService() {
  const service = await import('../src/main/service');
  const responder = await import('../src/main/responder');
  if (!registered) {
    service.registerServiceIpc(() => win as never, {} as ControlSettingsStore);
    await service.startService();
    registered = true;
  }
  return { service, responder };
}

function invoke(channel: string, ...args: unknown[]): Promise<unknown> {
  const handler = fake.handlers.get(channel);
  expect(handler).toBeDefined();
  return Promise.resolve(handler!(win as unknown as IpcMainInvokeEvent, ...args)) as Promise<unknown>;
}

/** Wait until an async responder post shows up in the recorded requests. */
async function waitForPath(path: string, from = 0): Promise<{ path: string; method: string | undefined; body: unknown }> {
  for (let i = 0; i < 60; i++) {
    const hit = fake.calls.slice(from).find((c) => c.path === path);
    if (hit) return hit;
    await new Promise((r) => setTimeout(r, 5));
  }
  throw new Error(`no request to ${path}`);
}

const posts = () => fake.calls.filter((c) => c.method === 'POST');
const messagesPosts = () => posts().filter((c) => c.path === `/v1/channels/${CHANNEL}/messages`);
const responderPosts = () => posts().filter((c) => c.path === `/v1/channels/${CHANNEL}/responder`);

beforeAll(async () => {
  await loadService();
});
beforeEach(async () => {
  REQUEST = crypto.randomUUID();
  const { responder } = await loadService();
  responder.resetResponderState();
  fake.reset();
});

describe('svc:setTeamResponder', () => {
  it('forwards a valid responder to PUT /v1/teams/{id}/responder', async () => {
    const res = await invoke('svc:setTeamResponder', 'team-1', REQUEST, 'claude');
    expect(res).toMatchObject({ ok: true });
    const put = fake.calls.find((c) => c.path === '/v1/teams/team-1/responder' && c.method === 'PUT');
    expect(put?.body).toEqual({ requestId: REQUEST, responder: 'claude' });
  });

  it('accepts auto / off and every provider id', async () => {
    for (const r of ['auto', 'off', 'deepseek', 'claude', 'codex', 'gemini']) {
      const res = await invoke('svc:setTeamResponder', 'team-1', REQUEST, r);
      expect(res).toMatchObject({ ok: true });
    }
    expect(fake.calls.filter((c) => c.method === 'PUT')).toHaveLength(6);
  });

  it('rejects an unknown responder / bad ids without calling the service', async () => {
    expect(await invoke('svc:setTeamResponder', 'team-1', REQUEST, 'gpt')).toEqual({ ok: false, code: 'INVALID' });
    expect(await invoke('svc:setTeamResponder', 'team-1', REQUEST, '') ).toEqual({ ok: false, code: 'INVALID' });
    expect(await invoke('svc:setTeamResponder', '', REQUEST, 'auto')).toEqual({ ok: false, code: 'INVALID' });
    expect(await invoke('svc:setTeamResponder', 'team-1', '', 'auto')).toEqual({ ok: false, code: 'INVALID' });
    expect(fake.calls).toHaveLength(0);
  });

  it('rejects a foreign sender', async () => {
    const handler = fake.handlers.get('svc:setTeamResponder')!;
    const res = await (handler({} as IpcMainInvokeEvent, 'team-1', REQUEST, 'auto') as Promise<unknown>);
    expect(res).toEqual({ ok: false, code: 'FORBIDDEN' });
    expect(fake.calls).toHaveLength(0);
  });
});

describe('svc:setPartnerAccess', () => {
  it('requires the main window and just one well-formed versioned choice', async () => {
    const change = { partnerId: 'gemini', expectedSeq: 1, requestId: REQUEST, state: 'paused' };
    const handler = fake.handlers.get('svc:setPartnerAccess')!;
    expect(await handler({} as IpcMainInvokeEvent, change)).toEqual({ ok: false, code: 'FORBIDDEN' });
    expect(await invoke('svc:setPartnerAccess', change, true)).toEqual({ ok: false, code: 'INVALID' });
    expect(await invoke('svc:setPartnerAccess', { ...change, force: true })).toEqual({ ok: false, code: 'INVALID' });
    expect(fake.calls).toHaveLength(0);
    expect(await invoke('svc:setPartnerAccess', change)).toMatchObject({ ok: true });
    expect(fake.calls).toEqual([{ path: '/v1/partners/access', method: 'POST', body: change }]);
  });
});

describe('svc:responderStatus', () => {
  it('does not wake a disabled provider even if configured and preferred, or call a model with no active partners', async () => {
    fake.setActive(['claude']);
    expect(await invoke('svc:responderStatus', 'auto')).toEqual({ ok: true, data: 'claude' });
    // No small model in this fixture's Codex catalog.
    fake.setActive(['codex']);
    expect(await invoke('svc:responderStatus', 'auto')).toEqual({ ok: true, data: 'steps' });
    fake.setActive([]);
    expect(await invoke('svc:responderStatus', 'deepseek')).toEqual({ ok: true, data: 'steps' });
    expect(await invoke('svc:requestSummary', CHANNEL, REQUEST, 'responder', false)).toMatchObject({ ok: false, code: 'RESPONDER_FAILED' });
    expect(fake.provide).not.toHaveBeenCalled();
  });
  it('reports the provider the auto chain would use (deepseek first) without calling a model', async () => {
    const res = await invoke('svc:responderStatus', 'auto');
    expect(res).toEqual({ ok: true, data: 'deepseek' });
    expect(fake.provide).not.toHaveBeenCalled();
  });

  it("reports 'off' for off, and treats an unknown value as auto", async () => {
    expect(await invoke('svc:responderStatus', 'off')).toEqual({ ok: true, data: 'off' });
    expect(await invoke('svc:responderStatus', 'nonsense')).toEqual({ ok: true, data: 'deepseek' });
  });
});

describe("svc:requestSummary with partnerId 'responder' (responder summary)", () => {
  it('S325b keeps a summary protected until its own responder settles', async () => {
    let finish!: (value: {text:string}) => void;
    fake.setProviderAnswer(() => new Promise(resolve => { finish = resolve; }));
    const answer=invoke('svc:requestSummary', CHANNEL, REQUEST, 'responder', false);
    await waitForPath('<provide>');
    expect(await invoke('svc:deleteTeam','team-1','delete-summary',1)).toMatchObject({ok:false,code:'TEAM_BUSY'});
    finish({text:'ok'});
    expect(await answer).toMatchObject({ok:true});
    expect(await invoke('svc:patchTeam','team-1',{requestId:'pause',archived:true})).toMatchObject({ok:true});
  });

  it('POSTs /summaries/responder, asks the responder model and completes with provider=deepseek', async () => {
    fake.setProviderAnswer(async () => ({ text: '## 要点\n- 做了 A\n- 待办 B' }));
    const res = await invoke('svc:requestSummary', CHANNEL, REQUEST, 'responder', false);
    expect(res).toEqual({ ok: true, data: { id: 'm-sum', seq: 9, kind: 'collaborationChanged', channelId: CHANNEL, requestId: REQUEST } });

    const start = posts().find((c) => c.path === `/v1/channels/${CHANNEL}/summaries/responder`);
    expect(start?.body).toEqual({ requestId: REQUEST });
    // The prompt handed back by the service goes straight to the responder model.
    expect(fake.provide).toHaveBeenCalledTimes(1);
    const job = fake.provide.mock.calls[0]![0] as { partnerId: string; model: string; messages: { role: string; content: string }[] };
    expect(job.partnerId).toBe('deepseek');
    expect(job.messages[0]!.role).toBe('system');
    expect(job.messages[1]).toEqual({ role: 'user', content: '总结提示词' });

    const done = posts().find((c) => c.path === `/v1/channels/${CHANNEL}/summaries/${ROUND}/responder-complete`);
    expect(done?.body).toEqual({ version: 1, body: '## 要点\n- 做了 A\n- 待办 B', provider: 'deepseek' });
  });

  it('passes redo through when true', async () => {
    await invoke('svc:requestSummary', CHANNEL, REQUEST, 'responder', true);
    const start = posts().find((c) => c.path === `/v1/channels/${CHANNEL}/summaries/responder`);
    expect(start?.body).toEqual({ requestId: REQUEST, redo: true });
  });

  it('all providers failing -> RESPONDER_FAILED and NO responder-complete call', async () => {
    fake.setProviderAnswer(async () => {
      throw new Error('down');
    });
    const res = await invoke('svc:requestSummary', CHANNEL, REQUEST, 'responder', false);
    expect(res).toEqual({ ok: false, code: 'RESPONDER_FAILED' });
    expect(posts().some((c) => c.path.endsWith('/responder-complete'))).toBe(false);
    expect(fake.provide.mock.calls.length).toBeGreaterThan(0);
  });

  it('still forwards partner summaries to POST /summaries (unchanged)', async () => {
    const res = await invoke('svc:requestSummary', CHANNEL, REQUEST, 'codex', false);
    expect(res).toMatchObject({ ok: true });
    expect(posts()[0]?.path).toBe(`/v1/channels/${CHANNEL}/summaries`);
    expect(posts()[0]?.body).toEqual({ requestId: REQUEST, partnerId: 'codex' });
    expect(fake.provide).not.toHaveBeenCalled();
  });

  it('rejects an invalid partnerId (not a ref)', async () => {
    expect(await invoke('svc:requestSummary', CHANNEL, REQUEST, 'bad id!', false)).toEqual({ ok: false, code: 'INVALID' });
    expect(fake.calls).toHaveLength(0);
  });
});

describe('svc:send progress question hook (S159)', () => {
  const QUESTION = '进度怎么样了？';
  const RECIPIENTS = ['claude', 'codex'];

  it('stores the targeted question as a note, then posts a kind=responder reply from the model', async () => {
    const res = await invoke('svc:send', CHANNEL, REQUEST, QUESTION, null, RECIPIENTS, null, null);
    expect(res).toMatchObject({ ok: true });
    // The audience is retained for display, with no partner run.
    const sent = messagesPosts()[0]!;
    expect(sent.body).toEqual({ requestId: REQUEST, text: QUESTION, draftRevision: null, recipientIds: RECIPIENTS, note: true });
    // The model is asked once with the progress prompt.
    expect(fake.provide).toHaveBeenCalledTimes(1);
    const job = fake.provide.mock.calls[0]![0] as { partnerId: string; messages: { role: string; content: string }[] };
    expect(job.partnerId).toBe('deepseek');
    expect(job.messages.some((m) => m.content.includes('进度怎么样了？'))).toBe(true);
    // The reply arrives asynchronously as POST /v1/channels/{c}/responder with model=deepseek.
    const reply = await waitForPath(`/v1/channels/${CHANNEL}/responder`);
    expect(reply.body).toMatchObject({ text: '正在做，快好了', model: 'deepseek' });
    expect(typeof (reply.body as { requestId?: unknown }).requestId).toBe('string');
  });

  it('S176: two progress questions while one answer is in flight store both but post the reply once', async () => {
    let release!: (v: { text: string }) => void;
    const gate = new Promise<{ text: string }>((resolve) => {
      release = resolve;
    });
    fake.setProviderAnswer(() => gate);

    const QUESTION2 = '现在进度怎么样？';
    const REQUEST2 = '11111111-2222-4333-8444-555555555556';
    const first = invoke('svc:send', CHANNEL, REQUEST, QUESTION, null, RECIPIENTS, null, null);
    const second = invoke('svc:send', CHANNEL, REQUEST2, QUESTION2, null, RECIPIENTS, null, null);
    for (let i = 0; i < 60 && messagesPosts().length < 2; i++) await new Promise((r) => setTimeout(r, 5));
    expect(await first).toMatchObject({ ok: true });
    expect(await second).toMatchObject({ ok: true });
    // Both questions are stored without recipient ids (no partner run queued).
    expect(messagesPosts().map((p) => p.body)).toEqual([
      { requestId: REQUEST, text: QUESTION, draftRevision: null, recipientIds: RECIPIENTS, note: true },
      { requestId: REQUEST2, text: QUESTION2, draftRevision: null, recipientIds: RECIPIENTS, note: true },
    ]);
    // The shared in-flight answer asks the model once.
    expect(fake.provide).toHaveBeenCalledTimes(1);
    expect(await invoke('svc:deleteTeam','team-1','delete-progress',1)).toMatchObject({ok:false,code:'TEAM_BUSY'});
    expect(await invoke('svc:patchTeam','team-1',{requestId:'pause',archived:true})).toMatchObject({ok:false,code:'TEAM_BUSY'});
    expect(await invoke('svc:deleteTeam','unrelated','other',1)).toMatchObject({ok:true});
    expect(fake.calls.filter(c=>c.path==='/v1/teams/team-1')).toEqual([]);

    release({ text: '正在做，快好了' });
    await waitForPath(`/v1/channels/${CHANNEL}/responder`);
    await new Promise((r) => setTimeout(r, 30));
    // ...and that one answer is posted exactly once (not once per question).
    expect(responderPosts()).toHaveLength(1);
    expect(responderPosts()[0]!.body).toMatchObject({ text: '正在做，快好了', model: 'deepseek' });
    expect(await invoke('svc:deleteTeam','team-1','delete-progress',1)).toMatchObject({ok:true});

    // After the answer finished, a new progress question gets a fresh answer of its own.
    await invoke('svc:send', CHANNEL, '11111111-2222-4333-8444-555555555557', QUESTION, null, RECIPIENTS, null, null);
    for (let i = 0; i < 60 && responderPosts().length < 2; i++) await new Promise((r) => setTimeout(r, 5));
    expect(fake.provide).toHaveBeenCalledTimes(2);
    expect(responderPosts()).toHaveLength(2);
  });

  it('delivers the question to the partner as usual when the responder is off', async () => {
    fake.setResponderState('off');
    const res = await invoke('svc:send', CHANNEL, REQUEST, QUESTION, null, RECIPIENTS, null, null);
    expect(res).toMatchObject({ ok: true });
    expect(messagesPosts()[0]!.body).toEqual({
      requestId: REQUEST,
      text: QUESTION,
      draftRevision: null,
      recipientIds: RECIPIENTS,
    });
    expect(fake.provide).not.toHaveBeenCalled();
    expect(responderPosts()).toHaveLength(0);
  });

  it('still delivers the question to the partner when rate limited (3 answers per 10 s)', async () => {
    for (let i = 0; i < 3; i++) {
      const before = fake.calls.length;
      await invoke('svc:send', CHANNEL, `${REQUEST.slice(0, -1)}${i}`, QUESTION, null, RECIPIENTS, null, null);
      await waitForPath(`/v1/channels/${CHANNEL}/responder`, before);
    }
    expect(fake.provide).toHaveBeenCalledTimes(3);
    expect(responderPosts()).toHaveLength(3);

    // 4th question in the same window: the responder is rate limited -> message goes to the partner.
    const before = fake.calls.length;
    const res = await invoke('svc:send', CHANNEL, `${REQUEST.slice(0, -1)}9`, QUESTION, null, RECIPIENTS, null, null);
    expect(res).toMatchObject({ ok: true });
    expect(fake.provide).toHaveBeenCalledTimes(3);
    const sent = fake.calls.slice(before).find((c) => c.path === `/v1/channels/${CHANNEL}/messages`);
    expect(sent?.body).toMatchObject({ text: QUESTION, recipientIds: RECIPIENTS });
    await new Promise((r) => setTimeout(r, 20));
    expect(responderPosts()).toHaveLength(3);
  });

  it('does not answer non-question text or when no partner is busy', async () => {
    await invoke('svc:send', CHANNEL, REQUEST + '-edit', '请帮我改一下 README', null, RECIPIENTS, null, null);
    expect(fake.provide).not.toHaveBeenCalled();
    expect(messagesPosts()[0]!.body).toMatchObject({ recipientIds: RECIPIENTS });

    fake.reset();
    fake.setActivities([]);
    await invoke('svc:send', CHANNEL, REQUEST, QUESTION, null, RECIPIENTS, null, null);
    expect(fake.provide).not.toHaveBeenCalled();
    expect(messagesPosts()[0]!.body).toMatchObject({ recipientIds: RECIPIENTS });
  });

  it('leaves direct channels and messages without recipients untouched', async () => {
    fake.setTeamKind('direct');
    await invoke('svc:send', CHANNEL, REQUEST + '-direct', QUESTION, null, RECIPIENTS, null, null);
    expect(fake.provide).not.toHaveBeenCalled();
    expect(messagesPosts()[0]!.body).toMatchObject({ recipientIds: RECIPIENTS });
    fake.reset();
    await invoke('svc:send', CHANNEL, REQUEST, QUESTION, null, null, null, null);
    expect(fake.provide).not.toHaveBeenCalled();
    expect(messagesPosts()[0]!.body).toEqual({ requestId: REQUEST, text: QUESTION, draftRevision: null });
  });

  it('falls back to a normal send (with recipients) when the responder answer fails', async () => {
    fake.setProviderAnswer(async () => {
      throw new Error('down');
    });
    const res = await invoke('svc:send', CHANNEL, REQUEST, QUESTION, null, RECIPIENTS, null, null);
    expect(res).toMatchObject({ ok: true });
    const reply = await waitForPath(`/v1/channels/${CHANNEL}/responder`);
    // fallback text (steps) is posted so the user still gets an answer
    expect((reply.body as { model: string; text: string }).model).toBe('steps');
    expect((reply.body as { text: string }).text.length).toBeGreaterThan(0);
  });
});

// S177: svc:send mid-turn insert fallback.
describe('svc:send mid-turn insert (S177)', () => {
  it('sendToRun injected:false falls back to a normal POST /messages with recipientIds and no note:true', async () => {
    fake.client.activePartners.mockReturnValue(['codex']);
    fake.client.sendToRun.mockReturnValue({ injected: false });
    const res = await invoke('svc:send', CHANNEL, REQUEST, '顺便补充一条', null, ['codex'], null, null);
    expect(res).toMatchObject({ ok: true });
    expect(fake.client.sendToRun).toHaveBeenCalledWith(CHANNEL, 'codex', '顺便补充一条');
    const posts = messagesPosts();
    expect(posts).toHaveLength(1);
    expect(posts[0]!.body).toMatchObject({ requestId: REQUEST, text: '顺便补充一条', recipientIds: ['codex'] });
    expect(posts[0]!.body).not.toHaveProperty('note');
  });

  it('sendToRun injected:true stores the line as a note:true copy and queues no partner run', async () => {
    fake.client.activePartners.mockReturnValue(['deepseek']);
    fake.client.sendToRun.mockReturnValue({ injected: true });
    const res = await invoke('svc:send', CHANNEL, REQUEST, '顺便补充一条', null, ['deepseek'], null, null);
    expect(res).toMatchObject({ ok: true });
    expect(fake.provide).not.toHaveBeenCalled();
    const posts = messagesPosts();
    expect(posts).toHaveLength(1);
    expect(posts[0]!.body).toMatchObject({ requestId: REQUEST, text: '顺便补充一条', note: true });
  });

  it('partially injected: the remaining recipient is queued with recipientIds and no note', async () => {
    fake.client.activePartners.mockReturnValue(['deepseek', 'codex']);
    fake.client.sendToRun.mockReturnValueOnce({ injected: true }).mockReturnValueOnce({ injected: false });
    const res = await invoke('svc:send', CHANNEL, REQUEST, '顺便补充一条', null, ['deepseek', 'codex'], null, null);
    expect(res).toMatchObject({ ok: true });
    const posts = messagesPosts();
    expect(posts).toHaveLength(1);
    expect(posts[0]!.body).toMatchObject({ recipientIds: ['codex'] });
    expect(posts[0]!.body).not.toHaveProperty('note');
  });
});

describe('svc:send retry receipts (S252)', () => {
  const send = (recipients: string[] | null, text = '补充一段', channel = CHANNEL) =>
    invoke('svc:send', channel, REQUEST, text, 4, recipients, 'quoted', null);

  it('shares a concurrent direct send, then only replays the stored note after the run ends', async () => {
    fake.client.activePartners.mockReturnValue(['claude']);
    fake.client.sendToRun.mockReturnValue({ injected: true });
    const [a, b] = await Promise.all([send(null), send(null)]);
    expect(a).toMatchObject({ ok: true });
    expect(b).toEqual(a);
    expect(messagesPosts()).toHaveLength(1);
    fake.client.activePartners.mockReturnValue([]);
    expect(await send(null)).toEqual(a);
    expect(fake.client.sendToRun).toHaveBeenCalledTimes(1);
    expect(messagesPosts().map((p) => p.body)).toEqual(Array(2).fill({
      requestId: REQUEST, text: '补充一段', draftRevision: 4, replyToId: 'quoted', note: true,
    }));
  });

  it('keeps all individual outcomes after a lost reply and a changed active set', async () => {
    const wanted = ['claude', 'codex', 'deepseek', 'gemini'];
    fake.client.activePartners.mockReturnValue(wanted.slice(0, 3));
    fake.client.sendToRun.mockReturnValueOnce({ injected: true }).mockReturnValueOnce({ injected: false })
      .mockImplementationOnce(() => { throw new Error('closed'); });
    fake.client.request.mockRejectedValueOnce(new Error('OFFLINE'));
    expect(await send(wanted)).toMatchObject({ ok: false, code: 'OFFLINE' });
    const first = fake.client.request.mock.calls[0];
    expect(first[2]).toEqual({
      requestId: REQUEST, text: '补充一段', draftRevision: 4, replyToId: 'quoted',
      recipientIds: ['codex', 'deepseek', 'gemini'], injectedIds: ['claude'],
    });
    fake.client.activePartners.mockReturnValue(wanted);
    fake.client.sendToRun.mockReturnValue({ injected: true });
    expect(await send(wanted)).toMatchObject({ ok: true });
    expect(fake.client.request.mock.calls[1]).toEqual(first);
    expect(fake.client.activePartners).toHaveBeenCalledOnce();
    expect(fake.client.sendToRun).toHaveBeenCalledTimes(3);
  });

  it('preserves a note-only decision after a definite rejection without reinjecting', async () => {
    fake.client.activePartners.mockReturnValue(['claude']);
    fake.client.sendToRun.mockReturnValue({ injected: true });
    fake.client.request.mockRejectedValueOnce(Object.assign(new Error('INVALID'), { status: 400 }));
    expect(await send(['claude'])).toEqual({ ok: false, code: 'INVALID', status: 400 });
    expect(await send(['claude'])).toMatchObject({ ok: true });
    expect(fake.client.request.mock.calls[1]).toEqual(fake.client.request.mock.calls[0]);
    expect(fake.client.request.mock.calls[1][2]).toMatchObject({ note: true });
    expect(fake.client.sendToRun).toHaveBeenCalledOnce();
  });

  it('does not inject a retry of a normal send into a newly started run', async () => {
    fake.client.request.mockRejectedValueOnce(new Error('TIMEOUT'));
    expect(await send(['claude'])).toMatchObject({ ok: false });
    fake.client.activePartners.mockReturnValue(['claude']);
    expect(await send(['claude'])).toMatchObject({ ok: true });
    expect(fake.client.sendToRun).not.toHaveBeenCalled();
    expect(fake.client.request.mock.calls[1]).toEqual(fake.client.request.mock.calls[0]);
  });

  it('rejects different payloads on a reserved id before any extra delivery', async () => {
    fake.client.activePartners.mockReturnValue(['claude', 'codex']);
    const first = send(['claude']);
    const refused = { ok: false, code: 'REQUEST_ID_REUSED', status: 409 };
    expect(await send(['codex'])).toEqual(refused);
    expect(await first).toMatchObject({ ok: true });
    expect(await send(['claude'], '修改过')).toEqual(refused);
    expect(await send(['claude'], '补充一段', 'other')).toEqual(refused);
    expect(fake.client.request).toHaveBeenCalledOnce();
    expect(fake.client.sendToRun).toHaveBeenCalledOnce();
  });

  it('rejects blank text and empty or duplicate targets before injection', async () => {
    fake.client.activePartners.mockReturnValue(['claude']);
    for (const res of [await send([]), await send(['claude', 'claude']), await send(null, ' ')]) {
      expect(res).toEqual({ ok: false, code: 'INVALID' });
    }
    expect(fake.client.sendToRun).not.toHaveBeenCalled();
    expect(fake.client.request).not.toHaveBeenCalled();
  });

  it('a failed progress-question write never falls through to insertion or posts a double answer', async () => {
    const question = () => send(['claude'], '进度怎么样了？');
    fake.client.activePartners.mockReturnValue(['claude']);
    // A catalog read may precede the write. Fail exactly the message write.
    fake.failNextMessage();
    expect(await question()).toMatchObject({ ok: false, code: 'TIMEOUT' });
    expect(responderPosts()).toHaveLength(0);
    fake.setResponderState('off');
    expect(await question()).toMatchObject({ ok: true });
    await waitForPath(`/v1/channels/${CHANNEL}/responder`);
    expect(await question()).toMatchObject({ ok: true });
    for (const p of messagesPosts()) expect(p.body).toMatchObject({ recipientIds: ['claude'], note: true });
    expect(fake.client.sendToRun).not.toHaveBeenCalled();
    expect(fake.provide).toHaveBeenCalledOnce();
    expect(responderPosts()).toHaveLength(1);
  });
});
