// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import type { Channel } from '../../protocol/index';
import { DEFAULT_CONTROL, type DesktopControlSettings } from '../src/shared/control/settings';
import type { OpenPlan } from '../src/shared/control/desktopControlRules';
import {
  applyCommandBarSettings,
  commandBarState,
  commandBarWindow,
  createCommandBar,
  destroyCommandBar,
  registerCommandBarIpc,
  toggleCommandBar,
  COMMAND_BAR_HEIGHT,
  COMMAND_BAR_WIDTH,
} from '../src/main/commandBar';

interface FakeWebContents {
  sent: Array<{ channel: string; payload: unknown }>;
  windowOpenHandler: unknown;
  navHandlers: Array<(event: { preventDefault(): void }) => void>;
  focusCount: number;
  send(channel: string, payload?: unknown): void;
  setWindowOpenHandler(handler: unknown): void;
  on(event: string, listener: (event: { preventDefault(): void }) => void): void;
  focus(): void;
}

interface FakeWindow {
  options: Record<string, unknown>;
  webContents: FakeWebContents;
  bounds: { x: number; y: number; width: number; height: number };
  visible: boolean;
  focused: boolean;
  destroyed: boolean;
  showCount: number;
  hideCount: number;
  destroyCount: number;
  moveTopCount: number;
  focusCount: number;
  alwaysOnTop: Array<{ flag: boolean; level?: string }>;
  visibleOnAllWorkspaces: boolean;
  handlers: Map<string, Array<(...args: any[]) => unknown>>;
  emit(event: string, ...args: unknown[]): void;
  getBounds(): { x: number; y: number; width: number; height: number };
  setBounds(next: { x?: number; y?: number; width?: number; height?: number }): void;
  isVisible(): boolean;
  isFocused(): boolean;
  isDestroyed(): boolean;
  show(): void;
  hide(): void;
  focus(): void;
  moveTop(): void;
  destroy(): void;
}

interface FakeDisplay {
  workArea: { x: number; y: number; width: number; height: number };
}

const fake = vi.hoisted(() => ({
  windows: [] as FakeWindow[],
  handlers: new Map<string, (event: unknown, ...args: unknown[]) => unknown>(),
  registered: new Map<string, () => void>(),
  registerResult: true,
  registerThrows: false,
  stopDesktopTask: vi.fn(() => false),
  registerCalls: [] as string[],
  unregisterCalls: [] as string[],
  openExternalCalls: [] as string[],
  openExternalImpl: null as null | ((url: string) => Promise<void>),
  cursor: { x: 100, y: 100 },
  displays: [] as FakeDisplay[],
  mainWindow: { id: 'main' } as unknown,
  client: null as unknown,
}));

vi.mock('electron', () => {
  class FakeBrowserWindow {
    options: Record<string, unknown>;
    webContents: FakeWebContents;
    bounds: { x: number; y: number; width: number; height: number };
    visible = false;
    focused = false;
    destroyed = false;
    showCount = 0;
    hideCount = 0;
    destroyCount = 0;
    moveTopCount = 0;
    focusCount = 0;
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
        sent: [],
        windowOpenHandler: null,
        navHandlers: [],
        focusCount: 0,
        send: (channel, payload) => {
          webContents.sent.push({ channel, payload });
        },
        setWindowOpenHandler: (handler) => {
          webContents.windowOpenHandler = handler;
        },
        on: (event, listener) => {
          if (event === 'will-navigate') webContents.navHandlers.push(listener);
        },
        focus: () => {
          webContents.focusCount += 1;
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

    isFocused(): boolean {
      return this.focused;
    }

    isDestroyed(): boolean {
      return this.destroyed;
    }

    show(): void {
      this.visible = true;
      this.showCount += 1;
    }

    hide(): void {
      this.visible = false;
      this.focused = false;
      this.hideCount += 1;
    }

    focus(): void {
      this.focused = true;
      this.focusCount += 1;
    }

    moveTop(): void {
      this.moveTopCount += 1;
    }

    destroy(): void {
      this.destroyed = true;
      this.visible = false;
      this.focused = false;
      this.destroyCount += 1;
    }
  }

  return {
    BrowserWindow: FakeBrowserWindow,
    globalShortcut: {
      register: (accelerator: string, callback: () => void): boolean => {
        fake.registerCalls.push(accelerator);
        if (fake.registerThrows) throw new Error('invalid accelerator');
        if (!fake.registerResult) return false;
        fake.registered.set(accelerator, callback);
        return true;
      },
      unregister: (accelerator: string): void => {
        fake.unregisterCalls.push(accelerator);
        fake.registered.delete(accelerator);
      },
    },
    screen: {
      getPrimaryDisplay: () => fake.displays[0],
      getCursorScreenPoint: () => fake.cursor,
      getDisplayNearestPoint: () => {
        for (const display of fake.displays) {
          const area = display.workArea;
          if (fake.cursor.x >= area.x && fake.cursor.x < area.x + area.width) return display;
        }
        return fake.displays[0];
      },
    },
    shell: {
      openExternal: (url: string): Promise<void> => {
        fake.openExternalCalls.push(url);
        return fake.openExternalImpl ? fake.openExternalImpl(url) : Promise.resolve();
      },
    },
    ipcMain: {
      handle: (channel: string, handler: (event: unknown, ...args: unknown[]) => unknown): void => {
        fake.handlers.set(channel, handler);
      },
      removeHandler: (channel: string): void => {
        fake.handlers.delete(channel);
      },
    },
  };
});

vi.mock('../src/main/ipcGuard', () => ({
  senderIs: (event: unknown, win: unknown): boolean => win != null && event === win,
}));

vi.mock('../src/main/service', () => ({
  serviceClient: (): unknown => fake.client,
  stopDesktopTask: fake.stopDesktopTask,
}));

const loadCalls: Array<{ win: FakeWindow; query: Record<string, string> }> = [];

const loadPage = (win: import('electron').BrowserWindow, query: Record<string, string>): void => {
  loadCalls.push({ win: win as unknown as FakeWindow, query });
};

const ON: DesktopControlSettings = {
  ...DEFAULT_CONTROL,
  commandBarEnabled: true,
  shortcut: 'Ctrl+Alt+Space',
};

const OFF: DesktopControlSettings = {
  ...DEFAULT_CONTROL,
  commandBarEnabled: false,
};

let env: { openUrl: Mock; launch: Mock };

const defaultDisplays = (): FakeDisplay[] => [
  { workArea: { x: 0, y: 0, width: 1920, height: 1080 } },
  { workArea: { x: 1920, y: 0, width: 1920, height: 1080 } },
];

const invoke = (channel: string, sender: unknown, ...args: unknown[]): Promise<unknown> => {
  const handler = fake.handlers.get(channel);
  if (!handler) throw new Error(`handler not registered: ${channel}`);
  return Promise.resolve(handler(sender, ...args));
};

const openBar = (): FakeWindow => {
  applyCommandBarSettings(ON);
  const win = fake.windows[fake.windows.length - 1];
  if (!win) throw new Error('command bar window was not created');
  return win;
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

interface ClientCall {
  path: string;
  method?: string;
  body?: unknown;
}

interface FakeClient {
  calls: ClientCall[];
  request(path: string, method?: string, body?: unknown): Promise<unknown>;
}

const makeClient = (handler: (call: ClientCall) => unknown = () => ({ seq: 1, items: [] })): FakeClient => {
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

const teamChannel = (id: string, channelSeq: number, memberIds: string[] = ['u1', 'u2']): Channel =>
  ({ id, kind: 'team', channelSeq, memberIds } as unknown as Channel);

const directChannel = (id: string, channelSeq: number): Channel =>
  ({ id, kind: 'direct', channelSeq, memberIds: ['u1', 'u9'] } as unknown as Channel);

beforeEach(() => {
  destroyCommandBar();
  fake.stopDesktopTask.mockReset().mockReturnValue(false);
  fake.windows.length = 0;
  fake.handlers.clear();
  fake.registered.clear();
  fake.registerResult = true;
  fake.registerThrows = false;
  fake.registerCalls.length = 0;
  fake.unregisterCalls.length = 0;
  fake.openExternalCalls.length = 0;
  fake.openExternalImpl = null;
  fake.cursor = { x: 100, y: 100 };
  fake.displays = defaultDisplays();
  fake.client = null;
  loadCalls.length = 0;
  env = {
    openUrl: vi.fn(async () => undefined),
    launch: vi.fn(async () => undefined),
  };
  registerCommandBarIpc(
    () => fake.mainWindow as unknown as import('electron').BrowserWindow,
    env as unknown as import('../src/main/commandBar').CommandBarEnvironment,
  );
  createCommandBar(loadPage, 'C:\\fake\\preload.js', 'C:\\fake\\icon.png');
});

afterEach(() => {
  destroyCommandBar();
});

describe('commandBar: shortcut and window lifecycle', () => {
  it('starts disabled before any settings are applied', () => {
    expect(commandBarState()).toEqual({ enabled: false, shortcut: '', shortcutOk: true });
    expect(commandBarWindow()).toBeNull();
    expect(fake.windows).toHaveLength(0);
  });

  it('registers the shortcut and creates one hidden frameless always-on-top window', () => {
    const state = applyCommandBarSettings(ON);
    expect(state).toEqual({ enabled: true, shortcut: 'Ctrl+Alt+Space', shortcutOk: true });
    expect(fake.registerCalls).toEqual(['Ctrl+Alt+Space']);
    expect(fake.registered.has('Ctrl+Alt+Space')).toBe(true);
    expect(fake.windows).toHaveLength(1);

    const win = fake.windows[0];
    expect(commandBarWindow()).toBe(win);
    expect(loadCalls).toEqual([{ win, query: { window: 'command-bar' } }]);
    expect(win.options.width).toBe(COMMAND_BAR_WIDTH);
    expect(win.options.width).toBe(680);
    expect(win.options.height).toBe(COMMAND_BAR_HEIGHT);
    expect(win.options.height).toBe(136);
    expect(win.options.frame).toBe(false);
    expect(win.options.resizable).toBe(false);
    expect(win.options.minimizable).toBe(false);
    expect(win.options.maximizable).toBe(false);
    expect(win.options.fullscreenable).toBe(false);
    expect(win.options.skipTaskbar).toBe(true);
    expect(win.options.alwaysOnTop).toBe(true);
    expect(win.options.show).toBe(false);
    expect(win.options.icon).toBe('C:\\fake\\icon.png');
    expect(win.webContents.windowOpenHandler).toBeTypeOf('function');
    expect((win.webContents.windowOpenHandler as () => unknown)()).toEqual({ action: 'deny' });
    expect(win.webContents.navHandlers).toHaveLength(1);
    const navEvent = { prevented: 0, preventDefault: () => undefined };
    navEvent.preventDefault = () => {
      navEvent.prevented += 1;
    };
    win.webContents.navHandlers[0](navEvent);
    expect(navEvent.prevented).toBe(1);

    expect(win.options.webPreferences).toEqual({
      preload: 'C:\\fake\\preload.js',
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
    });
    expect(win.alwaysOnTop).toEqual([{ flag: true, level: 'floating' }]);
    expect(win.visibleOnAllWorkspaces).toBe(true);
    expect(win.visible).toBe(false);
  });

  it('keeps a single window and does not re-register when the same settings are applied again', () => {
    applyCommandBarSettings(ON);
    applyCommandBarSettings({ ...ON });
    applyCommandBarSettings({ ...ON });
    expect(fake.windows).toHaveLength(1);
    expect(loadCalls).toHaveLength(1);
    expect(fake.registerCalls).toEqual(['Ctrl+Alt+Space']);
    expect(fake.unregisterCalls).toEqual([]);
  });

  it('routes a running task shortcut to stop only and retires old registrations', () => {
    applyCommandBarSettings(ON);
    const original = fake.registered.get(ON.shortcut)!;
    fake.stopDesktopTask.mockReturnValueOnce(true);
    original();
    expect(fake.stopDesktopTask).toHaveBeenCalledOnce();
    expect(fake.windows[0].showCount).toBe(0);
    original();
    expect(fake.windows[0].showCount).toBe(1);
    applyCommandBarSettings({ ...ON, shortcut: 'Ctrl+Shift+Space' });
    expect(fake.stopDesktopTask).toHaveBeenCalledTimes(3);
    original();
    expect(fake.stopDesktopTask).toHaveBeenCalledTimes(3);
    fake.stopDesktopTask.mockReturnValueOnce(true);
    fake.registered.get('Ctrl+Shift+Space')!();
    expect(fake.windows[0].visible).toBe(true);
  });

  it('unregisters the old shortcut and registers the new one when the shortcut changes', () => {
    applyCommandBarSettings(ON);
    const state = applyCommandBarSettings({ ...ON, shortcut: 'Ctrl+Shift+Space' });
    expect(fake.unregisterCalls).toEqual(['Ctrl+Alt+Space']);
    expect(fake.registerCalls).toEqual(['Ctrl+Alt+Space', 'Ctrl+Shift+Space']);
    expect(fake.registered.has('Ctrl+Alt+Space')).toBe(false);
    expect(fake.registered.has('Ctrl+Shift+Space')).toBe(true);
    expect(fake.windows).toHaveLength(1);
    expect(state).toEqual({ enabled: true, shortcut: 'Ctrl+Shift+Space', shortcutOk: true });
  });

  it('unregisters the shortcut and hides the bar when disabled', () => {
    applyCommandBarSettings(ON);
    toggleCommandBar();
    const win = fake.windows[0];
    expect(win.visible).toBe(true);

    const state = applyCommandBarSettings(OFF);
    expect(fake.unregisterCalls).toEqual(['Ctrl+Alt+Space']);
    expect(win.visible).toBe(false);
    expect(state).toEqual({ enabled: false, shortcut: OFF.shortcut, shortcutOk: true });

    applyCommandBarSettings(OFF);
    expect(fake.registerCalls).toHaveLength(1);
    expect(fake.unregisterCalls).toEqual(['Ctrl+Alt+Space']);
  });

  it('reports shortcutOk false when registration returns false, creates no window, and allows a retry', () => {
    fake.registerResult = false;
    const failed = applyCommandBarSettings(ON);
    expect(failed).toEqual({ enabled: true, shortcut: 'Ctrl+Alt+Space', shortcutOk: false });
    expect(fake.windows).toHaveLength(0);
    expect(commandBarWindow()).toBeNull();
    expect(fake.registerCalls).toEqual(['Ctrl+Alt+Space']);

    // Applying the same settings again retries registration (nothing is registered yet).
    fake.registerResult = true;
    const retried = applyCommandBarSettings(ON);
    expect(fake.registerCalls).toEqual(['Ctrl+Alt+Space', 'Ctrl+Alt+Space']);
    expect(retried.shortcutOk).toBe(true);
    expect(fake.windows).toHaveLength(1);
  });

  it('treats a thrown register call as a failure', () => {
    fake.registerThrows = true;
    const state = applyCommandBarSettings(ON);
    expect(state.shortcutOk).toBe(false);
    expect(fake.windows).toHaveLength(0);
    expect(fake.unregisterCalls).toEqual([]);
  });

  it('recovers from a taken shortcut by picking another one', () => {
    fake.registerResult = false;
    applyCommandBarSettings(ON);
    fake.registerResult = true;
    const state = applyCommandBarSettings({ ...ON, shortcut: 'Alt+Shift+Space' });
    expect(state).toEqual({ enabled: true, shortcut: 'Alt+Shift+Space', shortcutOk: true });
    expect(fake.registerCalls).toEqual(['Ctrl+Alt+Space', 'Alt+Shift+Space']);
    expect(fake.windows).toHaveLength(1);
  });

  it('lets only the main window read control:commandBarState', async () => {
    fake.registerResult = false;
    applyCommandBarSettings({ ...ON, shortcut: 'Ctrl+Shift+Space' });

    expect(await invoke('control:commandBarState', fake.mainWindow)).toEqual({
      ok: true,
      data: { enabled: true, shortcut: 'Ctrl+Shift+Space', shortcutOk: false },
    });
    expect(await invoke('control:commandBarState', { id: 'other' })).toEqual({ ok: false, code: 'FORBIDDEN' });
    expect(await invoke('control:commandBarState', null)).toEqual({ ok: false, code: 'FORBIDDEN' });
    expect(await invoke('control:commandBarState', fake.mainWindow, 'extra')).toEqual({
      ok: false,
      code: 'INVALID',
    });
  });

  it('unregisters the shortcut and destroys the window on shutdown, and can be created again', () => {
    applyCommandBarSettings(ON);
    const win = fake.windows[0];
    toggleCommandBar();
    destroyCommandBar();
    expect(fake.unregisterCalls).toEqual(['Ctrl+Alt+Space']);
    expect(win.destroyed).toBe(true);
    expect(commandBarWindow()).toBeNull();
    expect(commandBarState()).toEqual({ enabled: false, shortcut: 'Ctrl+Alt+Space', shortcutOk: true });
    expect(closeWith(win).prevented).toBe(0);

    createCommandBar(loadPage, 'C:\\fake\\preload.js', 'C:\\fake\\icon.png');
    applyCommandBarSettings(ON);
    expect(fake.registerCalls).toHaveLength(2);
    expect(fake.windows).toHaveLength(2);
  });
});

describe('commandBar: toggle, bounds and hiding', () => {
  it('shows, raises, focuses and centers on the cursor display at 26% height', () => {
    const win = openBar();
    fake.cursor = { x: 2500, y: 400 };
    toggleCommandBar();

    expect(win.showCount).toBe(1);
    expect(win.moveTopCount).toBe(1);
    expect(win.focusCount).toBe(1);
    expect(win.webContents.focusCount).toBe(1);
    expect(win.visible).toBe(true);
    expect(win.focused).toBe(true);
    expect(win.bounds).toEqual({ x: 2540, y: 213, width: 680, height: 136 });
    expect(win.webContents.sent).toContainEqual({ channel: 'commandBar:opened', payload: undefined });
  });

  it('centers on the primary display when the cursor is on it', () => {
    const win = openBar();
    fake.cursor = { x: 100, y: 100 };
    toggleCommandBar();
    expect(win.bounds).toEqual({ x: 620, y: 213, width: 680, height: 136 });
  });

  it('clamps the y position inside a short work area', () => {
    fake.displays = [{ workArea: { x: 0, y: 0, width: 1920, height: 200 } }];
    const win = openBar();
    toggleCommandBar();
    // centered = 200 * 0.26 - 68 = -16 -> clamped to 0
    expect(win.bounds.y).toBe(0);
  });

  it('falls back to the primary display when the cursor lookup throws', () => {
    const win = openBar();
    fake.cursor = null as unknown as { x: number; y: number };
    toggleCommandBar();
    expect(win.bounds).toEqual({ x: 620, y: 213, width: 680, height: 136 });
    fake.cursor = { x: 100, y: 100 };
  });

  it('hides when toggled while visible and focused', () => {
    const win = openBar();
    toggleCommandBar();
    toggleCommandBar();
    expect(win.visible).toBe(false);
    expect(win.showCount).toBe(1);
    expect(win.hideCount).toBeGreaterThanOrEqual(1);
  });

  it('re-shows and refocuses when visible but not focused', () => {
    const win = openBar();
    toggleCommandBar();
    win.focused = false;
    toggleCommandBar();
    expect(win.visible).toBe(true);
    expect(win.showCount).toBe(2);
    expect(win.focusCount).toBe(2);
  });

  it('hides on blur', () => {
    const win = openBar();
    toggleCommandBar();
    win.emit('blur');
    expect(win.visible).toBe(false);
  });

  it('hides instead of closing, and forgets a destroyed window', () => {
    const win = openBar();
    toggleCommandBar();
    const result = closeWith(win);
    expect(result.prevented).toBe(1);
    expect(win.visible).toBe(false);
    expect(win.destroyed).toBe(false);

    win.emit('closed');
    expect(commandBarWindow()).toBeNull();

    toggleCommandBar();
    expect(fake.windows).toHaveLength(2);
    expect(fake.windows[1].visible).toBe(true);
  });

});

describe('commandBar: submit IPC validation', () => {
  it('rejects callers other than the command bar window', async () => {
    expect(await invoke('commandBar:submit', fake.mainWindow, 'hello', null)).toEqual({
      ok: false,
      code: 'FORBIDDEN',
    });
    const bar = openBar();
    expect(await invoke('commandBar:submit', { id: 'other' }, 'hello', null)).toEqual({
      ok: false,
      code: 'FORBIDDEN',
    });
    expect(await invoke('commandBar:submit', null, 'hello', null)).toEqual({ ok: false, code: 'FORBIDDEN' });
    expect(await invoke('commandBar:hide', fake.mainWindow)).toEqual({ ok: false, code: 'FORBIDDEN' });
    expect(bar).toBeTruthy();
  });

  it('rejects malformed arguments', async () => {
    const bar = openBar();
    const cases: unknown[][] = [
      [],
      ['hello'],
      ['hello', null, 'extra'],
      [42, null],
      ['hello', 42],
      ['hello', 'bad id!'],
      ['hello', ''],
      ['a'.repeat(8001), null],
    ];
    for (const args of cases) {
      expect(await invoke('commandBar:submit', bar, ...args)).toEqual({ ok: false, code: 'INVALID' });
    }
  });

  it('rejects an empty or blank line', async () => {
    const bar = openBar();
    fake.client = makeClient();
    expect(await invoke('commandBar:submit', bar, '', null)).toEqual({ ok: false, code: 'INVALID' });
    expect(await invoke('commandBar:submit', bar, '   \u0007  ', null)).toEqual({ ok: false, code: 'INVALID' });
  });

  it('hides the bar only for the command bar window and rejects extra arguments', async () => {
    const bar = openBar();
    toggleCommandBar();
    expect(bar.visible).toBe(true);
    expect(await invoke('commandBar:hide', bar, 'extra')).toEqual({ ok: false, code: 'INVALID' });
    expect(await invoke('commandBar:hide', fake.mainWindow)).toEqual({ ok: false, code: 'FORBIDDEN' });
    expect(await invoke('commandBar:hide', bar)).toEqual({ ok: true, data: null });
    expect(bar.visible).toBe(false);
  });
});

describe('commandBar: send goes through the team message endpoint', () => {
  const messageHandler = (channels: Channel[], onPost?: (call: ClientCall) => unknown) => {
    return (call: ClientCall): unknown => {
      if (call.path === '/v1/channels') return { seq: 1, items: channels };
      if (call.path.startsWith('/v1/channels/') && call.method === 'POST') {
        if (onPost) return onPost(call);
        return { id: 'm1' };
      }
      throw new Error(`unexpected call ${call.method ?? 'GET'} ${call.path}`);
    };
  };

  it('returns OFFLINE when the service client is not ready', async () => {
    const bar = openBar();
    fake.client = null;
    expect(await invoke('commandBar:submit', bar, '你好', null)).toEqual({ ok: false, code: 'OFFLINE' });
  });

  it('posts plain text to the current team channel with every member as recipient', async () => {
    const bar = openBar();
    const channels = [teamChannel('team-a', 3), teamChannel('team-b', 7, ['u3', 'u4', 'u5'])];
    const client = makeClient(messageHandler(channels));
    fake.client = client;

    const result = await invoke('commandBar:submit', bar, '  大家好  ', 'team-a');
    expect(result).toEqual({ ok: true, data: { kind: 'sent' } });
    expect(client.calls).toHaveLength(2);
    expect(client.calls[0]).toEqual({ path: '/v1/channels' });
    const post = client.calls[1];
    expect(post.path).toBe('/v1/channels/team-a/messages');
    expect(post.method).toBe('POST');
    const body = post.body as Record<string, unknown>;
    expect(body.text).toBe('大家好');
    expect(body.draftRevision).toBeNull();
    expect(body.recipientIds).toEqual(['u1', 'u2']);
    expect(body.replyToId).toBeUndefined();
    expect(typeof body.requestId).toBe('string');
    expect((body.requestId as string).length).toBeGreaterThan(8);
  });

  it('falls back to the newest team channel (by channelSeq) when no current selection is given', async () => {
    const bar = openBar();
    const channels = [
      teamChannel('team-a', 3),
      directChannel('direct-x', 99),
      teamChannel('team-b', 7, ['u3', 'u4']),
    ];
    const client = makeClient(messageHandler(channels));
    fake.client = client;

    const result = await invoke('commandBar:submit', bar, 'hello', null);
    expect(result).toEqual({ ok: true, data: { kind: 'sent' } });
    expect(client.calls[1].path).toBe('/v1/channels/team-b/messages');
    expect((client.calls[1].body as Record<string, unknown>).recipientIds).toEqual(['u3', 'u4']);
  });

  it('each send gets a fresh requestId', async () => {
    const bar = openBar();
    const client = makeClient(messageHandler([teamChannel('team-a', 1)]));
    fake.client = client;
    await invoke('commandBar:submit', bar, 'one', 'team-a');
    await invoke('commandBar:submit', bar, 'two', 'team-a');
    const first = (client.calls[1].body as Record<string, unknown>).requestId;
    const second = (client.calls[3].body as Record<string, unknown>).requestId;
    expect(first).not.toBe(second);
  });

  it('returns GONE for a remembered selection that is not a live team channel, NO_TEAM when no team exists', async () => {
    const bar = openBar();
    fake.client = makeClient(messageHandler([teamChannel('team-a', 3), directChannel('direct-x', 9)]));
    expect(await invoke('commandBar:submit', bar, 'hi', 'direct-x')).toEqual({ ok: false, code: 'GONE' });
    expect(await invoke('commandBar:submit', bar, 'hi', 'missing')).toEqual({ ok: false, code: 'GONE' });

    fake.client = makeClient(messageHandler([directChannel('direct-x', 9)]));
    expect(await invoke('commandBar:submit', bar, 'hi', null)).toEqual({ ok: false, code: 'NO_TEAM' });
    expect((fake.client as FakeClient).calls.filter((c) => c.method === 'POST')).toHaveLength(0);
  });

  it('returns OFFLINE when listing channels fails', async () => {
    const bar = openBar();
    fake.client = makeClient((call) => {
      if (call.path === '/v1/channels') throw new Error('ECONNREFUSED');
      return null;
    });
    expect(await invoke('commandBar:submit', bar, 'hi', null)).toEqual({ ok: false, code: 'OFFLINE' });
  });

  it('maps a vanished target to GONE and a busy partner to BUSY, anything else to FAILED', async () => {
    const bar = openBar();
    const channels = [teamChannel('team-a', 1)];

    fake.client = makeClient(
      messageHandler(channels, () => {
        throw new Error('request failed (404)');
      }),
    );
    expect(await invoke('commandBar:submit', bar, 'hi', 'team-a')).toEqual({ ok: false, code: 'GONE' });

    fake.client = makeClient(
      messageHandler(channels, () => {
        throw new Error('conflict (409)');
      }),
    );
    expect(await invoke('commandBar:submit', bar, 'hi', 'team-a')).toEqual({ ok: false, code: 'BUSY' });

    fake.client = makeClient(
      messageHandler(channels, () => {
        throw new Error('the partner is BUSY right now');
      }),
    );
    expect(await invoke('commandBar:submit', bar, 'hi', 'team-a')).toEqual({ ok: false, code: 'BUSY' });

    fake.client = makeClient(
      messageHandler(channels, () => {
        throw new Error('boom');
      }),
    );
    expect(await invoke('commandBar:submit', bar, 'hi', 'team-a')).toEqual({ ok: false, code: 'FAILED' });
  });

  it('truncates a long line to 2000 characters before sending', async () => {
    const bar = openBar();
    const client = makeClient(messageHandler([teamChannel('team-a', 1)]));
    fake.client = client;
    await invoke('commandBar:submit', bar, 'x'.repeat(3000), 'team-a');
    expect((client.calls[1].body as Record<string, unknown>).text).toHaveLength(2000);
  });

  it('strips control characters from the text', async () => {
    const bar = openBar();
    const client = makeClient(messageHandler([teamChannel('team-a', 1)]));
    fake.client = client;
    await invoke('commandBar:submit', bar, 'a\u0007b', 'team-a');
    expect((client.calls[1].body as Record<string, unknown>).text).toBe('a b');
  });
});

describe('commandBar: open and search run locally', () => {
  it('S403: stop runs here at once and never reaches the team, running task or not', async () => {
    const bar = openBar();
    const client = makeClient(() => { throw new Error('unexpected request'); });
    fake.client = client;
    fake.stopDesktopTask.mockReturnValueOnce(true);
    expect(await invoke('commandBar:submit', bar, '停止', 'team-a')).toEqual({ ok: true, data: { kind: 'stopped' } });
    fake.stopDesktopTask.mockReturnValueOnce(false);
    expect(await invoke('commandBar:submit', bar, 'stop', 'team-a')).toEqual({ ok: true, data: { kind: 'idle' } });
    expect(client.calls).toHaveLength(0);
  });

  it('searches the web through the browser opener', async () => {
    const bar = openBar();
    const result = await invoke('commandBar:submit', bar, '搜索 天气 预报', null);
    expect(result).toEqual({ ok: true, data: { kind: 'searched' } });
    expect(env.openUrl).toHaveBeenCalledTimes(1);
    expect(env.openUrl).toHaveBeenCalledWith(`https://www.bing.com/search?q=${encodeURIComponent('天气 预报')}`);
    expect(env.launch).not.toHaveBeenCalled();
    expect(fake.windows).toHaveLength(1);
  });

  it('the English "search" keyword works too', async () => {
    const bar = openBar();
    const result = await invoke('commandBar:submit', bar, 'search tellurion', null);
    expect(result).toEqual({ ok: true, data: { kind: 'searched' } });
    expect(env.openUrl).toHaveBeenCalledWith('https://www.bing.com/search?q=tellurion');
  });

  it('opens a known everyday program through the launcher', async () => {
    const bar = openBar();
    const result = await invoke('commandBar:submit', bar, '打开 记事本', null);
    expect(result).toEqual({ ok: true, data: { kind: 'opened' } });
    expect(env.launch).toHaveBeenCalledTimes(1);
    const plan = env.launch.mock.calls[0][0] as OpenPlan;
    expect(plan.target).toBe('notepad');
    expect(plan.label).toBe('记事本');
    expect(plan.review).toBeUndefined();
    expect(env.openUrl).not.toHaveBeenCalled();
  });

  it('opens a folder through explorer.exe with its shell target', async () => {
    const bar = openBar();
    const result = await invoke('commandBar:submit', bar, 'open downloads', null);
    expect(result).toEqual({ ok: true, data: { kind: 'opened' } });
    const plan = env.launch.mock.calls[0][0] as OpenPlan;
    expect(plan.target).toBe('explorer.exe');
    expect(plan.args).toBe('shell:Downloads');
    expect(plan.review).toBeUndefined();
  });

  it('opens an https address directly', async () => {
    const bar = openBar();
    const result = await invoke('commandBar:submit', bar, 'open https://example.com/a', null);
    expect(result).toEqual({ ok: true, data: { kind: 'opened' } });
    const plan = env.launch.mock.calls[0][0] as OpenPlan;
    expect(plan.target).toBe('https://example.com/a');
    expect(plan.review).toBeUndefined();
  });

  it('falls back to the shell browser opener when no environment is injected', async () => {
    registerCommandBarIpc(() => fake.mainWindow as unknown as import('electron').BrowserWindow);
    const bar = openBar();
    const result = await invoke('commandBar:submit', bar, 'search tellurion', null);
    expect(result).toEqual({ ok: true, data: { kind: 'searched' } });
    expect(fake.openExternalCalls).toEqual(['https://www.bing.com/search?q=tellurion']);
  });

  it('returns FAILED when the browser opener rejects', async () => {
    const bar = openBar();
    env.openUrl = vi.fn(async () => {
      throw new Error('no browser');
    });
    expect(await invoke('commandBar:submit', bar, '搜索 x', null)).toEqual({ ok: false, code: 'FAILED' });
  });

  it('returns FAILED when the launcher rejects', async () => {
    const bar = openBar();
    env.launch = vi.fn(async () => {
      throw new Error('ENOENT');
    });
    expect(await invoke('commandBar:submit', bar, '打开 记事本', null)).toEqual({ ok: false, code: 'FAILED' });
  });

  it('does not launch or forward open commands containing URL credentials', async () => {
    const bar = openBar();
    const client = makeClient(() => { throw new Error('must not send'); });
    fake.client = client;
    for (const line of ['打开 https://user:pass@example.org', 'open http://user@example.org', 'open mailto://user:pass@example.org']) {
      expect(await invoke('commandBar:submit', bar, line, null)).toEqual({ ok: false, code: 'INVALID' });
    }
    expect(client.calls).toHaveLength(0);
    expect(env.launch).not.toHaveBeenCalled();
    expect(fake.openExternalCalls).toEqual([]);
  });

  it('opens mailto via the system handler and reports a missing mail client', async () => {
    registerCommandBarIpc(() => fake.mainWindow as unknown as import('electron').BrowserWindow);
    const bar = openBar();
    const mail = 'mailto:help@example.org?subject=Hello';
    expect(await invoke('commandBar:submit', bar, 'open ' + mail, null)).toEqual({ ok: true, data: { kind: 'opened' } });
    expect(fake.openExternalCalls).toEqual([mail]);
    fake.openExternalImpl = async () => { throw new Error('not configured'); };
    expect(await invoke('commandBar:submit', bar, 'open ' + mail, null)).toEqual({ ok: false, code: 'FAILED' });
  });

  it('returns FAILED when shell.openExternal rejects', async () => {
    registerCommandBarIpc(() => fake.mainWindow as unknown as import('electron').BrowserWindow);
    fake.openExternalImpl = async () => {
      throw new Error('no browser');
    };
    const bar = openBar();
    expect(await invoke('commandBar:submit', bar, 'search tellurion', null)).toEqual({
      ok: false,
      code: 'FAILED',
    });
  });

  it('routes programs that need approval to the team chat instead of launching them', async () => {
    const bar = openBar();
    const client = makeClient((call) => {
      if (call.path === '/v1/channels') return { seq: 1, items: [teamChannel('team-a', 1)] };
      if (call.path.endsWith('/messages')) return { id: 'm1' };
      throw new Error('unexpected');
    });
    fake.client = client;

    const unknown = await invoke('commandBar:submit', bar, '打开 某个未知程序', 'team-a');
    expect(unknown).toEqual({ ok: true, data: { kind: 'sent' } });
    expect(env.launch).not.toHaveBeenCalled();
    expect((client.calls[1].body as Record<string, unknown>).text).toBe('打开 某个未知程序');

    const plainHttp = await invoke('commandBar:submit', bar, 'open http://example.com', 'team-a');
    expect(plainHttp).toEqual({ ok: true, data: { kind: 'sent' } });
    expect(env.launch).not.toHaveBeenCalled();
    expect((client.calls[3].body as Record<string, unknown>).text).toBe('open http://example.com');
  });
});

describe('parseBarCommand in other UI languages (S156 review)', () => {
  it('runs the zh-TW and ja hints shown in the placeholder', async () => {
    const { parseBarCommand } = await import('../src/shared/control/commandBar');
    expect(parseBarCommand('打開 記事本')?.kind).toBe('open');
    expect(parseBarCommand('開く メモ帳')?.kind).toBe('open');
    expect(parseBarCommand('搜尋 天氣')?.kind).toBe('search');
    expect(parseBarCommand('検索 天気')?.kind).toBe('search');
    expect(parseBarCommand('打開 C:\Windows\evil.exe')?.kind).toBe('send');
  });
});
