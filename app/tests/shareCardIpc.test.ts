// S162 (#42): main-process share card IPC (`src/main/shareCard.ts`), all offline.
// A fake hidden window plays the `?window=share-card` renderer: it asks for the task, reports its
// measured size and lets the harness inspect the capture that is written / copied.
import { describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({
  app: { getPath: vi.fn(() => 'D:\\pics') },
  BrowserWindow: class {},
  clipboard: { writeImage: vi.fn(), writeText: vi.fn() },
  dialog: { showSaveDialog: vi.fn() },
  ipcMain: { handle: vi.fn(), removeHandler: vi.fn() },
  nativeImage: { createFromBuffer: vi.fn(() => ({ isEmpty: () => false })) },
}));

import {
  CAPTURE_SETTLE_MS,
  MAX_COPY_TEXT,
  SHARE_CARD_CHANNELS,
  SHARE_CARD_SCALE,
  registerShareCardIpc,
  type ShareCardEnv,
  type ShareCardImage,
  type ShareCardWindow,
} from '../src/main/shareCard';
import type { ShareCardPayload } from '../src/shared/shareCard';
import zhCN from '@/i18n/locales/zh-CN';

const payload: ShareCardPayload = {
  version: 1,
  title: '帮我做一张分享卡',
  speaker: '小明',
  dateLabel: '2026年12月18日',
  meta: 'claude-sonnet-4 · 思考',
  question: '帮我做一张分享卡，要好看',
  questionNote: '附件 1 个',
  answer: '**粗体** 回答内容',
  process: { title: '做了什么', chips: [{ text: '思考 7 秒', count: 0 }, { text: '发给伙伴', count: 2 }] },
};
const options = { theme: 'light' as const, showQuestion: true, showProcess: true };

class FakeWin implements ShareCardWindow {
  listeners = new Map<string, Array<(...args: unknown[]) => void>>();
  zoom: number | null = null;
  size: { width: number; height: number } | null = null;
  destroyed = false;
  webContents = {
    setWindowOpenHandler: vi.fn((_handler: () => { action: 'deny' }) => {}),
    on: vi.fn((_event: string, _listener: (e: { preventDefault(): void }) => void) => {}),
    once: (event: string, fn: (...args: unknown[]) => void) => {
      const list = this.listeners.get(event) ?? [];
      list.push(fn);
      this.listeners.set(event, list);
      return this.webContents;
    },
    setZoomFactor: (factor: number) => {
      this.zoom = factor;
    },
    capturePage: async () => {
      throw new Error('env.capture is used instead');
    },
  };
  setContentSize(width: number, height: number) {
    this.size = { width, height };
  }
  destroy() {
    this.destroyed = true;
  }
  isDestroyed() {
    return this.destroyed;
  }
  emit(event: string, ...args: unknown[]) {
    for (const fn of this.listeners.get(event) ?? []) fn(...args);
  }
}

type Handler = (event: { sender: unknown }, ...args: unknown[]) => unknown;

function setup(envOverrides: Partial<ShareCardEnv> = {}) {
  const handlers = new Map<string, Handler>();
  const registrar = {
    handle: (channel: string, listener: Handler) => {
      handlers.set(channel, listener);
    },
    removeHandler: (channel: string) => {
      handlers.delete(channel);
    },
  };
  const main = { name: 'main-window' };
  const windows: FakeWin[] = [];
  const calls = {
    writeFile: vi.fn(async (_path: string, _data: Buffer) => {}),
    writeImage: vi.fn((_png: Buffer) => {}),
    writeText: vi.fn((_text: string) => {}),
    showSaveDialog: vi.fn(async (_win: unknown, _options: { defaultPath: string }) => ({ canceled: false, filePath: 'D:\\out\\card.png' })),
    picturesDir: vi.fn((): string | null => 'D:\\pics'),
    sleep: vi.fn(async (_ms: number) => {}),
    capture: vi.fn(async (win: ShareCardWindow): Promise<ShareCardImage> => {
      const size = (win as FakeWin).size;
      return {
        isEmpty: () => false,
        toPNG: () => Buffer.from(`PNG:${size ? `${size.width}x${size.height}` : 'unset'}`),
      };
    }),
  };
  const loadPage = vi.fn(async () => {});
  const env: Partial<ShareCardEnv> = {
    createWindow: () => {
      const win = new FakeWin();
      windows.push(win);
      return win;
    },
    showSaveDialog: calls.showSaveDialog as unknown as ShareCardEnv['showSaveDialog'],
    writeFile: calls.writeFile,
    writeImage: calls.writeImage,
    writeText: calls.writeText,
    picturesDir: calls.picturesDir,
    sleep: calls.sleep,
    capture: calls.capture,
    ...envOverrides,
  };
  const senderIs = (event: { sender?: unknown }, win: unknown) => win !== null && event.sender === win;
  const controller = registerShareCardIpc({
    getMainWindow: () => main as never,
    loadPage,
    preload: 'PRELOAD',
    env,
    senderIs: senderIs as never,
    ipcMain: registrar as never,
  });
  const call = (channel: string, sender: unknown, ...args: unknown[]): Promise<any> => {
    const handler = handlers.get(channel);
    if (!handler) return Promise.reject(new Error(`no handler for ${channel}`));
    return Promise.resolve(handler({ sender }, ...args));
  };
  return { handlers, main, windows, calls, loadPage, controller, call, env, senderIs };
}

/** Simulates the hidden renderer: takes the task, reports a size, and lets the capture finish. */
async function finishRender(h: ReturnType<typeof setup>, width = 390, height = 512) {
  await vi.waitFor(() => {
    if (h.loadPage.mock.calls.length === 0) throw new Error('window did not load yet');
  });
  const win = h.windows[h.windows.length - 1];
  const task = await h.call(SHARE_CARD_CHANNELS.payload, win);
  const ready = await h.call(SHARE_CARD_CHANNELS.ready, win, { width, height });
  return { win, task, ready };
}

describe('S162 share card IPC — save', () => {
  it('asks for a path, renders in a hidden window, captures at 2x and writes the PNG, then closes the window', async () => {
    const h = setup();
    const pending = h.call(SHARE_CARD_CHANNELS.save, h.main, payload, options, '分享卡-20261218-1530.png');
    await vi.waitFor(() => {
      if (h.loadPage.mock.calls.length === 0) throw new Error('window did not load yet');
    });
    expect(h.loadPage).toHaveBeenCalledWith(h.windows[0], { window: 'share-card' });
    const win = h.windows[0];
    expect(win.webContents.setWindowOpenHandler.mock.calls[0][0]()).toEqual({ action: 'deny' });
    for (const event of ['will-navigate', 'will-frame-navigate', 'will-redirect']) {
      const index = win.webContents.on.mock.calls.findIndex(([name]) => name === event);
      expect(win.webContents.on.mock.invocationCallOrder[index]).toBeLessThan(h.loadPage.mock.invocationCallOrder[0]);
      const preventDefault = vi.fn();
      win.webContents.on.mock.calls[index][1]({ preventDefault });
      expect(preventDefault).toHaveBeenCalledOnce();
    }
    expect(win.destroyed).toBe(false);

    // the hidden window fetches the task it has to paint
    const task = await h.call(SHARE_CARD_CHANNELS.payload, win);
    expect(task).toEqual({ ok: true, data: { payload, options } });

    // only the hidden window may report its size
    expect(await h.call(SHARE_CARD_CHANNELS.ready, h.main, { width: 390, height: 512 })).toEqual({ ok: false, code: 'FORBIDDEN' });
    expect(await h.call(SHARE_CARD_CHANNELS.payload, h.main)).toEqual({ ok: false, code: 'FORBIDDEN' });
    expect(await h.call(SHARE_CARD_CHANNELS.ready, win, { width: 100, height: 512 })).toEqual({ ok: false, code: 'INVALID' });

    expect(await h.call(SHARE_CARD_CHANNELS.ready, win, { width: 390, height: 512.4 })).toEqual({ ok: true, data: null });
    expect(await pending).toEqual({ ok: true, data: null });

    expect(win.zoom).toBe(SHARE_CARD_SCALE);
    expect(win.size).toEqual({ width: 390 * SHARE_CARD_SCALE, height: 512 * SHARE_CARD_SCALE });
    expect(h.calls.sleep).toHaveBeenCalledWith(CAPTURE_SETTLE_MS);
    expect(h.calls.capture).toHaveBeenCalledWith(win);
    expect(h.calls.writeFile).toHaveBeenCalledWith('D:\\out\\card.png', Buffer.from('PNG:780x1024'));
    expect(h.calls.showSaveDialog).toHaveBeenCalledWith(h.main, {
      defaultPath: 'D:\\pics\\分享卡-20261218-1530.png',
      filters: [{ name: 'PNG', extensions: ['png'] }],
    });
    expect(win.destroyed).toBe(true);
    expect(h.calls.writeImage).not.toHaveBeenCalled();
    expect(h.calls.writeText).not.toHaveBeenCalled();
  });

  it('divides out the display scale so the poster stays 780 px wide on a 125% screen', async () => {
    const h = setup({ displayScale: () => 1.25 });
    const pending = h.call(SHARE_CARD_CHANNELS.save, h.main, payload, options, 'a.png');
    await vi.waitFor(() => {
      if (h.loadPage.mock.calls.length === 0) throw new Error('window did not load yet');
    });
    const win = h.windows[0];
    const task = await h.call(SHARE_CARD_CHANNELS.payload, win);
    expect(task).toEqual({ ok: true, data: { payload, options } });
    expect(await h.call(SHARE_CARD_CHANNELS.ready, win, { width: 390, height: 512 })).toEqual({ ok: true, data: null });
    expect(await pending).toEqual({ ok: true, data: null });
    // zoom = 2 / 1.25 = 1.6 → 390 CSS px wide, 2 physical px per CSS px
    expect(win.zoom).toBeCloseTo(1.6, 5);
    // content size in DIP = 780 / 1.25 = 624 → 624 * 1.25 = 780 px
    expect(win.size).toEqual({ width: 624, height: 819 });
    expect(h.calls.writeFile).toHaveBeenCalledWith('D:\\out\\card.png', Buffer.from('PNG:624x819'));
  });

  it('crops display-rounding slivers so the saved PNG is exactly 2x the reported poster size', async () => {
    const cropped = { isEmpty: () => false, toPNG: () => Buffer.from('CROPPED:780x1024') };
    const crop = vi.fn(() => cropped);
    const capture = vi.fn(async () => ({
      isEmpty: () => false,
      toPNG: () => Buffer.from('RAW:783x1025'),
      getSize: () => ({ width: 783, height: 1025 }),
      crop,
    }));
    const h = setup({ capture: capture as unknown as ShareCardEnv['capture'] });
    const pending = h.call(SHARE_CARD_CHANNELS.save, h.main, payload, options, 'a.png');
    const { ready } = await finishRender(h);
    expect(ready).toEqual({ ok: true, data: null });
    expect(await pending).toEqual({ ok: true, data: null });
    expect(crop).toHaveBeenCalledWith({ x: 0, y: 0, width: 780, height: 1024 });
    expect(h.calls.writeFile).toHaveBeenCalledWith('D:\\out\\card.png', Buffer.from('CROPPED:780x1024'));
  });

  it('leaves a bitmap that already matches the poster size untouched, and copes with a capture one pixel short', async () => {
    const crop = vi.fn();
    const exact = { isEmpty: () => false, toPNG: () => Buffer.from('EXACT'), getSize: () => ({ width: 780, height: 1024 }), crop };
    const h = setup({ capture: vi.fn(async () => exact) as unknown as ShareCardEnv['capture'] });
    const pending = h.call(SHARE_CARD_CHANNELS.save, h.main, payload, options, 'a.png');
    const { ready } = await finishRender(h);
    expect(ready).toEqual({ ok: true, data: null });
    expect(await pending).toEqual({ ok: true, data: null });
    expect(crop).not.toHaveBeenCalled();
    expect(h.calls.writeFile).toHaveBeenCalledWith('D:\\out\\card.png', Buffer.from('EXACT'));

    const crop2 = vi.fn(() => ({ isEmpty: () => false, toPNG: () => Buffer.from('TRIMMED') }));
    const short = { isEmpty: () => false, toPNG: () => Buffer.from('SHORT'), getSize: () => ({ width: 779, height: 1020 }), crop: crop2 };
    const h2 = setup({ capture: vi.fn(async () => short) as unknown as ShareCardEnv['capture'] });
    const pending2 = h2.call(SHARE_CARD_CHANNELS.save, h2.main, payload, options, 'a.png');
    const done2 = await finishRender(h2);
    expect(done2.ready).toEqual({ ok: true, data: null });
    expect(await pending2).toEqual({ ok: true, data: null });
    // nothing to trim when the capture is already the smaller of the two: the bitmap is used as is
    expect(crop2).not.toHaveBeenCalled();
    expect(h2.calls.writeFile).toHaveBeenCalledWith('D:\\out\\card.png', Buffer.from('SHORT'));
  });

  it('falls back to 2x when the display scale is missing or unusable', async () => {
    for (const bad of [() => 0, () => Number.NaN, () => { throw new Error('no screen'); }]) {
      const h = setup({ displayScale: bad as unknown as ShareCardEnv['displayScale'] });
      const pending = h.call(SHARE_CARD_CHANNELS.save, h.main, payload, options, 'a.png');
      const { win, ready } = await finishRender(h);
      expect(ready).toEqual({ ok: true, data: null });
      expect(await pending).toEqual({ ok: true, data: null });
      expect(win.zoom).toBe(SHARE_CARD_SCALE);
      expect(win.size).toEqual({ width: 390 * SHARE_CARD_SCALE, height: 512 * SHARE_CARD_SCALE });
    }
  });

  it('sanitizes the suggested file name and falls back to a bare name when there is no pictures folder', async () => {
    const h = setup({ picturesDir: () => null });
    const pending = h.call(SHARE_CARD_CHANNELS.save, h.main, payload, options, '..\\..\\evil/card');
    await vi.waitFor(() => {
      if (h.loadPage.mock.calls.length === 0) throw new Error('window did not load yet');
    });
    expect(h.calls.showSaveDialog).toHaveBeenCalledWith(h.main, {
      defaultPath: 'card.png',
      filters: [{ name: 'PNG', extensions: ['png'] }],
    });
    const { ready } = await finishRender(h);
    expect(ready).toEqual({ ok: true, data: null });
    expect(await pending).toEqual({ ok: true, data: null });
  });

  it('returns CANCELLED and touches nothing when the save dialog is cancelled', async () => {
    const h = setup({ showSaveDialog: vi.fn(async () => ({ canceled: true })) as unknown as ShareCardEnv['showSaveDialog'] });
    const res = await h.call(SHARE_CARD_CHANNELS.save, h.main, payload, options, 'a.png');
    expect(res).toEqual({ ok: false, code: 'CANCELLED' });
    expect(h.windows).toHaveLength(0);
    expect(h.loadPage).not.toHaveBeenCalled();
    expect(h.calls.writeFile).not.toHaveBeenCalled();
  });

  it('resolves CANCELLED when the dialog reports no file path', async () => {
    const h = setup({ showSaveDialog: vi.fn(async () => ({ canceled: false })) as unknown as ShareCardEnv['showSaveDialog'] });
    expect(await h.call(SHARE_CARD_CHANNELS.save, h.main, payload, options, 'a.png')).toEqual({ ok: false, code: 'CANCELLED' });
    expect(h.windows).toHaveLength(0);
  });

  it('refuses unexpected senders and malformed input before opening any dialog', async () => {
    const h = setup();
    const stranger = {};
    expect(await h.call(SHARE_CARD_CHANNELS.save, stranger, payload, options, 'a.png')).toEqual({ ok: false, code: 'FORBIDDEN' });
    expect(await h.call(SHARE_CARD_CHANNELS.save, h.main, { ...payload, version: 2 }, options, 'a.png')).toEqual({ ok: false, code: 'INVALID' });
    expect(await h.call(SHARE_CARD_CHANNELS.save, h.main, payload, { ...options, theme: 'paper' }, 'a.png')).toEqual({ ok: false, code: 'INVALID' });
    expect(await h.call(SHARE_CARD_CHANNELS.save, h.main, null, null, 'a.png')).toEqual({ ok: false, code: 'INVALID' });
    expect(h.calls.showSaveDialog).not.toHaveBeenCalled();
    expect(h.windows).toHaveLength(0);
  });

  it('returns FAILED (and still closes the window) when writing the file fails', async () => {
    const h = setup({ writeFile: vi.fn(async () => { throw new Error('EACCES'); }) as unknown as ShareCardEnv['writeFile'] });
    const pending = h.call(SHARE_CARD_CHANNELS.save, h.main, payload, options, 'a.png');
    const { win, ready } = await finishRender(h);
    expect(ready).toEqual({ ok: true, data: null });
    expect(await pending).toEqual({ ok: false, code: 'FAILED' });
    expect(win.destroyed).toBe(true);
  });

  it('returns FAILED when the capture is empty or not PNG data', async () => {
    const empty = setup({ capture: vi.fn(async () => ({ isEmpty: () => true, toPNG: () => Buffer.alloc(0) })) });
    const p1 = empty.call(SHARE_CARD_CHANNELS.save, empty.main, payload, options, 'a.png');
    expect((await finishRender(empty)).ready).toEqual({ ok: false, code: 'FAILED' });
    expect(await p1).toEqual({ ok: false, code: 'FAILED' });
    expect(empty.windows[0].destroyed).toBe(true);
    expect(empty.calls.writeFile).not.toHaveBeenCalled();

    const noBytes = setup({ capture: vi.fn(async () => ({ isEmpty: () => false, toPNG: () => Buffer.alloc(0) })) });
    const p2 = noBytes.call(SHARE_CARD_CHANNELS.save, noBytes.main, payload, options, 'a.png');
    expect((await finishRender(noBytes)).ready).toEqual({ ok: false, code: 'FAILED' });
    expect(await p2).toEqual({ ok: false, code: 'FAILED' });
    expect(noBytes.calls.writeFile).not.toHaveBeenCalled();
  });

  it('returns FAILED when the hidden window fails to load or dies, and closes it', async () => {
    const h = setup();
    const pending = h.call(SHARE_CARD_CHANNELS.save, h.main, payload, options, 'a.png');
    await vi.waitFor(() => {
      if (h.loadPage.mock.calls.length === 0) throw new Error('window did not load yet');
    });
    const win = h.windows[0];
    win.emit('did-fail-load');
    expect(await pending).toEqual({ ok: false, code: 'FAILED' });
    expect(win.destroyed).toBe(true);

    const h2 = setup();
    const pending2 = h2.call(SHARE_CARD_CHANNELS.save, h2.main, payload, options, 'a.png');
    await vi.waitFor(() => {
      if (h2.loadPage.mock.calls.length === 0) throw new Error('window did not load yet');
    });
    h2.windows[0].emit('render-process-gone');
    expect(await pending2).toEqual({ ok: false, code: 'FAILED' });
    expect(h2.windows[0].destroyed).toBe(true);

    const h3 = setup();
    const pending3 = h3.call(SHARE_CARD_CHANNELS.save, h3.main, payload, options, 'a.png');
    await vi.waitFor(() => {
      if (h3.loadPage.mock.calls.length === 0) throw new Error('window did not load yet');
    });
    h3.windows[0].emit('did-fail-load');
    expect(await pending3).toEqual({ ok: false, code: 'FAILED' });
  });

  it('returns FAILED when capture throws or the hidden window cannot be created', async () => {
    const throwing = setup({ capture: vi.fn(async () => { throw new Error('capture broke'); }) });
    const p1 = throwing.call(SHARE_CARD_CHANNELS.save, throwing.main, payload, options, 'a.png');
    expect((await finishRender(throwing)).ready).toEqual({ ok: false, code: 'FAILED' });
    expect(await p1).toEqual({ ok: false, code: 'FAILED' });
    expect(throwing.windows[0].destroyed).toBe(true);

    const noWin = setup({ createWindow: () => { throw new Error('no window'); } });
    expect(await noWin.call(SHARE_CARD_CHANNELS.save, noWin.main, payload, options, 'a.png')).toEqual({ ok: false, code: 'FAILED' });
  });

  it('answers BUSY to a second request while a capture is running, then works again afterwards', async () => {
    let release: (() => void) | null = null;
    let hold = true;
    const h = setup({
      sleep: vi.fn(async () => {
        if (hold) await new Promise<void>((resolve) => (release = resolve));
      }),
    });
    const p1 = h.call(SHARE_CARD_CHANNELS.save, h.main, payload, options, 'a.png');
    await vi.waitFor(() => {
      if (h.loadPage.mock.calls.length === 0) throw new Error('window did not load yet');
    });
    const win = h.windows[0];
    // the first window reported its size; the capture is now waiting on the settle sleep
    const ready1 = h.call(SHARE_CARD_CHANNELS.ready, win, { width: 390, height: 512 });
    await vi.waitFor(() => {
      if (!release) throw new Error('capture not in progress');
    });
    // second request while rendering → BUSY, no dialog for copyImage, no second window
    expect(await h.call(SHARE_CARD_CHANNELS.copyImage, h.main, payload, options)).toEqual({ ok: false, code: 'BUSY' });
    // a second ready from the same window is refused too
    expect(await h.call(SHARE_CARD_CHANNELS.ready, win, { width: 390, height: 512 })).toEqual({ ok: false, code: 'BUSY' });
    expect(h.windows).toHaveLength(1);
    expect(h.calls.showSaveDialog).toHaveBeenCalledTimes(1);
    hold = false;
    release!();
    expect(await ready1).toEqual({ ok: true, data: null });
    expect(await p1).toEqual({ ok: true, data: null });

    // free again: a new capture starts a new window
    const p2 = h.call(SHARE_CARD_CHANNELS.copyImage, h.main, payload, options);
    await vi.waitFor(() => {
      if (h.loadPage.mock.calls.length < 2) throw new Error('second window did not load yet');
    });
    const win2 = h.windows[1];
    expect(await h.call(SHARE_CARD_CHANNELS.ready, win2, { width: 390, height: 400 })).toEqual({ ok: true, data: null });
    expect(await p2).toEqual({ ok: true, data: null });
  });

  it('answers BUSY to a second copyImage while the first is still painting, and to a save whose dialog closes while another capture is running', async () => {
    const h = setup();
    const first = h.call(SHARE_CARD_CHANNELS.copyImage, h.main, payload, options);
    await vi.waitFor(() => {
      if (h.loadPage.mock.calls.length === 0) throw new Error('window did not load yet');
    });
    expect(await h.call(SHARE_CARD_CHANNELS.copyImage, h.main, payload, options)).toEqual({ ok: false, code: 'BUSY' });

    let releaseDialog: ((v: { canceled: boolean; filePath?: string }) => void) | null = null;
    const h2 = setup({
      showSaveDialog: vi.fn(() => new Promise((resolve) => (releaseDialog = resolve))) as unknown as ShareCardEnv['showSaveDialog'],
    });
    const save = h2.call(SHARE_CARD_CHANNELS.save, h2.main, payload, options, 'a.png');
    await vi.waitFor(() => {
      if (!releaseDialog) throw new Error('dialog not open yet');
    });
    // while the dialog is open another capture starts painting…
    const painting = h2.call(SHARE_CARD_CHANNELS.copyImage, h2.main, payload, options);
    await vi.waitFor(() => {
      if (h2.loadPage.mock.calls.length === 0) throw new Error('window did not load yet');
    });
    // …so when the dialog closes the save backs off instead of starting a second capture
    releaseDialog!({ canceled: false, filePath: 'D:\\out\\x.png' });
    expect(await save).toEqual({ ok: false, code: 'BUSY' });
    expect(h2.windows).toHaveLength(1);
    expect(h2.calls.writeFile).not.toHaveBeenCalled();
    const done2 = await finishRender(h2);
    expect(done2.ready).toEqual({ ok: true, data: null });
    expect(await painting).toEqual({ ok: true, data: null });

    const done = await finishRender(h);
    expect(done.ready).toEqual({ ok: true, data: null });
    expect(await first).toEqual({ ok: true, data: null });
  });

  it('cancel() drops a pending capture and closes the window; further reports are refused', async () => {
    const h = setup();
    const pending = h.call(SHARE_CARD_CHANNELS.copyImage, h.main, payload, options);
    await vi.waitFor(() => {
      if (h.loadPage.mock.calls.length === 0) throw new Error('window did not load yet');
    });
    const win = h.windows[0];
    h.controller.cancel();
    expect(await pending).toEqual({ ok: false, code: 'FAILED' });
    expect(win.destroyed).toBe(true);
    expect(await h.call(SHARE_CARD_CHANNELS.payload, win)).toEqual({ ok: false, code: 'FORBIDDEN' });
    expect(await h.call(SHARE_CARD_CHANNELS.ready, win, { width: 390, height: 512 })).toEqual({ ok: false, code: 'FORBIDDEN' });
    expect(h.calls.writeImage).not.toHaveBeenCalled();
    // cancel is safe to call twice
    h.controller.cancel();
  });
});

describe('S162 share card IPC — copyImage', () => {
  it('renders the poster and puts the PNG on the clipboard (no save dialog, no file)', async () => {
    const h = setup();
    const pending = h.call(SHARE_CARD_CHANNELS.copyImage, h.main, payload, options);
    const { win, task, ready } = await finishRender(h, 390, 600);
    expect(task).toEqual({ ok: true, data: { payload, options } });
    expect(ready).toEqual({ ok: true, data: null });
    expect(await pending).toEqual({ ok: true, data: null });
    expect(h.calls.writeImage).toHaveBeenCalledTimes(1);
    expect(h.calls.writeImage.mock.calls[0][0]).toEqual(Buffer.from('PNG:780x1200'));
    expect(h.calls.showSaveDialog).not.toHaveBeenCalled();
    expect(h.calls.writeFile).not.toHaveBeenCalled();
    expect(win.destroyed).toBe(true);
  });

  it('refuses other senders and malformed input, and reports an empty image as FAILED', async () => {
    const h = setup();
    expect(await h.call(SHARE_CARD_CHANNELS.copyImage, {}, payload, options)).toEqual({ ok: false, code: 'FORBIDDEN' });
    expect(await h.call(SHARE_CARD_CHANNELS.copyImage, h.main, payload, { theme: 'light' })).toEqual({ ok: false, code: 'INVALID' });
    expect(h.windows).toHaveLength(0);

    const empty = setup({ writeImage: vi.fn(() => { throw new Error('EMPTY_IMAGE'); }) });
    const pending = empty.call(SHARE_CARD_CHANNELS.copyImage, empty.main, payload, options);
    expect((await finishRender(empty)).ready).toEqual({ ok: true, data: null });
    expect(await pending).toEqual({ ok: false, code: 'FAILED' });
    expect(empty.windows[0].destroyed).toBe(true);
  });
});

describe('S162 share card IPC — copyText', () => {
  it('writes the plain text to the clipboard and checks the sender + the text', async () => {
    const h = setup();
    expect(await h.call(SHARE_CARD_CHANNELS.copyText, h.main, '> 问\n\n答')).toEqual({ ok: true, data: null });
    expect(h.calls.writeText).toHaveBeenCalledWith('> 问\n\n答');
    expect(h.calls.writeText).toHaveBeenCalledTimes(1);
    expect(await h.call(SHARE_CARD_CHANNELS.copyText, {}, 'x')).toEqual({ ok: false, code: 'FORBIDDEN' });
    expect(await h.call(SHARE_CARD_CHANNELS.copyText, h.main, 42)).toEqual({ ok: false, code: 'INVALID' });
    expect(await h.call(SHARE_CARD_CHANNELS.copyText, h.main, null)).toEqual({ ok: false, code: 'INVALID' });
    expect(await h.call(SHARE_CARD_CHANNELS.copyText, h.main, 'x'.repeat(MAX_COPY_TEXT + 1))).toEqual({ ok: false, code: 'INVALID' });
    expect(h.calls.writeText).toHaveBeenCalledTimes(1);
    expect(h.windows).toHaveLength(0);
  });

  it('returns FAILED when the clipboard write throws', async () => {
    const h = setup({ writeText: vi.fn(() => { throw new Error('denied'); }) });
    expect(await h.call(SHARE_CARD_CHANNELS.copyText, h.main, 'x')).toEqual({ ok: false, code: 'FAILED' });
  });
});

describe('S162 share card IPC — bookkeeping', () => {
  it('payload / ready without a pending capture are refused', async () => {
    const h = setup();
    expect(await h.call(SHARE_CARD_CHANNELS.payload, h.main)).toEqual({ ok: false, code: 'FORBIDDEN' });
    expect(await h.call(SHARE_CARD_CHANNELS.ready, h.main, { width: 390, height: 512 })).toEqual({ ok: false, code: 'FORBIDDEN' });
  });

  it('dispose() removes every handler and cancels a running capture', async () => {
    const h = setup();
    const pending = h.call(SHARE_CARD_CHANNELS.copyImage, h.main, payload, options);
    await vi.waitFor(() => {
      if (h.loadPage.mock.calls.length === 0) throw new Error('window did not load yet');
    });
    h.controller.dispose();
    expect(await pending).toEqual({ ok: false, code: 'FAILED' });
    expect(h.windows[0].destroyed).toBe(true);
    expect(h.handlers.size).toBe(0);
  });

  it('registers all five channels under the shareCard: prefix', () => {
    const h = setup();
    expect([...h.handlers.keys()].sort()).toEqual(
      ['shareCard:copyImage', 'shareCard:copyText', 'shareCard:payload', 'shareCard:ready', 'shareCard:save'].sort(),
    );
    expect(Object.values(SHARE_CARD_CHANNELS).every((c) => c.startsWith('shareCard:'))).toBe(true);
    // the zh-CN locale really has the keys this feature uses (catches a missing translation)
    expect(zhCN['share.title']).toBe('分享');
    expect(zhCN['share.save']).toBe('保存图片');
    expect(zhCN['share.copyImage']).toBe('复制图片');
    expect(zhCN['share.copyText']).toBe('复制文字');
  });
});

describe('S162 self-review (a): over-tall poster', () => {
  it('reports TOO_LARGE right away instead of waiting for the capture timeout', async () => {
    const h = setup();
    const pending = h.call(SHARE_CARD_CHANNELS.save, h.main, payload, options, 'a.png');
    await vi.waitFor(() => {
      if (h.loadPage.mock.calls.length === 0) throw new Error('window did not load yet');
    });
    const win = h.windows[0];
    expect(await h.call(SHARE_CARD_CHANNELS.ready, win, { width: 390, height: 12001 })).toEqual({
      ok: false,
      code: 'TOO_LARGE',
    });
    expect(await pending).toEqual({ ok: false, code: 'TOO_LARGE' });
    expect(win.destroyed).toBe(true);
    expect(h.calls.capture).not.toHaveBeenCalled();
    expect(h.calls.writeFile).not.toHaveBeenCalled();
  });

  it('still answers INVALID for a wrong width, and a poster exactly at the cap is fine', async () => {
    const h = setup();
    const pending = h.call(SHARE_CARD_CHANNELS.save, h.main, payload, options, 'a.png');
    await vi.waitFor(() => {
      if (h.loadPage.mock.calls.length === 0) throw new Error('window did not load yet');
    });
    const win = h.windows[0];
    expect(await h.call(SHARE_CARD_CHANNELS.ready, win, { width: 100, height: 12001 })).toEqual({
      ok: false,
      code: 'INVALID',
    });
    expect(await h.call(SHARE_CARD_CHANNELS.ready, win, { width: 390, height: 12000 })).toEqual({ ok: true, data: null });
    expect(await pending).toEqual({ ok: true, data: null });
    expect(h.calls.writeFile).toHaveBeenCalledWith('D:\\out\\card.png', Buffer.from('PNG:780x24000'));
  });
});
