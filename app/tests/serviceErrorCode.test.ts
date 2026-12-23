// @vitest-environment node
// S257 (review-0220-pack 中 7): the main process returns fixed error codes only.
// Fake local paths and a placeholder credential are planted in raw errors / import errors and
// must never show up in IPC results, service status payloads, console output or smoke reports.
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ControlSettingsStore } from '../src/main/control/settingsStore';

type Handler = (event: unknown, ...args: unknown[]) => unknown;

const fake = vi.hoisted(() => {
  const FAKE_PATH = 'C:\\Users\\fake-user\\AppData\\Roaming\\tellurion\\secret.db';
  const FAKE_TOKEN = 'sk-placeholder-0000000000000000';
  const RAW_ERROR = `spawn ${FAKE_PATH} ENOENT (token=${FAKE_TOKEN})`;
  const client = {
    request: vi.fn(),
    uploadBlob: vi.fn(),
    subscribe: vi.fn(),
    stop: vi.fn(),
  };
  const startLocal = vi.fn(async () => client);
  const handlers = new Map<string, Handler>();
  const reset = () => {
    client.request.mockReset();
    client.uploadBlob.mockReset();
    client.subscribe.mockReset();
    client.stop.mockReset();
    startLocal.mockReset();
    startLocal.mockImplementation(async () => client);
  };
  return { FAKE_PATH, FAKE_TOKEN, RAW_ERROR, client, startLocal, handlers, reset };
});

vi.mock('electron', () => ({
  app: { isPackaged: false, getPath: () => '/tmp/tellurion-user', getAppPath: () => '/tmp/tellurion-app' },
  safeStorage: {},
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
  createDesktopRun: () => ({
    stop: () => false,
    begin: () => undefined,
    send: vi.fn(),
    lastTrace: () => {
      throw new Error(fake.RAW_ERROR);
    },
  }),
}));
vi.mock('../src/main/control/nativeDesktop', () => ({ nativeDesktop: () => ({}) }));
vi.mock('../src/main/providers', () => ({
  bindPartnerRegistry: vi.fn(),
  cachedDeepseekBalance: vi.fn(),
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
vi.mock('../src/main/remoteCapture', () => ({ remoteCaptureCleanup: () => true, captureFrame: vi.fn(), remoteInput: vi.fn() }));
// Its first (empty) list would race with this file's one-shot replies.
vi.mock('../src/main/duty/dailyQuotaHoldSync', () => ({ createDailyQuotaHoldSync: () => ({ connect() {}, disconnect() {}, dispose() {} }) }));
vi.mock('../src/main/skills/skillStore', () => ({ createSkillStore: vi.fn() }));
vi.mock('../src/main/knowledge/rootsStore', () => ({ createKnowledgeRoots: vi.fn() }));
vi.mock('../src/main/toolDelivery', () => ({ createToolDelivery: vi.fn() }));
vi.mock('../../protocol/local.mjs', () => ({ startLocal: fake.startLocal }));
vi.mock('../src/main/attachments/attachmentIpc', () => ({ getAttachmentController: () => null }));

const win = { webContents: { send: vi.fn() }, isDestroyed: () => false };

async function freshService() {
  vi.resetModules();
  fake.handlers.clear();
  return import('../src/main/service');
}

function call(channel: string, ...args: unknown[]): Promise<unknown> {
  const handler = fake.handlers.get(channel);
  expect(handler, channel).toBeDefined();
  return Promise.resolve(handler!(win, ...args));
}

function loggedText(log: ReturnType<typeof vi.spyOn>): string {
  return log.mock.calls.map((c: unknown[]) => c.map((x) => String(x)).join(' ')).join('\n');
}

describe('S257 call / localCall fixed error codes', () => {
  let service: Awaited<ReturnType<typeof freshService>>;
  beforeAll(async () => {
    service = await freshService();
    service.registerServiceIpc(() => win as never, {} as ControlSettingsStore);
    await service.startService();
  });
  afterAll(async () => {
    await service.stopService();
  });
  beforeEach(() => {
    fake.reset();
    win.webContents.send.mockClear();
  });

  it('binds desktop imports to a picked source and explicit preview scope, with no fallback to all', async () => {
    const { dialog } = await import('electron');
    vi.mocked(dialog.showOpenDialog).mockResolvedValue({ canceled: false, filePaths: [fake.FAKE_PATH] });
    const picked = await call('svc:importPick') as { data: { token: string } };
    const token = picked.data.token;
    const id = 'hm-' + 'c'.repeat(64);
    const chosen = { previewId: 'pre', teamIds: [id] };
    for (const bad of [undefined, null, [], {}, { ...chosen, path: 'new.db' }, { ...chosen, previewId: '../bad' },
      { ...chosen, memberPolicy: 'manual', extra: false },
      ...[null, undefined, true, 'invalid', '', 1].map(memberPolicy => ({ ...chosen, memberPolicy })),
      ...[[], [id, id], ['name'], [null], [id.toUpperCase()], Array(4097).fill(id)].map(teamIds => ({ ...chosen, teamIds }))]) {
      expect(await call('svc:importStart', token, 'apply', false, bad)).toEqual({ ok: false, code: 'INVALID' });
    }
    expect(await call('svc:importStart', token, 'pre', true, chosen)).toEqual({ ok: false, code: 'INVALID' });
    expect(await call('svc:importStart', 'expired', 'apply', false, chosen)).toEqual({ ok: false, code: 'INVALID' });
    expect(await fake.handlers.get('svc:importStart')!({}, token, 'apply', false, chosen)).toEqual({ ok: false, code: 'FORBIDDEN' });
    expect(fake.client.request).not.toHaveBeenCalled();
    await call('svc:importStart', token, 'pre', true);
    expect(fake.client.request).toHaveBeenCalledWith('/v1/imports/housemates', 'POST', { requestId: 'pre', sourcePath: fake.FAKE_PATH, preview: true });
    await call('svc:importStart', token, 'apply', false, chosen);
    expect(fake.client.request).toHaveBeenCalledWith('/v1/imports/housemates', 'POST', {
      requestId: 'apply', sourcePath: fake.FAKE_PATH, preview: false, selection: chosen,
    });
    for (const memberPolicy of ['manual', 'match']) {
      const selection = { ...chosen, memberPolicy };
      await call('svc:importStart', token, memberPolicy, false, selection);
      expect(fake.client.request).toHaveBeenCalledWith('/v1/imports/housemates', 'POST', {
        requestId: memberPolicy, sourcePath: fake.FAKE_PATH, preview: false, selection,
      });
    }
    await call('svc:importPick');
    expect(await call('svc:importStart', token, 'new', false, chosen)).toEqual({ ok: false, code: 'INVALID' });
  });

  it('call: raw error text with fake path and placeholder credential becomes ERROR', async () => {
    fake.client.request.mockRejectedValueOnce(Object.assign(new Error(fake.RAW_ERROR), { status: 500 }));
    const result = await call('svc:health');
    expect(result).toEqual({ ok: false, code: 'ERROR', status: 500 });
    const json = JSON.stringify(result);
    expect(json).not.toContain('fake-user');
    expect(json).not.toContain('secret.db');
    expect(json).not.toContain(fake.FAKE_TOKEN);
  });

  it('call: keeps fixed service codes and status unchanged', async () => {
    fake.client.request.mockRejectedValueOnce(Object.assign(new Error('REVISION_CONFLICT'), { status: 409 }));
    await expect(call('svc:health')).resolves.toEqual({ ok: false, code: 'REVISION_CONFLICT', status: 409 });
  });

  it('call: transport failures map to fixed NETWORK / TIMEOUT / HTTP codes', async () => {
    fake.client.request.mockRejectedValueOnce(new TypeError('fetch failed'));
    await expect(call('svc:health')).resolves.toEqual({ ok: false, code: 'NETWORK' });
    fake.client.request.mockRejectedValueOnce(Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' }));
    await expect(call('svc:health')).resolves.toEqual({ ok: false, code: 'TIMEOUT' });
    fake.client.request.mockRejectedValueOnce(Object.assign(new Error('HTTP 503'), { status: 503 }));
    await expect(call('svc:health')).resolves.toEqual({ ok: false, code: 'HTTP_503', status: 503 });
  });

  it('localCall: raw desktop error text becomes ERROR', async () => {
    const result = await call('control:lastTrace', 'general');
    expect(result).toEqual({ ok: false, code: 'ERROR' });
    const json = JSON.stringify(result);
    expect(json).not.toContain('fake-user');
    expect(json).not.toContain('secret.db');
    expect(json).not.toContain(fake.FAKE_TOKEN);
  });
});

describe('S257 offline status', () => {
  it('startService failure stores a fixed reason and broadcasts no raw text', async () => {
    fake.reset();
    fake.startLocal.mockRejectedValueOnce(new Error(fake.RAW_ERROR));
    const service = await freshService();
    service.registerServiceIpc(() => win as never, {} as ControlSettingsStore);
    win.webContents.send.mockClear();
    await service.startService();
    const status = await Promise.resolve(fake.handlers.get('svc:status')!(win));
    expect(status).toEqual({ state: 'offline', reason: 'start_failed' });
    const json = JSON.stringify({ status, sends: win.webContents.send.mock.calls });
    expect(json).not.toContain('fake-user');
    expect(json).not.toContain('secret.db');
    expect(json).not.toContain(fake.FAKE_TOKEN);
    await service.stopService();
  });
});

describe('S257 smoke reports', () => {
  it('runSmoke offline output filters status fields', async () => {
    fake.reset();
    fake.startLocal.mockRejectedValueOnce(new Error(fake.RAW_ERROR));
    const service = await freshService();
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    try {
      await expect(service.runSmoke()).resolves.toBe(1);
      const text = loggedText(log);
      expect(text).not.toContain('fake-user');
      expect(text).not.toContain('secret.db');
      expect(text).not.toContain(fake.FAKE_TOKEN);
      expect(JSON.parse(String(log.mock.calls[0]![0]))).toEqual({
        ok: false,
        status: { state: 'offline', reason: 'start_failed' },
      });
    } finally {
      log.mockRestore();
    }
  });

  it('runSmoke catch output is a fixed code only', async () => {
    fake.reset();
    const service = await freshService();
    fake.client.request.mockRejectedValueOnce(new Error(fake.RAW_ERROR));
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    try {
      await expect(service.runSmoke()).resolves.toBe(1);
      const text = loggedText(log);
      expect(text).not.toContain('fake-user');
      expect(text).not.toContain(fake.FAKE_TOKEN);
      expect(JSON.parse(String(log.mock.calls.at(-1)![0]))).toEqual({ ok: false, code: 'ERROR' });
    } finally {
      log.mockRestore();
    }
  });

  it('runImportSmoke report sanitizes service error text and never echoes the source path', async () => {
    fake.reset();
    const service = await freshService();
    fake.client.request.mockImplementation(async (path: unknown) => {
      if (path === '/v1/imports/housemates' || String(path).startsWith('/v1/imports/housemates/')) {
        return { state: 'done', error: fake.RAW_ERROR, teams: [] };
      }
      if (path === '/v1/channels') return { items: [] };
      return {};
    });
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    try {
      await expect(service.runImportSmoke(fake.FAKE_PATH)).resolves.toBe(0);
      const text = loggedText(log);
      expect(text).not.toContain('fake-user');
      expect(text).not.toContain('secret.db');
      expect(text).not.toContain(fake.FAKE_TOKEN);
      const report = JSON.parse(String(log.mock.calls.at(-1)![0]));
      expect(report.ok).toBe(true);
      expect(report.preview.error).toBe('ERROR');
      expect(report.imported.error).toBe('ERROR');
      expect(report.again.error).toBe('ERROR');
    } finally {
      log.mockRestore();
    }
  });

  it('runImportSmoke catch output is a fixed code only', async () => {
    fake.reset();
    const service = await freshService();
    fake.client.request.mockRejectedValueOnce(new Error(fake.RAW_ERROR));
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    try {
      await expect(service.runImportSmoke(fake.FAKE_PATH)).resolves.toBe(1);
      const text = loggedText(log);
      expect(text).not.toContain('fake-user');
      expect(text).not.toContain(fake.FAKE_TOKEN);
      expect(JSON.parse(String(log.mock.calls.at(-1)![0]))).toEqual({ ok: false, code: 'ERROR' });
    } finally {
      log.mockRestore();
    }
  });
});

describe('S440 session changes', () => {
  it('distinguishes an old session acknowledgement from a rejected offline send', async () => {
    fake.reset();
    const service = await freshService();
    service.registerServiceIpc(() => win as never, {} as ControlSettingsStore);
    const send = () => call('svc:send', 'team', 'send-440', 'hi', null, ['claude'], null, null);
    expect(await send()).toMatchObject({ ok:false, code:'OFFLINE' });
    await service.startService();
    let resolve!: (event: object) => void;
    fake.client.request.mockImplementation((path, method) => method === 'POST' && path.endsWith('/messages')
      ? new Promise(r => { resolve = r; }) : Promise.resolve({items:[]}));
    const pending = send();
    await vi.waitFor(() => expect(resolve).toBeTypeOf('function'));
    await service.stopService();
    resolve({id:'stored'});
    expect(await pending).toMatchObject({ ok:false, code:'SEND_UNKNOWN' });
  });

  it('publishes renewal and keeps the rebuilt identity after a bind failure', async () => {
    fake.reset();
    const pin = 'a'.repeat(32);
    const next = { state:'valid', pin:'b'.repeat(32), rePairRequired:true };
    const listen = vi.fn(async () => ({state:{enabled:true}, close:vi.fn()}));
    vi.doMock('../src/main/phone/gateway', () => ({listenPhone: listen}));
    vi.doMock('../src/main/phone/tailscale', () => ({privateNetwork: async () => ({})}));
    vi.doMock('../src/main/phone/identity', () => ({
      identity: async () => ({renewalDue: () => true}),
      phoneIdentityStatus: async () => ({pin}),
      rebuildPhoneIdentity: async () => next,
    }));
    const service = await freshService();
    service.registerServiceIpc(() => win as never, {} as ControlSettingsStore);
    await service.startService();
    fake.client.request.mockResolvedValue({items:[]});
    vi.useFakeTimers();
    try {
      expect(await call('svc:phoneLink','start')).toMatchObject({ok:true});
      win.webContents.send.mockClear();
      await vi.advanceTimersByTimeAsync(3600000);
      expect(listen).toHaveBeenCalledTimes(2);
      expect(win.webContents.send).toHaveBeenCalledWith('svc:phoneIdentityChanged');
      win.webContents.send.mockClear();
      listen.mockRejectedValueOnce(new Error('bind failed'));
      expect(await call('svc:rebuildPhoneIdentity',pin)).toEqual({ok:true,data:{identity:next,listener:{enabled:false}}});
      expect(win.webContents.send).toHaveBeenCalledWith('svc:phoneIdentityChanged');
      expect(await call('svc:phoneLink','read')).toEqual({ok:true,data:{enabled:false}});
    } finally {
      vi.useRealTimers();
      await service.stopService();
      vi.doUnmock('../src/main/phone/gateway');
      vi.doUnmock('../src/main/phone/tailscale');
      vi.doUnmock('../src/main/phone/identity');
    }
  });
});

describe('S432 restart budget', () => {
  it.each(['limit', 'Profile unavailable', 'Incompatible service', 'quit'])('handles %s', async mode => {
    fake.reset();
    const service = await freshService();
    service.registerServiceIpc(() => win as never, {} as ControlSettingsStore);
    vi.useFakeTimers();
    try {
      let die!: () => void;
      const session = { ...fake.client, closed: new Promise<void>(resolve => { die = resolve; }) };
      fake.startLocal.mockResolvedValueOnce(session);
      await service.startService();
      fake.startLocal.mockRejectedValue(new Error(mode));
      die();
      await vi.advanceTimersByTimeAsync(999);
      expect(fake.startLocal).toHaveBeenCalledTimes(1);
      if (mode === 'quit') await service.stopService();
      await vi.advanceTimersByTimeAsync(1);
      if (mode === 'limit') {
        expect(await call('svc:status')).toEqual({ state:'reconnecting', attempt:2 });
        await vi.advanceTimersByTimeAsync(3000);
        expect(await call('svc:status')).toEqual({ state:'reconnecting', attempt:3 });
        await vi.advanceTimersByTimeAsync(10000);
        expect(await call('svc:status')).toEqual({ state:'reconnect_failed', reason:'retry_limit' });
        expect(await call('svc:reconnect')).toBe(true);
        expect(await call('svc:reconnect')).toBe(false);
        fake.startLocal.mockResolvedValue(fake.client);
        await vi.advanceTimersByTimeAsync(1);
        expect(await call('svc:status')).toEqual({ state:'ready' });
      } else {
        await vi.advanceTimersByTimeAsync(30000);
        expect(fake.startLocal).toHaveBeenCalledTimes(mode === 'quit' ? 1 : 2);
        if (mode !== 'quit') expect(await call('svc:status')).toEqual({ state:'reconnect_failed', reason:'incompatible_or_locked' });
      }
    } finally {
      await service.stopService();
      vi.useRealTimers();
    }
  });
});
