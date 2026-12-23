// @vitest-environment node
// S214 B2/B3: control:lastTrace / control:discardTrace / control:draftSkill main-process handlers
// (sender check, argument validation, privacy: only the reviewed steps are sent to the model).
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { IpcMainInvokeEvent } from 'electron';
import type { ControlSettingsStore } from '../src/main/control/settingsStore';
import type { DesktopTrace, DesktopTraceReviewInput } from '../src/shared/control/desktopTrace';

type Handler = (event: unknown, ...args: unknown[]) => unknown;
type TraceState = { value: DesktopTrace | null; channel: string };

const fake = vi.hoisted(() => {
  const handlers = new Map<string, Handler>();
  const state: TraceState = { value: null, channel: '' };
  const providers: { providers: Record<string, unknown>; views: Array<{ id: string; kind: string; hasKey: boolean }>; partnerKey: string } = {
    providers: {},
    views: [],
    partnerKey: 'pk-test',
  };
  const client = {
    request: vi.fn(async (path: string) => {
      if (path === '/v1/partners') return { items: [] as Array<{ id: string; kind: string }> };
      if (path === '/v1/channels') return { items: [] as Array<{ id: string; responder?: string }> };
      return {};
    }),
    subscribe: vi.fn(),
    stop: vi.fn(),
  };
  const desktop = {
    stop: vi.fn(() => false),
    send: vi.fn(),
    begin: vi.fn(),
    pendingInput: vi.fn((_id: string, _version: string) => ({ text: '测试输入', expiresAt: 100 })),
    lastTrace: vi.fn((channelId: string) => (state.channel === channelId ? state.value : null)),
    discardTrace: vi.fn((channelId: string) => {
      if (state.channel !== channelId || state.value === null) return false;
      state.value = null;
      state.channel = '';
      return true;
    }),
  };
  const provide = vi.fn(async (..._args: unknown[]) => ({ text: '' }));
  const startLocal = vi.fn(async () => client);
  const resetState = (): void => {
    state.value = null;
    state.channel = '';
    providers.providers = {};
    providers.views = [];
    provide.mockReset();
    provide.mockImplementation(async () => ({ text: '' }));
    desktop.pendingInput.mockClear();
    desktop.lastTrace.mockClear();
    desktop.discardTrace.mockClear();
    client.request.mockReset();
    client.request.mockImplementation(async (path: string) => {
      if (path === '/v1/partners') return { items: Object.keys(providers.providers).map(id => ({ id, kind: 'builtin' })) };
      if (path === '/v1/channels') return { items: [] };
      return {};
    });
  };
  return { handlers, state, providers, client, desktop, provide, startLocal, resetState };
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
  createDesktopRun: () => fake.desktop,
}));
vi.mock('../src/main/control/nativeDesktop', () => ({ nativeDesktop: () => ({}) }));
vi.mock('../src/main/providers', () => ({
  bindPartnerRegistry: vi.fn(),
  // No workers on startup. Only the fake model is enabled for these direct-call tests.
  dispatchEnabled: () => registered,
  providerStore: () => ({ ...fake.providers, views: () => fake.providers.views }),
  refreshPartnerKeys: vi.fn(),
}));
vi.mock('../../protocol/providers.mjs', () => ({ provide: fake.provide }));
vi.mock('../src/main/petAsks', () => ({
  countAsks: () => 0,
  createPulse: () => ({ schedule: vi.fn(), stop: vi.fn(), current: () => null, onEvent: vi.fn() }),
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
const CHANNEL = 'd-abc123';

const TRACE: DesktopTrace = {
  version: 1,
  userText: '在记事本里打字',
  partnerId: 'deepseek',
  targetProgram: 'notepad.exe',
  startedAt: 1000,
  durationMs: 1200,
  truncated: false,
  steps: [
    { index: 0, atMs: 0, tool: 'desktop_windows', ok: true, summary: '查看可用窗口', detail: '可用窗口：记事本' },
    { index: 1, atMs: 200, tool: 'desktop_focus', ok: true, summary: '把目标窗口切到前台' },
  ],
};

const REVIEW: DesktopTraceReviewInput = {
  steps: [
    { tool: 'desktop_windows', ok: true, summary: '查看可用窗口', detail: '可用窗口：记事本【保留】' },
    { tool: 'desktop_focus', ok: true, summary: '把目标窗口切到前台' },
  ],
};

const GOOD_DRAFT = JSON.stringify({
  name: 'open-notepad',
  description: '打开记事本并查看窗口',
  content: '# 步骤\n1. 先看可用窗口（`desktop_windows`）\n2. 切到目标窗口（`desktop_focus`）',
});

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

function setTrace(trace: DesktopTrace | null, channel = CHANNEL): void {
  fake.state.value = trace;
  fake.state.channel = trace ? channel : '';
}

beforeAll(async () => {
  await loadService();
});
beforeEach(() => {
  fake.resetState();
});

describe('control:pendingInput (S321)', () => {
  const id = 'e3e53c08-d213-43b6-a30f-1b36b36c378c';
  const version = 'd'.repeat(64);
  it('only the main window can request the literal for one exact version', async () => {
    const handler = fake.handlers.get('control:pendingInput')!;
    expect(handler({}, id, version)).toBeNull();
    for (const args of [[], [id], ['not-an-id', version], [id, 'old'], [id, {}], [id, version, 'extra']])
      await expect(callSvc('control:pendingInput', ...args)).resolves.toBeNull();
    expect(fake.desktop.pendingInput).not.toHaveBeenCalled();
    await expect(callSvc('control:pendingInput', id, version)).resolves.toEqual({ text: '测试输入', expiresAt: 100 });
    expect(fake.desktop.pendingInput).toHaveBeenCalledWith(id, version);
    expect(fake.client.request).not.toHaveBeenCalled();
  });
});

describe('control:lastTrace (S214 B2)', () => {
  it('returns the main-process trace for a valid channel id', async () => {
    setTrace(TRACE);
    await expect(callSvc('control:lastTrace', CHANNEL)).resolves.toEqual({ ok: true, data: TRACE });
    expect(fake.desktop.lastTrace).toHaveBeenCalledWith(CHANNEL);
  });

  it('returns null data when there is no trace for the channel', async () => {
    await expect(callSvc('control:lastTrace', CHANNEL)).resolves.toEqual({ ok: true, data: null });
    setTrace(TRACE);
    await expect(callSvc('control:lastTrace', 'd-other')).resolves.toEqual({ ok: true, data: null });
  });

  it('rejects wrong senders and bad arguments', async () => {
    const handler = fake.handlers.get('control:lastTrace')!;
    await expect(Promise.resolve(handler({}, CHANNEL))).resolves.toEqual({ ok: false, code: 'FORBIDDEN' });
    for (const bad of [[], ['bad/channel'], [''], ['a'.repeat(129)], [42], [CHANNEL, 'extra']]) {
      await expect(callSvc('control:lastTrace', ...bad)).resolves.toEqual({ ok: false, code: 'INVALID' });
    }
    expect(fake.desktop.lastTrace).not.toHaveBeenCalled();
  });
});

describe('control:discardTrace (S214 B2)', () => {
  it('discards the trace for the channel and reports whether anything was discarded', async () => {
    setTrace(TRACE);
    await expect(callSvc('control:discardTrace', CHANNEL)).resolves.toEqual({ ok: true, data: true });
    await expect(callSvc('control:discardTrace', CHANNEL)).resolves.toEqual({ ok: true, data: false });
    await expect(callSvc('control:lastTrace', CHANNEL)).resolves.toEqual({ ok: true, data: null });
  });

  it('rejects wrong senders and bad arguments', async () => {
    setTrace(TRACE);
    const handler = fake.handlers.get('control:discardTrace')!;
    await expect(Promise.resolve(handler({}, CHANNEL))).resolves.toEqual({ ok: false, code: 'FORBIDDEN' });
    for (const bad of [[], ['bad/channel'], [undefined], [CHANNEL, 1]]) {
      await expect(callSvc('control:discardTrace', ...bad)).resolves.toEqual({ ok: false, code: 'INVALID' });
    }
    expect(fake.desktop.discardTrace).not.toHaveBeenCalled();
  });
});

describe('control:draftSkill (S214 B3)', () => {
  it('drafts with the task partner model, sending only the reviewed steps inside <trace>', async () => {
    setTrace(TRACE);
    fake.providers.providers = { deepseek: { billing: 'api', apiKey: 'sk-test', model: null, effort: null } };
    fake.provide.mockResolvedValueOnce({ text: GOOD_DRAFT });

    const res = await callSvc('control:draftSkill', CHANNEL, REVIEW);
    expect(res).toEqual({
      ok: true,
      data: {
        name: 'open-notepad',
        description: '打开记事本并查看窗口',
        content: '# 步骤\n1. 先看可用窗口（`desktop_windows`）\n2. 切到目标窗口（`desktop_focus`）',
        provider: 'deepseek',
        valid: true,
      },
    });
    expect(fake.provide).toHaveBeenCalledTimes(1);
    const [job, cfg] = fake.provide.mock.calls[0] as [Record<string, unknown>, Record<string, unknown>];
    expect(job.partnerId).toBe('deepseek');
    expect(job.model).toBe('deepseek-flash');
    expect(job.effort).toBe('low');
    expect(cfg).toEqual({ billing: 'api', apiKey: 'sk-test', model: null, effort: null });
    const messages = job.messages as Array<{ role: string; content: string }>;
    expect(messages.map((m) => m.role)).toEqual(['system', 'user']);
    expect(messages[0].content).toContain('只输出一个 JSON 对象');
    expect(messages[1].content).toContain('<trace>');
    expect(messages[1].content).toContain('可用窗口：记事本【保留】');
    expect(messages[1].content).toContain('把目标窗口切到前台');
  });

  it('never sends a step the user removed or fields the user masked (the review payload is the only input)', async () => {
    setTrace({
      ...TRACE,
      steps: [
        { index: 0, atMs: 0, tool: 'desktop_type', ok: true, summary: '在窗口里输入文字', input: '机密密码' },
        { index: 1, atMs: 100, tool: 'desktop_look', ok: true, summary: '查看窗口控件', detail: '控件 button「私人文件.txt」' },
      ],
    });
    fake.providers.providers = { deepseek: { billing: 'api', apiKey: 'sk-test', model: 'deepseek-chat', effort: 'high' } };
    fake.provide.mockResolvedValueOnce({ text: GOOD_DRAFT });

    const reviewed: DesktopTraceReviewInput = {
      steps: [{ tool: 'desktop_type', ok: true, summary: '在窗口里输入文字' }],
    };
    await expect(callSvc('control:draftSkill', CHANNEL, reviewed)).resolves.toMatchObject({ ok: true });
    const [job] = fake.provide.mock.calls[0] as [Record<string, unknown>];
    expect(job.model).toBe('deepseek-chat');
    expect(job.effort).toBe('high');
    const user = (job.messages as Array<{ content: string }>)[1].content;
    expect(user).toContain('在窗口里输入文字');
    expect(user).not.toContain('机密密码');
    expect(user).not.toContain('私人文件.txt');
    expect(user).not.toContain('desktop_look');
  });

  it('uses the configured custom API partner by its id (cfg = {partner, partnerKey})', async () => {
    const custom = 'custom-abc_1';
    setTrace({ ...TRACE, partnerId: custom });
    fake.client.request.mockImplementation(async (path: string) => {
      if (path === '/v1/partners') return { items: [{ id: custom, kind: 'api', name: 'My API' }] };
      if (path === '/v1/channels') return { items: [{ id: CHANNEL }] };
      return {};
    });
    fake.provide.mockResolvedValueOnce({ text: GOOD_DRAFT });

    await expect(callSvc('control:draftSkill', CHANNEL, REVIEW)).resolves.toMatchObject({
      ok: true,
      data: { provider: custom },
    });
    const [job, cfg] = fake.provide.mock.calls[0] as [Record<string, unknown>, Record<string, unknown>];
    expect(job.partnerId).toBe(custom);
    expect(cfg).toEqual({ partner: { id: custom, kind: 'api', name: 'My API' }, partnerKey: 'pk-test' });
  });

  it('falls back to the team responder model (API providers only) when the task partner is unavailable', async () => {
    setTrace({ ...TRACE, partnerId: 'custom-gone' });
    fake.providers.providers = { deepseek: { billing: 'api', apiKey: 'sk-test' }, claude: { billing: 'cli', path: 'claude' } };
    fake.providers.views = [
      { id: 'deepseek', kind: 'api', hasKey: true },
      { id: 'claude', kind: 'cli', hasKey: true },
    ];
    fake.provide.mockResolvedValueOnce({ text: GOOD_DRAFT });

    await expect(callSvc('control:draftSkill', CHANNEL, REVIEW)).resolves.toMatchObject({
      ok: true,
      data: { provider: 'deepseek' },
    });
    expect(fake.provide).toHaveBeenCalledTimes(1);
    const [job] = fake.provide.mock.calls[0] as [Record<string, unknown>];
    expect(job.partnerId).toBe('deepseek');
    expect(job.model).toBe('deepseek-flash');
  });

  it('does not call a CLI partner for the draft', async () => {
    setTrace({ ...TRACE, partnerId: 'claude' });
    fake.providers.providers = { claude: { billing: 'cli', path: 'claude' } };
    fake.providers.views = [{ id: 'claude', kind: 'cli', hasKey: true }];
    await expect(callSvc('control:draftSkill', CHANNEL, REVIEW)).resolves.toEqual({ ok: false, code: 'NO_PROVIDER' });
    expect(fake.provide).not.toHaveBeenCalled();
  });

  it('returns NO_TRACE when there is no trace or no successful step for the channel', async () => {
    await expect(callSvc('control:draftSkill', CHANNEL, REVIEW)).resolves.toEqual({ ok: false, code: 'NO_TRACE' });
    expect(fake.provide).not.toHaveBeenCalled();
  });

  it('returns NO_PROVIDER / UNPARSED / FAILED with no trace content in the reply', async () => {
    setTrace(TRACE);
    await expect(callSvc('control:draftSkill', CHANNEL, REVIEW)).resolves.toEqual({ ok: false, code: 'NO_PROVIDER' });

    fake.providers.providers = { deepseek: { billing: 'api', apiKey: 'sk-test' } };
    fake.provide.mockResolvedValueOnce({ text: '对不起，我无法整理' });
    await expect(callSvc('control:draftSkill', CHANNEL, REVIEW)).resolves.toEqual({ ok: false, code: 'UNPARSED' });

    fake.provide.mockRejectedValueOnce(new Error('NETWORK 记事本 secret'));
    await expect(callSvc('control:draftSkill', CHANNEL, REVIEW)).resolves.toEqual({ ok: false, code: 'FAILED' });
  });

  it('rejects invalid review payloads and wrong senders without calling any model', async () => {
    setTrace(TRACE);
    fake.providers.providers = { deepseek: { billing: 'api', apiKey: 'sk-test' } };
    const badPayloads: unknown[] = [
      undefined,
      null,
      {},
      { steps: [] },
      { steps: 'abc' },
      { steps: [null] },
      { steps: [{ tool: 'desktop_look', ok: true, summary: '' }] },
      { steps: [{ tool: '', ok: true, summary: 'x' }] },
      { steps: [{ tool: 'desktop_look', ok: 'yes', summary: 'x' }] },
      { steps: Array.from({ length: 101 }, () => ({ tool: 'desktop_look', ok: true, summary: 'x' })) },
    ];
    for (const bad of badPayloads) {
      await expect(callSvc('control:draftSkill', CHANNEL, bad)).resolves.toEqual({ ok: false, code: 'INVALID' });
    }
    await expect(callSvc('control:draftSkill', 'bad/channel', REVIEW)).resolves.toEqual({ ok: false, code: 'INVALID' });
    const handler = fake.handlers.get('control:draftSkill')!;
    await expect(Promise.resolve(handler({}, CHANNEL, REVIEW))).resolves.toEqual({ ok: false, code: 'FORBIDDEN' });
    await expect(Promise.resolve(handler({}, CHANNEL, { steps: [] }))).resolves.toEqual({ ok: false, code: 'FORBIDDEN' });
    expect(fake.provide).not.toHaveBeenCalled();
  });
});
