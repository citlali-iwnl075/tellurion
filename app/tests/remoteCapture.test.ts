// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BrowserWindow } from 'electron';
import type { RemoteSession, RemoteState } from '../../protocol/index';
import {
  captureFrame,
  createRemoteCapture,
  destroyRemoteCapture,
  primaryScreenSource,
  registerRemoteCaptureIpc,
  remoteCaptureCleanup,
  remoteCaptureWindow,
  REMOTE_CAPTURE_MAX_FAILS,
  REMOTE_CAPTURE_POLL_MS,
  REMOTE_CAPTURE_STOP_ACK_MS,
  syntheticSource,
} from '../src/main/remoteCapture';
import type { RemoteCaptureSource } from '../src/main/remoteCapture';

interface FakeSession {
  handler: unknown;
  opts: unknown;
  calls: Array<{ handler: unknown; opts?: unknown }>;
  setDisplayMediaRequestHandler(handler: unknown, opts?: unknown): void;
}

interface FakeWebContents {
  sent: Array<{ channel: string; payload: unknown }>;
  windowOpenHandler: unknown;
  navHandlers: Array<(event: { preventDefault(): void }) => void>;
  handlers: Map<string, Array<(...args: any[]) => unknown>>;
  mainFrame: { processId: number; routingId: number };
  session: FakeSession;
  throwOnSend: boolean;
  send(channel: string, payload?: unknown): void;
  setWindowOpenHandler(handler: unknown): void;
  on(event: string, listener: (...args: any[]) => unknown): void;
  emit(event: string, ...args: unknown[]): void;
}

interface FakeWindow {
  options: Record<string, unknown>;
  webContents: FakeWebContents;
  destroyed: boolean;
  visible: boolean;
  destroyCount: number;
  destroyError: Error | null;
  handlers: Map<string, Array<(...args: any[]) => unknown>>;
  on(event: string, listener: (...args: any[]) => unknown): this;
  once(event: string, listener: (...args: any[]) => unknown): this;
  removeListener(event: string, listener: (...args: any[]) => unknown): void;
  emit(event: string, ...args: unknown[]): void;
  isVisible(): boolean;
  isDestroyed(): boolean;
  destroy(): void;
}

interface FakeStrip {
  visible: boolean;
  destroyed: boolean;
  handlers: Map<string, Array<(...args: any[]) => unknown>>;
  on(event: string, listener: (...args: any[]) => unknown): void;
  removeListener(event: string, listener: (...args: any[]) => unknown): void;
  emit(event: string, ...args: unknown[]): void;
  isVisible(): boolean;
  isDestroyed(): boolean;
  show(): void;
  hide(): void;
}

interface FakeSource {
  id: string;
  name: string;
  display_id: string;
}

const fake = vi.hoisted(() => ({
  windows: [] as FakeWindow[],
  handlers: new Map<string, (event: unknown, ...args: unknown[]) => unknown>(),
  strip: null as unknown as FakeStrip,
  online: true,
  displayed: undefined as string | null | undefined,
  client: null as unknown,
  displays: [{ id: 1 }] as Array<{ id: number }>,
  screens: [] as FakeSource[],
  getSourcesCalls: [] as unknown[],
  getSourcesError: null as Error | null,
}));

const makeStrip = (): FakeStrip => {
  const handlers = new Map<string, Array<(...args: any[]) => unknown>>();
  const strip: FakeStrip = {
    visible: false,
    destroyed: false,
    handlers,
    on(event, listener) {
      const list = handlers.get(event) ?? [];
      list.push(listener);
      handlers.set(event, list);
    },
    removeListener(event, listener) {
      const list = handlers.get(event);
      if (!list) return;
      const index = list.indexOf(listener);
      if (index >= 0) list.splice(index, 1);
    },
    emit(event, ...args) {
      for (const listener of [...(handlers.get(event) ?? [])]) listener(...args);
    },
    isVisible() {
      return strip.visible && !strip.destroyed;
    },
    isDestroyed() {
      return strip.destroyed;
    },
    show() {
      strip.visible = true;
      strip.emit('show');
    },
    hide() {
      strip.visible = false;
      strip.emit('hide');
    },
  };
  return strip;
};

vi.mock('electron', () => {
  class FakeBrowserWindow {
    options: Record<string, unknown>;
    webContents: FakeWebContents;
    destroyed = false;
    visible = false;
    destroyCount = 0;
    destroyError: Error | null = null;
    handlers = new Map<string, Array<(...args: any[]) => unknown>>();

    constructor(options: Record<string, unknown>) {
      this.options = options;
      const wcHandlers = new Map<string, Array<(...args: any[]) => unknown>>();
      const session: FakeSession = {
        handler: null,
        opts: undefined,
        calls: [],
        setDisplayMediaRequestHandler(handler: unknown, opts?: unknown) {
          this.handler = handler;
          this.opts = opts;
          this.calls.push(opts === undefined ? { handler } : { handler, opts });
        },
      };
      const owner = this;
      const webContents: FakeWebContents = {
        sent: [],
        windowOpenHandler: null,
        navHandlers: [],
        handlers: wcHandlers,
        mainFrame: { processId: 4200, routingId: 1 },
        session,
        throwOnSend: false,
        send(channel, payload) {
          if (webContents.throwOnSend) throw new Error('send failed');
          webContents.sent.push({ channel, payload });
        },
        setWindowOpenHandler(handler) {
          webContents.windowOpenHandler = handler;
        },
        on(event, listener) {
          if (event === 'will-navigate') {
            webContents.navHandlers.push(listener as (event: { preventDefault(): void }) => void);
            return;
          }
          const list = wcHandlers.get(event) ?? [];
          list.push(listener);
          wcHandlers.set(event, list);
        },
        emit(event, ...args) {
          for (const listener of [...(wcHandlers.get(event) ?? [])]) listener(...args);
        },
      };
      this.webContents = webContents;
      (this as unknown as { _owner?: unknown })._owner = owner;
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

    removeListener(event: string, listener: (...args: any[]) => unknown): void {
      const list = this.handlers.get(event);
      if (!list) return;
      const index = list.indexOf(listener);
      if (index >= 0) list.splice(index, 1);
    }

    emit(event: string, ...args: unknown[]): void {
      for (const listener of [...(this.handlers.get(event) ?? [])]) listener(...args);
    }

    isVisible(): boolean {
      return this.visible;
    }

    isDestroyed(): boolean {
      return this.destroyed;
    }

    destroy(): void {
      if (this.destroyError) throw this.destroyError;
      if (this.destroyed) return;
      this.destroyed = true;
      this.destroyCount += 1;
      this.emit('closed');
    }
  }

  return {
    BrowserWindow: FakeBrowserWindow,
    desktopCapturer: {
      getSources: (options: unknown) => {
        fake.getSourcesCalls.push(options);
        if (fake.getSourcesError) return Promise.reject(fake.getSourcesError);
        return Promise.resolve(fake.screens.map((s) => ({ ...s })));
      },
    },
    screen: {
      getPrimaryDisplay: () => ({ ...fake.displays[0] }),
    },
    ipcMain: {
      handle: (name: string, handler: (event: unknown, ...args: unknown[]) => unknown) => {
        fake.handlers.set(name, handler);
      },
      removeHandler: (name: string) => {
        fake.handlers.delete(name);
      },
    },
  };
});

vi.mock('../src/main/ipcGuard', () => ({
  // Only the exact window object passes — the same rule as senderIs (event.sender is this window).
  senderIs: (event: unknown, win: unknown) => win !== null && win !== undefined && event === win,
}));

vi.mock('../src/main/service', () => ({
  serviceClient: () => (fake.online ? fake.client : null),
}));

vi.mock('../src/main/remoteStrip', () => ({
  remoteStripWindow: () => fake.strip,
  remoteStripShows: (id: string) => fake.strip.isVisible() && (fake.displayed === undefined || fake.displayed === id),
  dismissRemoteRequest: () => true,
}));

const SESSION_ID = '22222222-2222-4222-8222-22222222222b';
const OTHER_ID = '33333333-3333-4333-8333-33333333333c';

const sessionA: RemoteSession = {
  id: SESSION_ID,
  deviceId: 'device-1',
  deviceName: 'Phone',
  startedAt: 1_800_000_000_000,
  control: false,
};
const sessionB: RemoteSession = {
  id: OTHER_ID,
  deviceId: 'device-1',
  deviceName: 'Phone',
  startedAt: 1_800_000_000_000,
  control: true,
};

const stateWith = (session: RemoteSession | null): RemoteState => ({ requests: [], session });
const EMPTY: RemoteState = stateWith(null);
const SESSION: RemoteState = stateWith(sessionA);
const OTHER: RemoteState = stateWith(sessionB);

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

const loadCalls: Array<{ win: FakeWindow; query: Record<string, string> }> = [];
const attachCalls: FakeWindow[] = [];
const detachCalls: FakeWindow[] = [];
const callsOrder: string[] = [];

const loadPage = (win: import('electron').BrowserWindow, query: Record<string, string>): void => {
  loadCalls.push({ win: win as unknown as FakeWindow, query });
  callsOrder.push('load');
};

const fakeSource: RemoteCaptureSource = {
  kind: 'synthetic',
  attach(win) {
    attachCalls.push(win as unknown as FakeWindow);
    callsOrder.push('attach');
  },
  detach(win) {
    detachCalls.push(win as unknown as FakeWindow);
    callsOrder.push('detach');
  },
};

interface SetupOptions {
  client?: FakeClient | null;
  online?: boolean;
  source?: RemoteCaptureSource;
  visible?: boolean;
  state?: RemoteState;
}

const setup = (options: SetupOptions = {}): FakeClient => {
  if (fake.strip) {
    fake.strip.visible = options.visible ?? false;
    fake.strip.destroyed = false;
  }
  const client = options.client !== undefined ? options.client : makeClient(() => options.state ?? EMPTY);
  fake.client = client;
  fake.online = options.online ?? true;
  createRemoteCapture(loadPage, 'C:\\fake\\preload.js', 'C:\\fake\\icon.png', {
    source: options.source ?? fakeSource,
  });
  return client as FakeClient;
};

const flush = async (): Promise<void> => {
  for (let i = 0; i < 10; i += 1) await Promise.resolve();
};

const tick = async (ms: number = REMOTE_CAPTURE_POLL_MS): Promise<void> => {
  await vi.advanceTimersByTimeAsync(ms);
  await flush();
};

const invoke = (channel: string, sender: unknown, ...args: unknown[]): Promise<unknown> => {
  const handler = fake.handlers.get(channel);
  if (!handler) throw new Error(`handler not registered: ${channel}`);
  return Promise.resolve(handler(sender, ...args));
};

const captureWin = (): FakeWindow => {
  const win = fake.windows[fake.windows.length - 1];
  if (!win) throw new Error('capture window was not created');
  return win;
};

/** Bring a capture window up (strip visible + session) and report it started. */
const startRunning = async (options: { state?: RemoteState; client?: FakeClient; source?: RemoteCaptureSource } = {}): Promise<FakeWindow> => {
  setup({ visible: true, state: options.state ?? SESSION, ...(options.client ? { client: options.client } : {}), ...(options.source ? { source: options.source } : {}) });
  await flush();
  const win = captureWin();
  const result = await invoke('remoteCapture:started', win);
  expect(result).toEqual({ ok: true });
  return win;
};

const stopSent = (win: FakeWindow): Array<{ channel: string; payload: unknown }> =>
  win.webContents.sent.filter((item) => item.channel === 'remoteCapture:stop');

/** Simulate the page answering the stop command. */
const ackStop = async (win: FakeWindow): Promise<void> => {
  expect(await invoke('remoteCapture:stopped', win)).toEqual({ ok: true });
  await flush();
};

beforeEach(() => {
  vi.useFakeTimers();
  fake.displayed = undefined;
  fake.windows.length = 0;
  fake.handlers.clear();
  fake.strip = makeStrip();
  fake.online = true;
  fake.client = null;
  fake.displays = [{ id: 1 }];
  fake.screens = [
    { id: 'screen:1', name: 'Screen 1', display_id: '1' },
    { id: 'screen:2', name: 'Screen 2', display_id: '2' },
  ];
  fake.getSourcesCalls.length = 0;
  fake.getSourcesError = null;
  loadCalls.length = 0;
  attachCalls.length = 0;
  detachCalls.length = 0;
  callsOrder.length = 0;
  registerRemoteCaptureIpc();
});

afterEach(() => {
  destroyRemoteCapture();
  vi.useRealTimers();
});

describe('remoteCapture sources', () => {
  it('denies a late source enumeration after the handler is detached', async () => {
    const src = primaryScreenSource();
    const win = new BrowserWindow({});
    src.attach(win);
    const handler = (win as unknown as FakeWindow).webContents.session.handler as Function;
    const result = vi.fn();
    handler({frame:win.webContents.mainFrame}, result);
    src.detach(win);
    await flush();
    expect(result).toHaveBeenCalledWith({});
  });

  it('requires the strip to show this session, not just a card or a previous viewer', async () => {
    fake.displayed = OTHER_ID;
    setup({visible:true, state:SESSION});
    await flush();
    expect(fake.windows).toHaveLength(0);
    fake.displayed = SESSION_ID;
    await tick();
    const win = captureWin();
    fake.displayed = null;
    await tick();
    expect(stopSent(win)).toHaveLength(1);
  });

  it('times out stalled reads without waiting for the underlying request', async () => {
    let stall = false;
    const win = await startRunning({client:makeClient(()=>stall ? new Promise(()=>{}) : SESSION)});
    stall = true;
    await tick(4 * REMOTE_CAPTURE_POLL_MS);
    expect(stopSent(win)).toHaveLength(1);
  });

  it('does not admit an old read after cleanup arrived before the first window',async()=>{
    let reply!: (s:RemoteState)=>void;
    setup({visible:true,client:makeClient(()=>new Promise(resolve=>{reply=resolve;}))});
    expect(await remoteCaptureCleanup.stopView(SESSION_ID)).toBe(true);
    reply(SESSION);
    await flush();
    expect(fake.windows).toHaveLength(0);
  });

  it('aborts a capture page that never acknowledges startup',async()=>{
    setup({visible:true,state:SESSION});
    await flush();
    const win=captureWin();
    await tick(10001);
    expect(win.destroyed).toBe(true);
    expect(fake.windows).toHaveLength(1);
  });

  it('does not reuse a read after destruction and recreation',async()=>{
    let reply!: (s:RemoteState)=>void;
    setup({visible:true,client:makeClient(()=>new Promise(resolve=>{reply=resolve;}))});
    destroyRemoteCapture();
    setup({visible:true,state:EMPTY});
    await flush();
    reply(SESSION);
    await flush();
    expect(fake.windows).toHaveLength(0);
  });
  it('primaryScreenSource answers getDisplayMedia only for the capture main frame, only the primary screen', async () => {
    const source = primaryScreenSource();
    expect(source.kind).toBe('screen');
    const win = new BrowserWindow({}) as unknown as FakeWindow;
    source.attach(win as unknown as import('electron').BrowserWindow);

    expect(win.webContents.session.calls).toHaveLength(1);
    expect(win.webContents.session.calls[0].opts).toEqual({ useSystemPicker: false });
    const handler = win.webContents.session.handler as (
      request: { frame: { processId: number; routingId: number } | null },
      callback: (streams: Record<string, unknown>) => void,
    ) => void;
    expect(typeof handler).toBe('function');

    // Same main frame → the primary display's screen source (display id 1 → screen:1, never screen:2).
    const got: Array<Record<string, unknown>> = [];
    handler({ frame: win.webContents.mainFrame }, (streams) => got.push(streams));
    await flush();
    expect(fake.getSourcesCalls).toEqual([{ types: ['screen'], thumbnailSize: { width: 0, height: 0 } }]);
    expect(got).toEqual([{ video: { id: 'screen:1', name: 'Screen 1' } }]);

    // Another frame (a different renderer) is refused without listing sources.
    fake.getSourcesCalls.length = 0;
    const before = got.length;
    handler({ frame: { processId: 9999, routingId: 1 } }, (streams) => got.push(streams));
    await flush();
    expect(fake.getSourcesCalls).toHaveLength(0);
    expect(got.slice(before)).toEqual([{}]);

    // No frame at all is refused too.
    handler({ frame: null }, (streams) => got.push(streams));
    await flush();
    expect(got[got.length - 1]).toEqual({});

    // Primary display 2 → only screen:2.
    fake.displays = [{ id: 2 }];
    handler({ frame: win.webContents.mainFrame }, (streams) => got.push(streams));
    await flush();
    expect(got[got.length - 1]).toEqual({ video: { id: 'screen:2', name: 'Screen 2' } });

    // A primary display with no matching source is refused (no picker, no fallback).
    fake.displays = [{ id: 9 }];
    handler({ frame: win.webContents.mainFrame }, (streams) => got.push(streams));
    await flush();
    expect(got[got.length - 1]).toEqual({});

    // A failing source list is refused.
    fake.displays = [{ id: 1 }];
    fake.getSourcesError = new Error('no sources');
    handler({ frame: win.webContents.mainFrame }, (streams) => got.push(streams));
    await flush();
    expect(got[got.length - 1]).toEqual({});
    fake.getSourcesError = null;

    // A destroyed window is refused even if the frame still matches.
    win.destroyed = true;
    const count = got.length;
    handler({ frame: win.webContents.mainFrame }, (streams) => got.push(streams));
    await flush();
    expect(got[got.length - 1]).toEqual({});
    expect(got).toHaveLength(count + 1);
  });

  it('primaryScreenSource detach clears the handler once and tolerates a broken session', () => {
    const source = primaryScreenSource();
    const win = new BrowserWindow({}) as unknown as FakeWindow;
    source.attach(win as unknown as import('electron').BrowserWindow);
    source.detach(win as unknown as import('electron').BrowserWindow);
    expect(win.webContents.session.calls[1]).toEqual({ handler: null });
    // A second detach is a no-op.
    source.detach(win as unknown as import('electron').BrowserWindow);
    expect(win.webContents.session.calls).toHaveLength(2);

    // Even if the session throws while clearing, detach never throws.
    const source2 = primaryScreenSource();
    const win2 = new BrowserWindow({}) as unknown as FakeWindow;
    source2.attach(win2 as unknown as import('electron').BrowserWindow);
    win2.webContents.session.setDisplayMediaRequestHandler = () => {
      throw new Error('session gone');
    };
    expect(() => source2.detach(win2 as unknown as import('electron').BrowserWindow)).not.toThrow();
  });

  it('syntheticSource installs no display-media handler and never throws', () => {
    const source = syntheticSource();
    expect(source.kind).toBe('synthetic');
    const win = new BrowserWindow({}) as unknown as FakeWindow;
    expect(() => source.attach(win as unknown as import('electron').BrowserWindow)).not.toThrow();
    expect(() => source.detach(win as unknown as import('electron').BrowserWindow)).not.toThrow();
    expect(win.webContents.session.calls).toHaveLength(0);
  });
});

describe('remoteCapture window, source injection and the strip-first gate', () => {
  it('creates nothing while the strip is hidden, then a hidden unfocusable capture page once the strip shows', async () => {
    setup({ visible: false, state: SESSION });
    await flush();
    expect(fake.windows).toHaveLength(0);
    expect(remoteCaptureWindow()).toBeNull();
    expect(attachCalls).toHaveLength(0);
    expect(loadCalls).toHaveLength(0);

    // Polling keeps reading, but the strip stays hidden → still no capture window.
    await tick(REMOTE_CAPTURE_POLL_MS * 3);
    expect(fake.windows).toHaveLength(0);

    // The strip becomes visible: the 'show' event triggers an immediate read (no 1 s wait).
    fake.strip.show();
    await flush();
    expect(fake.windows).toHaveLength(1);
    const win = captureWin();
    expect(remoteCaptureWindow()).toBe(win);
    expect(win.destroyed).toBe(false);
    expect(win.visible).toBe(false);
    expect(win.options).toMatchObject({
      width: 640,
      height: 360,
      show: false,
      frame: false,
      focusable: false,
      skipTaskbar: true,
      resizable: false,
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      icon: 'C:\\fake\\icon.png',
      title: 'Tellurion',
    });
    expect(win.options.webPreferences).toEqual({
      partition: 'tellurion-remote-capture',
      preload: 'C:\\fake\\preload.js',
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      backgroundThrottling: false,
    });
    expect(loadCalls).toEqual([{ win, query: { window: 'remote-capture', source: 'synthetic' } }]);
    expect(attachCalls).toEqual([win]);
    expect(callsOrder).toEqual(['attach', 'load']);
    const openHandler = win.webContents.windowOpenHandler as () => unknown;
    expect(openHandler()).toEqual({ action: 'deny' });
    let prevented = 0;
    win.webContents.navHandlers[0]({ preventDefault: () => (prevented += 1) });
    expect(prevented).toBe(1);
  });

  it('a shown strip with only a pending request starts nothing; a session appearing later starts capture', async () => {
    let state: RemoteState = {
      requests: [
        {
          id: '11111111-1111-4111-8111-11111111111a',
          deviceId: 'device-1',
          deviceName: 'Phone',
          kind: 'view',
          expiresAt: 1_800_000_000_000,
        },
      ],
      session: null,
    };
    setup({ visible: true, client: makeClient(() => state) });
    await flush();
    await tick(REMOTE_CAPTURE_POLL_MS * 2);
    expect(fake.windows).toHaveLength(0);

    state = SESSION;
    await tick();
    expect(fake.windows).toHaveLength(1);
    expect(loadCalls[0].query).toEqual({ window: 'remote-capture', source: 'synthetic' });
  });

  it('reads GET /v1/remote every second on its own and starts once the strip is already visible', async () => {
    const client = setup({ visible: false, state: SESSION });
    await flush();
    expect(client.calls.map((call) => `${call.method ?? 'GET'} ${call.path}`)).toEqual(['GET /v1/remote']);

    await vi.advanceTimersByTimeAsync(999);
    expect(client.calls).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    await flush();
    expect(client.calls).toHaveLength(2);

    // Strip is visible now; the next poll (no show event needed) starts the capture page.
    fake.strip.visible = true;
    await tick();
    expect(fake.windows).toHaveLength(1);
  });

  it('the production source is injected as source=screen and installs the display-media handler', async () => {
    setup({ visible: true, state: SESSION, source: primaryScreenSource() });
    await flush();
    const win = captureWin();
    expect(loadCalls).toEqual([{ win, query: { window: 'remote-capture', source: 'screen' } }]);
    expect(win.webContents.session.calls).toHaveLength(1);
    expect(typeof win.webContents.session.calls[0].handler).toBe('function');
    expect(win.webContents.session.calls[0].opts).toEqual({ useSystemPicker: false });

    await invoke('remoteCapture:started', win);
    fake.strip.hide();
    await ackStop(win);
    expect(win.destroyed).toBe(true);
    // detach clears the handler when the capture page goes away
    expect(win.webContents.session.calls.some((call) => call.handler === null)).toBe(true);
  });

  it('a failing source attach or loadPage stops and closes the page at once without loading it', async () => {
    const badAttach: RemoteCaptureSource = {
      kind: 'synthetic',
      attach() {
        throw new Error('no source');
      },
      detach(win) {
        detachCalls.push(win as unknown as FakeWindow);
      },
    };
    setup({ visible: true, state: SESSION, source: badAttach });
    await flush();
    expect(fake.windows).toHaveLength(1);
    const win = captureWin();
    expect(win.destroyed).toBe(true);
    expect(loadCalls).toHaveLength(0);
    expect(detachCalls).toEqual([win]);
    expect(remoteCaptureWindow()).toBeNull();

    destroyRemoteCapture();
    fake.windows.length = 0;
    fake.strip = makeStrip();
    fake.strip.visible = true;
    fake.client = makeClient(() => SESSION);
    loadCalls.length = 0;
    createRemoteCapture(
      () => {
        throw new Error('load failed');
      },
      'C:\\fake\\preload.js',
      'C:\\fake\\icon.png',
      { source: fakeSource },
    );
    await flush();
    const win2 = captureWin();
    expect(win2.destroyed).toBe(true);
    expect(detachCalls).toContain(win2);
    expect(remoteCaptureWindow()).toBeNull();
  });
});

describe('remoteCapture IPC: sender checks and strict arguments', () => {
  it('rejects every channel from the main window, the pet, the strip, null or a stale window', async () => {
    await startRunning();
    const win = captureWin();
    const others: unknown[] = ['main', 'pet', fake.strip, null, undefined, {}, new BrowserWindow({})];
    for (const channel of ['remoteCapture:started', 'remoteCapture:stopped', 'remoteCapture:error']) {
      for (const sender of others) {
        const args = channel === 'remoteCapture:error' ? ['boom'] : [];
        expect(await invoke(channel, sender, ...args)).toEqual({ ok: false, code: 'FORBIDDEN' });
      }
    }
    expect(win.destroyed).toBe(false);
    expect(stopSent(win)).toHaveLength(0);
  });

  it('started: only the capture window, no arguments, only while starting', async () => {
    setup({ visible: true, state: SESSION });
    await flush();
    const win = captureWin();
    expect(await invoke('remoteCapture:started', win, 'extra')).toEqual({ ok: false, code: 'INVALID' });
    expect(await invoke('remoteCapture:started', win)).toEqual({ ok: true });
    // A second started (e.g. a remount) is refused and changes nothing.
    expect(await invoke('remoteCapture:started', win)).toEqual({ ok: false, code: 'INVALID' });
    expect(win.destroyed).toBe(false);
    expect(stopSent(win)).toHaveLength(0);
  });

  it('stopped: strict arguments, and a spontaneous stopped closes the page and blocks a restart for that session', async () => {
    await startRunning();
    const win = captureWin();
    expect(await invoke('remoteCapture:stopped', win, 'extra')).toEqual({ ok: false, code: 'INVALID' });
    expect(win.destroyed).toBe(false);
    expect(stopSent(win)).toHaveLength(0);

    expect(await invoke('remoteCapture:stopped', win)).toEqual({ ok: true });
    await flush();
    expect(win.destroyed).toBe(true);
    expect(remoteCaptureWindow()).toBeNull();
    expect(detachCalls).toEqual([win]);

    // Same session still in the snapshot: never restarted for it.
    await tick(REMOTE_CAPTURE_POLL_MS * 3);
    expect(fake.windows).toHaveLength(1);

    // Once the snapshot clears and a different session appears, capture starts again.
    let state: RemoteState = EMPTY;
    fake.client = makeClient(() => state);
    await tick();
    state = OTHER;
    await tick();
    expect(fake.windows).toHaveLength(2);
    expect(remoteCaptureWindow()).toBe(fake.windows[1]);
  });

  it('error: strict message argument; a valid report stops and closes the page at once', async () => {
    await startRunning();
    const win = captureWin();
    for (const args of [[], ['a', 'b'], [''], ['x'.repeat(201)], [42], [null], [undefined]]) {
      expect(await invoke('remoteCapture:error', win, ...args)).toEqual({ ok: false, code: 'INVALID' });
    }
    expect(win.destroyed).toBe(false);
    expect(stopSent(win)).toHaveLength(0);

    expect(await invoke('remoteCapture:error', win, 'capture failed')).toEqual({ ok: true });
    await flush();
    expect(win.destroyed).toBe(true);
    expect(stopSent(win)).toHaveLength(1);
    expect(detachCalls).toEqual([win]);
    expect(remoteCaptureWindow()).toBeNull();

    // No automatic retry for the same session after an error.
    await tick(REMOTE_CAPTURE_POLL_MS * 3);
    expect(fake.windows).toHaveLength(1);

    // The closed window can no longer report.
    expect(await invoke('remoteCapture:started', win)).toEqual({ ok: false, code: 'FORBIDDEN' });
  });

  it('render-process-gone, did-fail-load and a page that closes on its own end capture without a restart', async () => {
    let win = await startRunning();
    win.webContents.emit('render-process-gone', {}, { reason: 'crashed' });
    await flush();
    expect(win.destroyed).toBe(true);
    expect(remoteCaptureWindow()).toBeNull();
    expect(detachCalls).toContain(win);

    destroyRemoteCapture();
    fake.windows.length = 0;
    fake.strip = makeStrip();
    win = await startRunning();
    win.webContents.emit('did-fail-load', {}, -2, 'failed', 'url', true);
    await flush();
    expect(win.destroyed).toBe(true);
    expect(remoteCaptureWindow()).toBeNull();

    destroyRemoteCapture();
    fake.windows.length = 0;
    fake.strip = makeStrip();
    win = await startRunning();
    // The page/window disappears on its own (not through a stop).
    const before = detachCalls.length;
    win.destroyed = true;
    win.emit('closed');
    expect(remoteCaptureWindow()).toBeNull();
    expect(detachCalls.length).toBe(before + 1);
    await tick(REMOTE_CAPTURE_POLL_MS * 3);
    expect(fake.windows).toHaveLength(1);
  });

  it('the stopped ack is refused from a non-capture sender', async () => {
    await startRunning();
    const win = captureWin();
    fake.strip.hide();
    expect(stopSent(win)).toHaveLength(1);
    expect(await invoke('remoteCapture:stopped', 'main')).toEqual({ ok: false, code: 'FORBIDDEN' });
    expect(win.destroyed).toBe(false);
    await ackStop(win);
    expect(win.destroyed).toBe(true);
  });
});

describe('remoteCapture stop rules', () => {
  it('strip hide / close / closed each send the stop command, wait for the ack, then destroy and detach', async () => {
    for (const event of ['hide', 'close', 'closed'] as const) {
      if (event !== 'hide') {
        destroyRemoteCapture();
        fake.windows.length = 0;
        fake.strip = makeStrip();
        detachCalls.length = 0;
      }
      const win = await startRunning();
      if (event === 'hide') fake.strip.hide();
      else if (event === 'close') fake.strip.emit('close');
      else fake.strip.emit('closed');
      expect(stopSent(win)).toEqual([{ channel: 'remoteCapture:stop', payload: undefined }]);
      expect(win.destroyed).toBe(false);
      await ackStop(win);
      expect(win.destroyed).toBe(true);
      expect(remoteCaptureWindow()).toBeNull();
      expect(detachCalls).toContain(win);
      // Still present in the snapshot → no restart for this session.
      await tick(REMOTE_CAPTURE_POLL_MS * 2);
      expect(fake.windows).toHaveLength(1);
    }
  });

  it('without a page ack the stop still completes after the ack timeout (fake clock)', async () => {
    const win = await startRunning();
    fake.strip.hide();
    expect(stopSent(win)).toHaveLength(1);
    await tick(REMOTE_CAPTURE_STOP_ACK_MS - 1);
    expect(win.destroyed).toBe(false);
    await tick(1);
    expect(win.destroyed).toBe(true);
    expect(remoteCaptureWindow()).toBeNull();
    expect(detachCalls).toEqual([win]);
  });

  it('repeated stop calls share one stop and never send a second stop command; stopping again is a no-op', async () => {
    await startRunning();
    const win = captureWin();
    fake.strip.hide();
    const first = remoteCaptureCleanup.stopView(SESSION_ID);
    const second = remoteCaptureCleanup.stopView(SESSION_ID);
    expect(second).toBe(first);
    expect(stopSent(win)).toHaveLength(1);
    expect(win.destroyed).toBe(false);
    await ackStop(win);
    expect(await first).toBe(true);
    expect(await second).toBe(true);
    expect(win.destroyed).toBe(true);
    expect(stopSent(win)).toHaveLength(1);

    expect(await remoteCaptureCleanup.stopView(SESSION_ID)).toBe(true);
    expect(stopSent(win)).toHaveLength(1);
    expect(win.destroyCount).toBe(1);
  });

  it('remoteCleanup stopView is session-scoped, idempotent and confirms the other three actions', async () => {
    await startRunning();
    const win = captureWin();
    expect(await remoteCaptureCleanup.cancelPendingRequest(null)).toBe(true);
    expect(await remoteCaptureCleanup.clearInputQueue(SESSION_ID)).toBe(true);
    expect(await remoteCaptureCleanup.releasePointer(SESSION_ID)).toBe(true);

    // Another session / null: nothing of ours to stop, and this session's capture is untouched.
    expect(await remoteCaptureCleanup.stopView(OTHER_ID)).toBe(true);
    expect(await remoteCaptureCleanup.stopView(null)).toBe(true);
    expect(win.destroyed).toBe(false);
    expect(stopSent(win)).toHaveLength(0);

    // The matching session: stops and answers true only after the page is really gone.
    const stopped = Promise.resolve(remoteCaptureCleanup.stopView(SESSION_ID));
    let resolved = false;
    void stopped.then(() => {
      resolved = true;
    });
    await flush();
    expect(resolved).toBe(false);
    expect(stopSent(win)).toHaveLength(1);
    await ackStop(win);
    expect(await stopped).toBe(true);
    expect(win.destroyed).toBe(true);
    expect(await remoteCaptureCleanup.stopView(SESSION_ID)).toBe(true);

    // With no capture page at all, stopView is already satisfied.
    expect(await remoteCaptureCleanup.stopView(OTHER_ID)).toBe(true);
  });

  it('every stop step runs even when an earlier one throws (send, detach, destroy)', async () => {
    // (a) send throws → the ack still finishes the stop.
    let win = await startRunning();
    win.webContents.throwOnSend = true;
    fake.strip.hide();
    expect(win.destroyed).toBe(false);
    await ackStop(win);
    expect(win.destroyed).toBe(true);
    expect(detachCalls).toEqual([win]);

    // (b) detach throws → the window is still destroyed and the cleanup action still confirms.
    destroyRemoteCapture();
    fake.windows.length = 0;
    fake.strip = makeStrip();
    fake.strip.visible = true;
    fake.client = makeClient(() => SESSION);
    const detachThrows: RemoteCaptureSource = {
      kind: 'synthetic',
      attach() {},
      detach() {
        throw new Error('detach failed');
      },
    };
    loadCalls.length = 0;
    createRemoteCapture(loadPage, 'C:\\fake\\preload.js', 'C:\\fake\\icon.png', { source: detachThrows });
    await flush();
    win = captureWin();
    await invoke('remoteCapture:started', win);
    const stopPromise = remoteCaptureCleanup.stopView(SESSION_ID);
    await ackStop(win);
    expect(await stopPromise).toBe(true);
    expect(win.destroyed).toBe(true);
    expect(remoteCaptureWindow()).toBeNull();

    // (c) If destruction fails, retain the window until a retry can confirm its destruction.
    destroyRemoteCapture();
    fake.windows.length = 0;
    fake.strip = makeStrip();
    fake.strip.visible = true;
    fake.client = makeClient(() => SESSION);
    loadCalls.length = 0;
    attachCalls.length = 0;
    detachCalls.length = 0;
    createRemoteCapture(loadPage, 'C:\\fake\\preload.js', 'C:\\fake\\icon.png', { source: fakeSource });
    await flush();
    win = captureWin();
    await invoke('remoteCapture:started', win);
    win.destroyError = new Error('destroy failed');
    const stuck = remoteCaptureCleanup.stopView(SESSION_ID);
    await ackStop(win);
    expect(await stuck).toBe(false);
    expect(win.destroyed).toBe(false);
    expect(detachCalls).toEqual([win]);
    expect(remoteCaptureWindow()).toBe(win);
    expect(await remoteCaptureCleanup.stopView(SESSION_ID)).toBe(false);
    await tick(REMOTE_CAPTURE_POLL_MS * 2);
    expect(fake.windows).toHaveLength(1);
    win.destroyError = null;
    expect(await remoteCaptureCleanup.stopView(SESSION_ID)).toBe(true);
    expect(win.destroyed).toBe(true);
  });

  it('offline: stops only after 3 consecutive unreadable reads, without waiting for the service', async () => {
    const win = await startRunning();
    fake.online = false;

    await tick();
    expect(win.destroyed).toBe(false);
    await tick();
    expect(win.destroyed).toBe(false);
    expect(stopSent(win)).toHaveLength(0);

    await tick(); // third consecutive failure → stop now (no service reply involved)
    expect(stopSent(win)).toHaveLength(1);
    expect(win.destroyed).toBe(false);
    await ackStop(win);
    expect(win.destroyed).toBe(true);
    expect(detachCalls).toEqual([win]);
  });

  it('a successful read resets the failure counter; only 3 consecutive failures stop', async () => {
    let fail = false;
    const client = makeClient(() => {
      if (fail) throw new Error('ECONNREFUSED');
      return SESSION;
    });
    const win = await startRunning({ client });
    expect(REMOTE_CAPTURE_MAX_FAILS).toBe(3);

    fail = true;
    await tick();
    await tick();
    expect(stopSent(win)).toHaveLength(0);
    fail = false;
    await tick(); // success resets the counter
    fail = true;
    await tick();
    await tick();
    expect(stopSent(win)).toHaveLength(0);
    expect(win.destroyed).toBe(false);
    await tick(); // 3 in a row
    expect(stopSent(win)).toHaveLength(1);
    await ackStop(win);
    expect(win.destroyed).toBe(true);
  });

  it('a snapshot without a session stops at once; a new session afterwards starts a fresh capture page', async () => {
    let state: RemoteState = SESSION;
    const client = makeClient(() => state);
    const win = await startRunning({ client });

    state = EMPTY;
    await tick(); // first empty snapshot is enough — not 3
    expect(stopSent(win)).toHaveLength(1);
    await ackStop(win);
    expect(win.destroyed).toBe(true);

    state = OTHER;
    await tick();
    expect(fake.windows).toHaveLength(2);
    const next = captureWin();
    expect(next).not.toBe(win);
    expect(await invoke('remoteCapture:started', next)).toEqual({ ok: true });
  });

  it('when the session changes, the old capture page is stopped before the new one starts', async () => {
    let state: RemoteState = SESSION;
    const client = makeClient(() => state);
    const first = await startRunning({ client });
    expect(client.calls.length).toBeGreaterThanOrEqual(1);

    state = OTHER;
    await tick();
    expect(stopSent(first)).toHaveLength(1);
    expect(first.destroyed).toBe(false);
    await ackStop(first);
    expect(first.destroyed).toBe(true);
    await flush();
    expect(fake.windows).toHaveLength(2);
    const second = captureWin();
    expect(second.destroyed).toBe(false);
    expect(await invoke('remoteCapture:started', second)).toEqual({ ok: true });
    expect(loadCalls[loadCalls.length - 1].win).toBe(second);
  });

  it('drops a late snapshot from an older read', async () => {
    const pending: Array<(value: RemoteState) => void> = [];
    const client = makeClient(() => new Promise<RemoteState>((resolve) => pending.push(resolve)));
    setup({ visible: false, client });
    await flush();
    expect(pending).toHaveLength(1); // read #1 (created before the strip is visible)

    fake.strip.show(); // immediate read #2
    await flush();
    expect(pending).toHaveLength(2);

    pending[1](SESSION); // newer read first
    await flush();
    expect(fake.windows).toHaveLength(1);
    const win = captureWin();

    pending[0](EMPTY); // older read resolves late → must be ignored (would otherwise stop capture)
    await flush();
    expect(win.destroyed).toBe(false);
    expect(stopSent(win)).toHaveLength(0);
    expect(remoteCaptureWindow()).toBe(win);
  });

  it('destroyRemoteCapture stops polling, destroys the page, completes a pending stop and allows a re-create', async () => {
    const win = await startRunning();
    const client = fake.client as FakeClient;
    const reads = client.calls.length;
    destroyRemoteCapture();
    expect(win.destroyed).toBe(true);
    expect(stopSent(win)).toHaveLength(1);
    expect(remoteCaptureWindow()).toBeNull();
    expect(detachCalls).toEqual([win]);
    await tick(REMOTE_CAPTURE_POLL_MS * 5);
    expect(client.calls).toHaveLength(reads);
    expect(await invoke('remoteCapture:started', win)).toEqual({ ok: false, code: 'FORBIDDEN' });
    expect(() => destroyRemoteCapture()).not.toThrow();

    // A pending stop is completed (resolved) by destroyRemoteCapture.
    destroyRemoteCapture();
    fake.windows.length = 0;
    fake.strip = makeStrip();
    fake.client = makeClient(() => SESSION);
    attachCalls.length = 0;
    detachCalls.length = 0;
    fake.strip.visible = true;
    createRemoteCapture(loadPage, 'C:\\fake\\preload.js', 'C:\\fake\\icon.png', { source: fakeSource });
    await flush();
    const second = captureWin();
    await invoke('remoteCapture:started', second);
    fake.strip.hide();
    const stopping = remoteCaptureCleanup.stopView(SESSION_ID);
    destroyRemoteCapture();
    expect(await stopping).toBe(true);
    expect(second.destroyed).toBe(true);
    expect(detachCalls).toEqual([second]);
    await tick(REMOTE_CAPTURE_POLL_MS * 2);
    expect(fake.windows).toHaveLength(1);

    // Re-create works again (activate / new main window).
    destroyRemoteCapture();
    fake.windows.length = 0;
    fake.strip = makeStrip();
    fake.client = makeClient(() => SESSION);
    fake.strip.visible = true;
    attachCalls.length = 0;
    detachCalls.length = 0;
    loadCalls.length = 0;
    createRemoteCapture(loadPage, 'C:\\fake\\preload.js', 'C:\\fake\\icon.png', { source: fakeSource });
    await flush();
    expect(fake.windows).toHaveLength(1);
    expect(loadCalls[0].query).toEqual({ window: 'remote-capture', source: 'synthetic' });
    expect(attachCalls).toEqual([captureWin()]);
    const third = captureWin();
    await invoke('remoteCapture:started', third);
    destroyRemoteCapture();
    expect(third.destroyed).toBe(true);
    expect(detachCalls).toEqual([third]);
  });
});

describe('S407 captureFrame', () => {
  const JPEG = Uint8Array.from([0xff, 0xd8, 0xff, 0xe0, 1]);
  const asked = (win: FakeWindow) => win.webContents.sent.filter((s) => s.channel === 'remoteCapture:grab').map((s) => s.payload as { id: number; width: number });

  it('returns the picture the page drew for this session, one at a time', async () => {
    const win = await startRunning();
    const shot = captureFrame(SESSION_ID, 900);
    expect(asked(win)).toMatchObject([{ width: 900 }]);
    expect(await captureFrame(SESSION_ID, 900)).toBeNull();
    const [{ id }] = asked(win);
    expect(await invoke('remoteCapture:frame', makeStrip(), id, JPEG, 640, 400)).toEqual({ ok: false, code: 'FORBIDDEN' });
    expect(await invoke('remoteCapture:frame', win, id + 1, JPEG, 640, 400)).toEqual({ ok: false, code: 'STALE' });
    expect(await invoke('remoteCapture:frame', win, id, JPEG, 640, 400)).toEqual({ ok: true });
    expect(await shot).toEqual({ data: JPEG, width: 640, height: 400 });
  });

  it('never asks the page for another session, before it runs or while the strip is hidden', async () => {
    setup({ visible: true, state: SESSION });
    await flush();
    const win = captureWin();
    expect(await captureFrame(SESSION_ID, 900)).toBeNull();
    await invoke('remoteCapture:started', win);
    expect(await captureFrame('11111111-1111-4111-8111-111111111111', 900)).toBeNull();
    fake.strip!.visible = false;
    expect(await captureFrame(SESSION_ID, 900)).toBeNull();
    expect(asked(win)).toEqual([]);
  });

  it('drops a picture that was drawn while the session was being stopped', async () => {
    const win = await startRunning();
    const shot = captureFrame(SESSION_ID, 900);
    const stopping = remoteCaptureCleanup.stopView(SESSION_ID);
    await invoke('remoteCapture:frame', win, asked(win)[0].id, JPEG, 640, 400);
    expect(await shot).toBeNull();
    await ackStop(win);
    await stopping;
  });

  it('gives up on a page that does not answer or sends something else, and can ask again', async () => {
    const win = await startRunning();
    const silent = captureFrame(SESSION_ID, 900);
    await vi.advanceTimersByTimeAsync(1600);
    expect(await silent).toBeNull();
    for (const [data, w, h] of [[Uint8Array.from([1, 2, 3, 4]), 640, 400], ['x', 640, 400], [JPEG, 0, 400], [JPEG, 5000, 400], [new Uint8Array(400 * 1024).fill(0xff), 640, 400]]) {
      const shot = captureFrame(SESSION_ID, 900);
      expect(await invoke('remoteCapture:frame', win, asked(win).at(-1)!.id, data, w, h)).toEqual({ ok: false, code: 'INVALID' });
      expect(await shot).toBeNull();
    }
  });
});
