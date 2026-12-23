// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RemoteState } from '../../protocol/index';
import {
  createRemoteStrip,
  destroyRemoteStrip,
  registerRemoteStripIpc,
  remoteStripWindow,
  remoteStripShows,
  dismissRemoteRequest,
  REMOTE_STRIP_HEIGHT,
  REMOTE_STRIP_MAX_HEIGHT,
  REMOTE_STRIP_MIN_HEIGHT,
  REMOTE_STRIP_POLL_MS,
  REMOTE_STRIP_WIDTH,
} from '../src/main/remoteStrip';

interface FakeWebContents {
  isLoadingMainFrame(): boolean;
  sent: Array<{ channel: string; payload: unknown }>;
  windowOpenHandler: unknown;
  navHandlers: Array<(event: { preventDefault(): void }) => void>;
  send(channel: string, payload: unknown): void;
  setWindowOpenHandler(handler: unknown): void;
  on(event: string, listener: (event: { preventDefault(): void }) => void): void;
}

interface FakeWindow {
  options: Record<string, unknown>;
  webContents: FakeWebContents;
  bounds: { x: number; y: number; width: number; height: number };
  visible: boolean;
  destroyed: boolean;
  showInactiveCount: number;
  hideCount: number;
  destroyCount: number;
  alwaysOnTop: Array<{ flag: boolean; level?: string }>;
  visibleOnAllWorkspaces: boolean;
  handlers: Map<string, Array<(...args: any[]) => unknown>>;
  emit(event: string, ...args: unknown[]): void;
  getBounds(): { x: number; y: number; width: number; height: number };
  setBounds(next: { x?: number; y?: number; width?: number; height?: number }): void;
  isVisible(): boolean;
  isDestroyed(): boolean;
  showInactive(): void;
  show(): void;
  hide(): void;
  destroy(): void;
}

const fake = vi.hoisted(() => ({
  windows: [] as FakeWindow[],
  handlers: new Map<string, (event: unknown, ...args: unknown[]) => unknown>(),
  workArea: { x: 0, y: 0, width: 1920, height: 1080 },
  exposed: {} as Record<string, unknown>,
  online: true,
  client: null as unknown,
  rendererInvokeCalls: [] as unknown[][],
  rendererInvokeResult: { ok: true, data: null } as unknown,
  rendererOnCalls: [] as Array<{ channel: string; handler: (...args: any[]) => void }>,
  rendererRemoveCalls: [] as Array<{ channel: string; handler: (...args: any[]) => void }>,
}));

vi.mock('electron', () => {
  class FakeBrowserWindow {
    options: Record<string, unknown>;
    webContents: FakeWebContents;
    bounds: { x: number; y: number; width: number; height: number };
    visible = false;
    destroyed = false;
    showInactiveCount = 0;
    hideCount = 0;
    destroyCount = 0;
    alwaysOnTop: Array<{ flag: boolean; level?: string }> = [];
    visibleOnAllWorkspaces = false;
    handlers = new Map<string, Array<(...args: any[]) => unknown>>();

    constructor(options: Record<string, unknown>) {
      this.options = options;
      const x = typeof options.x === 'number' ? options.x : 0;
      const y = typeof options.y === 'number' ? options.y : 0;
      const width = typeof options.width === 'number' ? options.width : 0;
      const height = typeof options.height === 'number' ? options.height : 0;
      this.bounds = { x, y, width, height };
      const webContents: FakeWebContents = {
        isLoadingMainFrame: () => false,
        sent: [],
        windowOpenHandler: null,
        navHandlers: [],
        send: (channel, payload) => {
          webContents.sent.push({ channel, payload });
        },
        setWindowOpenHandler: (handler) => {
          webContents.windowOpenHandler = handler;
        },
        on: (event, listener) => {
          if (event === 'will-navigate') webContents.navHandlers.push(listener);
        },
      };
      this.webContents = webContents;
      fake.windows.push(this as unknown as FakeWindow);
    }

    on(event: string, listener: (...args: any[]) => unknown): this {
      const list = this.handlers.get(event) ?? [];
      list.push(listener);
      this.handlers.set(event, list);
      return this;
    }

    once(event: string, listener: (...args: any[]) => unknown): this {
      return this.on(event, listener);
    }

    emit(event: string, ...args: unknown[]): void {
      for (const listener of this.handlers.get(event) ?? []) listener(...args);
    }

    setAlwaysOnTop(flag: boolean, level?: string): void {
      this.alwaysOnTop.push(level === undefined ? { flag } : { flag, level });
    }

    setVisibleOnAllWorkspaces(flag: boolean): void {
      this.visibleOnAllWorkspaces = flag;
    }

    getBounds(): { x: number; y: number; width: number; height: number } {
      return { ...this.bounds };
    }

    setBounds(next: { x?: number; y?: number; width?: number; height?: number }): void {
      this.bounds = { ...this.bounds, ...next };
    }

    isVisible(): boolean {
      return this.visible;
    }

    isDestroyed(): boolean {
      return this.destroyed;
    }

    showInactive(): void {
      this.visible = true;
      this.showInactiveCount += 1;
    }

    show(): void {
      this.visible = true;
    }

    hide(): void {
      this.visible = false;
      this.hideCount += 1;
    }

    destroy(): void {
      this.destroyed = true;
      this.visible = false;
      this.destroyCount += 1;
    }
  }

  return {
    BrowserWindow: FakeBrowserWindow,
    screen: {
      getPrimaryDisplay: () => ({ workArea: { ...fake.workArea } }),
    },
    ipcMain: {
      handle: (name: string, handler: (event: unknown, ...args: unknown[]) => unknown) => {
        fake.handlers.set(name, handler);
      },
      removeHandler: (name: string) => {
        fake.handlers.delete(name);
      },
    },
    contextBridge: {
      exposeInMainWorld: (key: string, api: unknown) => {
        fake.exposed[key] = api;
      },
    },
    ipcRenderer: {
      invoke: (...args: unknown[]) => {
        fake.rendererInvokeCalls.push(args);
        return Promise.resolve(fake.rendererInvokeResult);
      },
      on: (channel: string, handler: (...args: any[]) => void) => {
        fake.rendererOnCalls.push({ channel, handler });
      },
      removeListener: (channel: string, handler: (...args: any[]) => void) => {
        fake.rendererRemoveCalls.push({ channel, handler });
      },
      send: () => undefined,
    },
  };
});

vi.mock('../src/main/ipcGuard', () => ({
  senderIs: (event: unknown, win: unknown) =>
    event === 'strip' && fake.windows.length > 0 && win === fake.windows[fake.windows.length - 1],
}));

vi.mock('../src/main/service', () => ({
  serviceClient: () => (fake.online ? fake.client : null),
}));

const SESSION_ID = '22222222-2222-4222-8222-22222222222b';
const OTHER_ID = '33333333-3333-4333-8333-33333333333c';
const REQUEST_ID = '11111111-1111-4111-8111-11111111111a';

const EMPTY: RemoteState = { requests: [], session: null };
const REQUEST_ONLY: RemoteState = {
  requests: [
    {
      id: REQUEST_ID,
      deviceId: 'device-1',
      deviceName: 'Phone',
      kind: 'view',
      expiresAt: 1_800_000_000_000,
    },
  ],
  session: null,
};
const SESSION_ONLY: RemoteState = {
  requests: [],
  session: {
    id: SESSION_ID,
    deviceId: 'device-1',
    deviceName: 'Phone',
    startedAt: 1_800_000_000_000,
    control: true,
  },
};
const BOTH: RemoteState = { requests: REQUEST_ONLY.requests, session: SESSION_ONLY.session };

interface ClientCall {
  path: string;
  method?: string;
  body?: unknown;
}

interface FakeClient {
  calls: ClientCall[];
  request(path: string, method?: string, body?: unknown): Promise<unknown>;
}

const makeClient = (handler: (call: ClientCall) => unknown = () => EMPTY): FakeClient => {
  const calls: ClientCall[] = [];
  return {
    calls,
    request(path, method, body) {
      const call: ClientCall = { path };
      if (method !== undefined) call.method = method;
      if (body !== undefined) call.body = body;
      calls.push(call);
      try {
        return Promise.resolve(handler(call));
      } catch (error) {
        return Promise.reject(error);
      }
    },
  };
};

const labels = (client: FakeClient): string[] =>
  client.calls.map((call) => `${call.method ?? 'GET'} ${call.path}`);

const loadCalls: Array<{ win: FakeWindow; query: Record<string, string> }> = [];

const loadPage = (win: import('electron').BrowserWindow, query: Record<string, string>): void => {
  loadCalls.push({ win: win as unknown as FakeWindow, query });
};

const createStrip = (): FakeWindow => {
  createRemoteStrip(loadPage, 'C:\\fake\\preload.js', 'C:\\fake\\icon.png');
  const win = fake.windows[fake.windows.length - 1];
  if (!win) throw new Error('strip window was not created');
  return win;
};

const restartStrip = (client: FakeClient | null, online = true): FakeWindow => {
  destroyRemoteStrip();
  fake.windows.length = 0;
  fake.client = client;
  fake.online = online;
  return createStrip();
};

const invoke = (channel: string, sender: unknown, ...args: unknown[]): Promise<unknown> => {
  const handler = fake.handlers.get(channel);
  if (!handler) throw new Error(`handler not registered: ${channel}`);
  return Promise.resolve(handler(sender, ...args));
};

const flush = async (): Promise<void> => {
  for (let i = 0; i < 8; i += 1) await Promise.resolve();
};

const closeWith = (win: FakeWindow): { prevented: number } => {
  const result = { prevented: 0 };
  win.emit('close', {
    preventDefault: () => {
      result.prevented += 1;
    },
  });
  return result;
};

const changed = (win: FakeWindow): unknown[] =>
  win.webContents.sent.filter((item) => item.channel === 'remoteStrip:changed').map((item) => item.payload);

beforeEach(() => {
  vi.useFakeTimers();
  fake.windows.length = 0;
  fake.handlers.clear();
  fake.workArea = { x: 0, y: 0, width: 1920, height: 1080 };
  fake.exposed = {};
  fake.online = true;
  fake.client = null;
  fake.rendererInvokeCalls.length = 0;
  fake.rendererInvokeResult = { ok: true, data: null };
  fake.rendererOnCalls.length = 0;
  fake.rendererRemoveCalls.length = 0;
  loadCalls.length = 0;
  registerRemoteStripIpc();
});

afterEach(() => {
  destroyRemoteStrip();
  vi.useRealTimers();
});

describe('remoteStrip: window lifecycle and visibility', () => {
  it('creates a hidden frameless always-on-top strip at the top center of the primary display', async () => {
    fake.workArea = { x: 100, y: 40, width: 1280, height: 720 };
    const client = makeClient(() => EMPTY);
    fake.client = client;

    const win = createStrip();
    expect(fake.windows).toHaveLength(1);
    expect(remoteStripWindow() as unknown).toBe(win);
    expect(win.options.width).toBe(REMOTE_STRIP_WIDTH);
    expect(win.options.width).toBe(520);
    expect(win.options.height).toBe(REMOTE_STRIP_HEIGHT);
    expect(win.options.height).toBe(96);
    expect(win.options.x).toBe(100 + (1280 - 520) / 2);
    expect(win.options.y).toBe(40);
    expect(win.options.frame).toBe(false);
    expect(win.options.resizable).toBe(false);
    expect(win.options.skipTaskbar).toBe(true);
    expect(win.options.alwaysOnTop).toBe(true);
    expect(win.options.show).toBe(false);
    expect(win.options.icon).toBe('C:\\fake\\icon.png');
    expect(win.options.webPreferences).toEqual({
      preload: 'C:\\fake\\preload.js',
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
    });
    expect(win.alwaysOnTop).toEqual([{ flag: true, level: 'floating' }]);
    expect(win.visibleOnAllWorkspaces).toBe(true);
    expect(win.webContents.windowOpenHandler).toEqual(expect.any(Function));
    expect(win.webContents.navHandlers).toHaveLength(1);
    expect(loadCalls).toEqual([{ win, query: { window: 'remote-strip' } }]);
    expect(win.visible).toBe(false);
    expect(win.showInactiveCount).toBe(0);
    expect(win.hideCount).toBe(0);

    await flush();
    expect(labels(client)).toEqual(['GET /v1/remote']);
    expect(changed(win)).toEqual([EMPTY]);
    expect(win.visible).toBe(false);
  });

  it('shows without focus for a session or a pending request and hides when both are gone', async () => {
    let current: RemoteState = EMPTY;
    const client = makeClient(() => current);
    fake.client = client;
    const win = createStrip();
    await flush();
    expect(win.visible).toBe(false);
    expect(win.showInactiveCount).toBe(0);
    expect(win.hideCount).toBe(0);

    current = REQUEST_ONLY;
    await vi.advanceTimersByTimeAsync(REMOTE_STRIP_POLL_MS - 1);
    expect(client.calls).toHaveLength(1);
    expect(win.visible).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(client.calls).toHaveLength(2);
    expect(win.visible).toBe(true);
    expect(win.showInactiveCount).toBe(1);
    expect(win.hideCount).toBe(0);
    expect(changed(win)).toEqual([EMPTY, REQUEST_ONLY]);

    current = SESSION_ONLY;
    await vi.advanceTimersByTimeAsync(REMOTE_STRIP_POLL_MS);
    expect(win.visible).toBe(true);
    expect(win.showInactiveCount).toBe(1);
    expect(changed(win)).toEqual([EMPTY, REQUEST_ONLY, SESSION_ONLY]);

    current = EMPTY;
    await vi.advanceTimersByTimeAsync(REMOTE_STRIP_POLL_MS);
    expect(win.visible).toBe(false);
    expect(win.hideCount).toBe(1);
    expect(changed(win)).toEqual([EMPTY, REQUEST_ONLY, SESSION_ONLY, EMPTY]);

    current = SESSION_ONLY;
    await vi.advanceTimersByTimeAsync(REMOTE_STRIP_POLL_MS);
    expect(win.visible).toBe(true);
    expect(win.showInactiveCount).toBe(2);
    expect(client.calls.every((call) => call.path === '/v1/remote' && call.method === undefined)).toBe(
      true
    );
  });

  it('pushes remoteStrip:changed on every snapshot and renders both session and request as visible', async () => {
    const client = makeClient(() => BOTH);
    fake.client = client;
    const win = createStrip();
    await flush();
    await vi.advanceTimersByTimeAsync(REMOTE_STRIP_POLL_MS);
    await vi.advanceTimersByTimeAsync(REMOTE_STRIP_POLL_MS);
    expect(labels(client)).toEqual(['GET /v1/remote', 'GET /v1/remote', 'GET /v1/remote']);
    expect(changed(win)).toEqual([BOTH, BOTH, BOTH]);
    expect(win.visible).toBe(true);
    expect(win.showInactiveCount).toBe(1);
  });
});

describe('remoteStrip: dedicated IPC', () => {
  it('returns FORBIDDEN for the main window or any other sender on every channel', async () => {
    const client = makeClient(() => BOTH);
    fake.client = client;
    fake.online = false;
    const win = restartStrip(client, false);
    await flush();

    const calls: Array<[string, unknown[]]> = [
      ['remoteStrip:state', []],
      ['remoteStrip:decide', [REQUEST_ID, true]],
      ['remoteStrip:takeBack', [SESSION_ID]],
      ['remoteStrip:stop', [SESSION_ID]],
      ['remoteStrip:height', [140]],
    ];
    for (const [channel, args] of calls) {
      for (const sender of ['main', 'pet', 'other', null, undefined]) {
        await expect(invoke(channel, sender, ...args)).resolves.toEqual({
          ok: false,
          code: 'FORBIDDEN',
        });
      }
    }
    expect(client.calls).toHaveLength(0);
    expect(win.bounds.height).toBe(REMOTE_STRIP_HEIGHT);
    expect(win.visible).toBe(false);
  });

  it('returns the current snapshot to the strip window', async () => {
    const client = makeClient(() => BOTH);
    fake.client = client;
    createStrip();
    await flush();
    await expect(invoke('remoteStrip:state', 'strip')).resolves.toEqual({ ok: true, data: BOTH });
    expect(client.calls).toHaveLength(1);
  });

  it('validates decide arguments, rejects old ids, posts the decision and rereads', async () => {
    let current: RemoteState = REQUEST_ONLY;
    const client = makeClient((call) => {
      if (call.method === 'POST') {
        current = EMPTY;
        return EMPTY;
      }
      return current;
    });
    fake.client = client;
    createStrip();
    await flush();
    expect(labels(client)).toEqual(['GET /v1/remote']);

    const invalid: unknown[][] = [
      [],
      [REQUEST_ID],
      [REQUEST_ID, true, 'extra'],
      [123, true],
      ['req-1', true],
      [REQUEST_ID.toUpperCase(), true],
      [OTHER_ID, true],
      [REQUEST_ID, 'true'],
      [REQUEST_ID, 1],
      [REQUEST_ID, undefined],
    ];
    for (const args of invalid) {
      await expect(invoke('remoteStrip:decide', 'strip', ...args)).resolves.toEqual({
        ok: false,
        code: 'INVALID',
      });
    }
    expect(labels(client)).toEqual(['GET /v1/remote']);

    const result = await invoke('remoteStrip:decide', 'strip', REQUEST_ID, true);
    expect(result).toEqual({ ok: true, data: EMPTY });
    expect(labels(client)).toEqual([
      'GET /v1/remote',
      `POST /v1/remote/requests/${REQUEST_ID}/decision`,
      'GET /v1/remote',
    ]);
    expect(client.calls[1].body).toEqual({ allow: true });
    await expect(invoke('remoteStrip:state', 'strip')).resolves.toEqual({ ok: true, data: EMPTY });
    // Confirmed POST result is pushed immediately, then the fresh GET snapshot.
    expect(changed(winByIndex(0))).toEqual([REQUEST_ONLY, EMPTY, EMPTY]);

    // The same request is now stale and must be refused without another POST.
    await expect(invoke('remoteStrip:decide', 'strip', REQUEST_ID, true)).resolves.toEqual({
      ok: false,
      code: 'INVALID',
    });
    expect(labels(client)).toHaveLength(3);

    // allow=false is passed through as a boolean decision too.
    current = REQUEST_ONLY;
    await vi.advanceTimersByTimeAsync(REMOTE_STRIP_POLL_MS);
    const denied = await invoke('remoteStrip:decide', 'strip', REQUEST_ID, false);
    expect(denied).toEqual({ ok: true, data: EMPTY });
    expect(client.calls[4].body).toEqual({ allow: false });
  });

  it('rereads after a failed decide and reports the service error', async () => {
    const failure = Object.assign(new Error('REVISION_CONFLICT'), { status: 409 });
    let reads = 0;
    const client = makeClient((call) => {
      if (call.method === 'POST') return Promise.reject(failure);
      reads += 1;
      return reads === 1 ? REQUEST_ONLY : EMPTY;
    });
    fake.client = client;
    const win = createStrip();
    await flush();

    const result = await invoke('remoteStrip:decide', 'strip', REQUEST_ID, true);
    expect(result).toEqual({ ok: false, code: 'REVISION_CONFLICT', status: 409 });
    expect(labels(client)).toEqual([
      'GET /v1/remote',
      `POST /v1/remote/requests/${REQUEST_ID}/decision`,
      'GET /v1/remote',
    ]);
    await expect(invoke('remoteStrip:state', 'strip')).resolves.toEqual({ ok: true, data: EMPTY });
    expect(changed(win)).toEqual([REQUEST_ONLY, EMPTY]);
    expect(win.visible).toBe(false);
  });

  it('takeBack and stop validate the session id, call the session endpoints and reread', async () => {
    let current: RemoteState = SESSION_ONLY;
    const client = makeClient((call) => {
      if (call.method === 'POST') {
        current = EMPTY;
        return EMPTY;
      }
      return current;
    });
    fake.client = client;
    const win = createStrip();
    await flush();
    expect(win.visible).toBe(true);

    for (const args of [[], [123], ['session-1'], [OTHER_ID], [SESSION_ID, 'extra']]) {
      await expect(invoke('remoteStrip:takeBack', 'strip', ...args)).resolves.toEqual({
        ok: false,
        code: 'INVALID',
      });
      await expect(invoke('remoteStrip:stop', 'strip', ...args)).resolves.toEqual({
        ok: false,
        code: 'INVALID',
      });
    }
    expect(labels(client)).toEqual(['GET /v1/remote']);

    const tookBack = await invoke('remoteStrip:takeBack', 'strip', SESSION_ID);
    expect(tookBack).toEqual({ ok: true, data: EMPTY });
    expect(labels(client)).toEqual([
      'GET /v1/remote',
      `POST /v1/remote/sessions/${SESSION_ID}/take-back`,
      'GET /v1/remote',
    ]);
    expect(client.calls[1].body).toEqual({});
    await expect(invoke('remoteStrip:state', 'strip')).resolves.toEqual({ ok: true, data: EMPTY });
    expect(win.visible).toBe(false);

    current = SESSION_ONLY;
    await vi.advanceTimersByTimeAsync(REMOTE_STRIP_POLL_MS);
    expect(win.visible).toBe(true);

    const stopped = await invoke('remoteStrip:stop', 'strip', SESSION_ID);
    expect(stopped).toEqual({ ok: true, data: EMPTY });
    const lastThree = client.calls.slice(-3);
    expect(lastThree.map((call) => `${call.method ?? 'GET'} ${call.path}`)).toEqual([
      'GET /v1/remote',
      `POST /v1/remote/sessions/${SESSION_ID}/stop`,
      'GET /v1/remote',
    ]);
    expect(lastThree[1].body).toEqual({});
    await expect(invoke('remoteStrip:state', 'strip')).resolves.toEqual({ ok: true, data: EMPTY });
    expect(win.visible).toBe(false);
  });

  it('rereads after takeBack and stop failures without changing the snapshot unless the read does', async () => {
    for (const action of ['takeBack', 'stop'] as const) {
      const failure = Object.assign(new Error('BUSY'), { status: 503 });
      const client = makeClient((call) => {
        if (call.method === 'POST') return Promise.reject(failure);
        return SESSION_ONLY;
      });
      const win = restartStrip(client);
      await flush();
      const result = await invoke(`remoteStrip:${action}`, 'strip', SESSION_ID);
      expect(result).toEqual({ ok: false, code: 'BUSY', status: 503 });
      const suffix = action === 'takeBack' ? 'take-back' : 'stop';
      expect(labels(client)).toEqual([
        'GET /v1/remote',
        `POST /v1/remote/sessions/${SESSION_ID}/${suffix}`,
        'GET /v1/remote',
      ]);
      await expect(invoke('remoteStrip:state', 'strip')).resolves.toEqual({
        ok: true,
        data: SESSION_ONLY,
      });
      expect(changed(win)).toEqual([SESSION_ONLY, SESSION_ONLY]);
      expect(win.visible).toBe(true);
    }
  });

  it('height validates 60..400, keeps position and width and refuses other senders', async () => {
    const client = makeClient(() => EMPTY);
    fake.client = client;
    const win = createStrip();
    await flush();
    const before = win.getBounds();

    await expect(invoke('remoteStrip:height', 'strip', REMOTE_STRIP_MIN_HEIGHT)).resolves.toEqual({
      ok: true,
      data: 60,
    });
    expect(win.getBounds()).toEqual({ ...before, height: 60 });
    await expect(invoke('remoteStrip:height', 'strip', REMOTE_STRIP_MAX_HEIGHT)).resolves.toEqual({
      ok: true,
      data: 400,
    });
    expect(win.getBounds()).toEqual({ ...before, height: 400 });
    await expect(invoke('remoteStrip:height', 'strip', 180)).resolves.toEqual({
      ok: true,
      data: 180,
    });
    expect(win.getBounds()).toEqual({ ...before, height: 180 });
    expect(win.getBounds().width).toBe(REMOTE_STRIP_WIDTH);

    const invalid: unknown[][] = [
      [],
      [59],
      [401],
      [0],
      [-1],
      [60.5],
      ['120'],
      [null],
      [undefined],
      [Number.NaN],
      [Number.POSITIVE_INFINITY],
      [120, 1],
    ];
    for (const args of invalid) {
      await expect(invoke('remoteStrip:height', 'strip', ...args)).resolves.toEqual({
        ok: false,
        code: 'INVALID',
      });
    }
    expect(win.getBounds()).toEqual({ ...before, height: 180 });
    await expect(invoke('remoteStrip:height', 'main', 140)).resolves.toEqual({
      ok: false,
      code: 'FORBIDDEN',
    });
    expect(win.getBounds()).toEqual({ ...before, height: 180 });
  });
});

describe('remoteStrip: close, destroy, offline and ordering', () => {
  it('permits capture only for the live, loaded viewer and drops stale pending prompts', async () => {
    let current = REQUEST_ONLY;
    fake.client = makeClient(() => current);
    const win = createStrip();
    await flush();
    expect(remoteStripShows(SESSION_ID)).toBe(false);
    expect(dismissRemoteRequest(null)).toBe(true);
    expect(win.visible).toBe(false);
    current = SESSION_ONLY;
    await vi.advanceTimersByTimeAsync(1000);
    expect(remoteStripShows(SESSION_ID)).toBe(true);
    expect(remoteStripShows(OTHER_ID)).toBe(false);
    win.webContents.isLoadingMainFrame = () => true;
    expect(remoteStripShows(SESSION_ID)).toBe(false);
    win.webContents.isLoadingMainFrame = () => false;
    win.emit('unresponsive');
    expect(remoteStripShows(SESSION_ID)).toBe(false);
  });
  it('rejects surplus state arguments even without preload', async () => {
    fake.client = makeClient();
    createStrip();
    await expect(invoke('remoteStrip:state', 'strip', 1)).resolves.toEqual({ok:false,code:'INVALID'});
  });

  it('never reuses the first read of a destroyed window', async () => {
    let answer!: (state: RemoteState) => void;
    fake.client = makeClient(() => new Promise<RemoteState>(resolve => { answer = resolve; }));
    const old = createStrip();
    const current = restartStrip(makeClient());
    await flush();
    old.emit('closed');
    answer(SESSION_ONLY);
    await flush();
    expect(changed(current)).toEqual([EMPTY]);
    await vi.advanceTimersByTimeAsync(1000);
    expect(changed(current)).toEqual([EMPTY,EMPTY]);
  });

  it('keeps applying ordered reads when latency exceeds a poll interval', async () => {
    const answers: ((state: RemoteState) => void)[] = [];
    fake.client = makeClient(() => new Promise<RemoteState>(resolve => answers.push(resolve)));
    const win = createStrip();
    await vi.advanceTimersByTimeAsync(1000);
    answers[0](SESSION_ONLY);
    await flush();
    expect(win.visible).toBe(true);
    answers[1](EMPTY);
    await flush();
    expect(win.visible).toBe(false);
  });

  it('drops snapshots if the client changed and never posts stale ids to the replacement', async () => {
    let answer!: (state: RemoteState) => void;
    fake.client = makeClient(() => new Promise<RemoteState>(resolve => { answer = resolve; }));
    const win = createStrip();
    const next = makeClient();
    fake.client = next;
    answer(REQUEST_ONLY);
    await flush();
    expect(win.visible).toBe(false);
    await invoke('remoteStrip:decide','strip',REQUEST_ID,true);
    expect(next.calls).toHaveLength(0);
  });

  it('keeps the stop control visible when closing fails and the read also fails', async () => {
    let failed = false;
    fake.client = makeClient(call => {
      if (call.method === 'POST') failed = true;
      if (failed) throw Error('offline');
      return SESSION_ONLY;
    });
    const win = createStrip();
    await flush();
    closeWith(win);
    await flush();
    expect(win.visible).toBe(true);
  });

  it.each(['destroy','unresponsive','closed'])('stops the known session on %s',async event=>{
    const client = makeClient(call => call.method==='POST' ? EMPTY : SESSION_ONLY);
    fake.client=client;
    const win=createStrip();
    await flush();
    if (event==='destroy') destroyRemoteStrip();
    else win.emit(event);
    expect(labels(client)[1]).toBe('POST /v1/remote/sessions/'+SESSION_ID+'/stop');
  });

  it('drops reads started before a write and keeps stop independent of a slow take-back', async () => {
    let finish!: (state: RemoteState) => void;
    let read!: (state: RemoteState) => void;
    let reads = 0;
    const client = makeClient(call => {
      if (call.path.endsWith('/take-back')) return new Promise<RemoteState>(resolve => { finish = resolve; });
      if (call.path.endsWith('/stop')) return EMPTY;
      reads++;
      if (reads === 1) return SESSION_ONLY;
      if (reads === 2) return new Promise<RemoteState>(resolve => { read = resolve; });
      return EMPTY;
    });
    fake.client = client;
    const win = createStrip();
    await vi.advanceTimersByTimeAsync(1000);
    const slower = invoke('remoteStrip:takeBack', 'strip', SESSION_ID);
    await vi.advanceTimersByTimeAsync(1000);
    expect(reads).toBe(2);
    await invoke('remoteStrip:stop', 'strip', SESSION_ID);
    expect(win.visible).toBe(false);
    read(SESSION_ONLY);
    finish(SESSION_ONLY);
    await slower;
    expect(win.visible).toBe(false);
    expect(win.showInactiveCount).toBe(1);
  });

  it('drops old permissions when disconnected', async () => {
    const win = restartStrip(makeClient(() => REQUEST_ONLY));
    await flush();
    fake.online = false;
    await vi.advanceTimersByTimeAsync(1000);
    expect(win.visible).toBe(false);
    await expect(invoke('remoteStrip:state', 'strip')).resolves.toEqual({ok:true,data:EMPTY});
  });

  it('stops a view approved just after Alt+F4', async () => {
    let answer!: (state: RemoteState) => void;
    const client=makeClient(call => {
      if (call.path.endsWith('/decision')) return new Promise<RemoteState>(resolve=>{answer=resolve;});
      return call.method==='POST' ? EMPTY : REQUEST_ONLY;
    });
    fake.client=client;
    const win=createStrip();
    await flush();
    const decision=invoke('remoteStrip:decide','strip',REQUEST_ID,true);
    closeWith(win);
    answer(SESSION_ONLY);
    await decision;
    expect(labels(client)).toContain('POST /v1/remote/sessions/'+SESSION_ID+'/stop');
  });

  it('closing the strip with a live session stops it, hides and keeps the window alive', async () => {
    let current: RemoteState = SESSION_ONLY;
    const client = makeClient((call) => {
      if (call.method === 'POST') {
        current = EMPTY;
        return EMPTY;
      }
      return current;
    });
    fake.client = client;
    const win = createStrip();
    await flush();
    expect(win.visible).toBe(true);

    const close = closeWith(win);
    expect(close.prevented).toBe(1);
    // Keep the stop control in reach until the service confirms a stopped state.
    expect(win.visible).toBe(true);
    expect(win.hideCount).toBe(0);
    expect(win.destroyed).toBe(false);
    expect(win.destroyCount).toBe(0);
    expect(labels(client)).toEqual([
      'GET /v1/remote',
      `POST /v1/remote/sessions/${SESSION_ID}/stop`,
    ]);
    expect(client.calls[1].body).toEqual({});

    await flush();
    expect(labels(client)).toEqual([
      'GET /v1/remote',
      `POST /v1/remote/sessions/${SESSION_ID}/stop`,
      'GET /v1/remote',
    ]);
    expect(changed(win)).toEqual([SESSION_ONLY, EMPTY, EMPTY]);
    expect(win.visible).toBe(false);
    expect(win.destroyed).toBe(false);
  });

  it('closing the strip with only pending requests hides without calling stop', async () => {
    const client = makeClient(() => REQUEST_ONLY);
    fake.client = client;
    const win = createStrip();
    await flush();
    expect(win.visible).toBe(true);

    const close = closeWith(win);
    expect(close.prevented).toBe(1);
    expect(win.hideCount).toBe(1);
    expect(win.visible).toBe(false);
    expect(win.destroyed).toBe(false);
    expect(labels(client)).toEqual(['GET /v1/remote']);

    // Pending requests still exist, so the next poll brings the strip back.
    await vi.advanceTimersByTimeAsync(REMOTE_STRIP_POLL_MS);
    expect(win.visible).toBe(true);
    expect(win.showInactiveCount).toBe(2);
  });

  it('destroyRemoteStrip stops polling, destroys the window and makes later calls forbidden', async () => {
    const client = makeClient(() => EMPTY);
    fake.client = client;
    const win = createStrip();
    await flush();
    expect(client.calls).toHaveLength(1);

    destroyRemoteStrip();
    expect(win.destroyed).toBe(true);
    expect(win.destroyCount).toBe(1);
    expect(remoteStripWindow()).toBeNull();
    await vi.advanceTimersByTimeAsync(REMOTE_STRIP_POLL_MS * 5);
    expect(client.calls).toHaveLength(1);
    await expect(invoke('remoteStrip:state', 'strip')).resolves.toEqual({
      ok: false,
      code: 'FORBIDDEN',
    });
    destroyRemoteStrip();
    expect(win.destroyCount).toBe(1);

    const second = createStrip();
    expect(fake.windows).toHaveLength(2);
    expect(loadCalls).toHaveLength(2);
    expect(loadCalls[1]).toEqual({ win: second, query: { window: 'remote-strip' } });
    await flush();
    expect(client.calls).toHaveLength(2);
    await expect(invoke('remoteStrip:state', 'strip')).resolves.toEqual({ ok: true, data: EMPTY });
    await vi.advanceTimersByTimeAsync(REMOTE_STRIP_POLL_MS);
    expect(client.calls).toHaveLength(3);
  });

  it('does not read while the service is offline and resumes reading once it is back', async () => {
    const client = makeClient(() => REQUEST_ONLY);
    fake.client = client;
    fake.online = false;
    const win = createStrip();
    await flush();
    await vi.advanceTimersByTimeAsync(REMOTE_STRIP_POLL_MS * 2 + 500);
    expect(client.calls).toHaveLength(0);
    expect(win.visible).toBe(false);
    expect(win.showInactiveCount).toBe(0);
    expect(changed(win)).toEqual([]);
    await expect(invoke('remoteStrip:state', 'strip')).resolves.toEqual({ ok: true, data: EMPTY });

    fake.online = true;
    await vi.advanceTimersByTimeAsync(500);
    expect(labels(client)).toEqual(['GET /v1/remote']);
    expect(win.visible).toBe(true);
    await expect(invoke('remoteStrip:state', 'strip')).resolves.toEqual({
      ok: true,
      data: REQUEST_ONLY,
    });

    // Back offline: no more reads, and the action answers OFFLINE without a POST.
    fake.online = false;
    await vi.advanceTimersByTimeAsync(REMOTE_STRIP_POLL_MS);
    expect(client.calls).toHaveLength(1);
    await expect(invoke('remoteStrip:decide', 'strip', REQUEST_ID, true)).resolves.toEqual({
      ok: false,
      code: 'OFFLINE',
    });
    expect(client.calls).toHaveLength(1);

    const empties = makeClient(() => EMPTY);
    fake.client = empties;
    fake.online = true;
    await vi.advanceTimersByTimeAsync(REMOTE_STRIP_POLL_MS);
    expect(labels(empties)).toEqual(['GET /v1/remote']);
    expect(win.visible).toBe(false);
  });

  it('drops a snapshot that resolves after a newer read', async () => {
    const deferred = (): {
      promise: Promise<RemoteState>;
      resolve: (value: RemoteState) => void;
    } => {
      let resolve!: (value: RemoteState) => void;
      const promise = new Promise<RemoteState>((res) => {
        resolve = res;
      });
      return { promise, resolve };
    };
    const reads: Array<{ promise: Promise<RemoteState>; resolve: (value: RemoteState) => void }> = [];
    const client = makeClient(() => {
      const read = deferred();
      reads.push(read);
      return read.promise;
    });
    fake.client = client;
    const win = createStrip();
    await flush();
    await vi.advanceTimersByTimeAsync(REMOTE_STRIP_POLL_MS);
    expect(reads).toHaveLength(2);

    reads[1].resolve(SESSION_ONLY);
    await flush();
    expect(win.visible).toBe(true);
    expect(changed(win)).toEqual([SESSION_ONLY]);
    await expect(invoke('remoteStrip:state', 'strip')).resolves.toEqual({
      ok: true,
      data: SESSION_ONLY,
    });

    reads[0].resolve(EMPTY);
    await flush();
    expect(win.visible).toBe(true);
    expect(win.hideCount).toBe(0);
    expect(changed(win)).toEqual([SESSION_ONLY]);
    await expect(invoke('remoteStrip:state', 'strip')).resolves.toEqual({
      ok: true,
      data: SESSION_ONLY,
    });
  });
});

describe('remoteStrip preload bridge', () => {
  it('exposes only the named remoteStrip calls with exact argument counts', async () => {
    await import('../src/preload/index');
    const tellurion = fake.exposed.tellurion as {
      remoteStrip: Record<string, (...args: unknown[]) => unknown>;
    };
    const strip = tellurion.remoteStrip;
    expect(Object.keys(strip).sort()).toEqual([
      'decide',
      'onChanged',
      'setHeight',
      'state',
      'stop',
      'takeBack',
    ]);

    fake.rendererInvokeResult = { ok: true, data: REQUEST_ONLY };
    await expect(Promise.resolve(strip.state())).resolves.toEqual({
      ok: true,
      data: REQUEST_ONLY,
    });
    await strip.decide(REQUEST_ID, true);
    await strip.takeBack(SESSION_ID);
    await strip.stop(SESSION_ID);
    await strip.setHeight(140);
    expect(fake.rendererInvokeCalls).toEqual([
      ['remoteStrip:state'],
      ['remoteStrip:decide', REQUEST_ID, true],
      ['remoteStrip:takeBack', SESSION_ID],
      ['remoteStrip:stop', SESSION_ID],
      ['remoteStrip:height', 140],
    ]);

    fake.rendererInvokeCalls.length = 0;
    fake.rendererInvokeResult = { ok: true, data: null };
    const wrongCounts: Array<() => unknown> = [
      () => strip.state('extra'),
      () => strip.decide(REQUEST_ID),
      () => strip.decide(REQUEST_ID, true, 'extra'),
      () => strip.takeBack(),
      () => strip.takeBack(SESSION_ID, 'extra'),
      () => strip.stop(),
      () => strip.stop(SESSION_ID, 'extra'),
      () => strip.setHeight(),
      () => strip.setHeight(140, 'extra'),
    ];
    for (const call of wrongCounts) {
      await expect(Promise.resolve(call())).resolves.toEqual({ ok: false, code: 'INVALID' });
    }
    expect(fake.rendererInvokeCalls).toEqual([]);

    const received: unknown[] = [];
    const unsubscribe = strip.onChanged((value: unknown) => {
      received.push(value);
    }) as () => void;
    expect(fake.rendererOnCalls).toHaveLength(1);
    expect(fake.rendererOnCalls[0].channel).toBe('remoteStrip:changed');
    fake.rendererOnCalls[0].handler({}, SESSION_ONLY);
    expect(received).toEqual([SESSION_ONLY]);
    unsubscribe();
    expect(fake.rendererRemoveCalls).toEqual([
      { channel: 'remoteStrip:changed', handler: fake.rendererOnCalls[0].handler },
    ]);
  });
});

const winByIndex = (index: number): FakeWindow => {
  const win = fake.windows[index];
  if (!win) throw new Error(`window ${index} missing`);
  return win;
};
