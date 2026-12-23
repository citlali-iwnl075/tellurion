// S162 (#42): "分享卡" share poster, owned by the Electron main process.
//
// - `shareCard:save` / `shareCard:copyImage` (main window only): validate the payload, then render it
//   in a hidden offscreen window (`?window=share-card`, same idea as the smoke screenshots). The
//   renderer paints the poster, measures it and calls `shareCard:ready`; main resizes the window to
//   exactly that, captures it at 2x into a PNG and either writes it where the save dialog points or
//   puts it on the clipboard.
// - `shareCard:copyText` (main window only): plain text on the clipboard.
// - `shareCard:payload` / `shareCard:ready` are accepted from the hidden render window only.
// No window ever appears on screen. One capture at a time (BUSY for a second request).

import { app, BrowserWindow, clipboard, dialog, ipcMain, nativeImage, screen, type IpcMainInvokeEvent } from 'electron';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { blockHiddenNavigation, type HiddenNavigation } from './hiddenNavigation';
import { senderIs as guardSenderIs } from './ipcGuard';
import {
  SHARE_CARD_MAX_COPY_TEXT,
  SHARE_CARD_WIDTH,
  parseShareCardOptions,
  parseShareCardPayload,
  parseShareCardSize,
  shareCardIsTooLarge,
  sanitizeShareFileName,
  type ShareCardErrorCode,
  type ShareCardRenderTask,
  type ShareCardResult,
  type ShareCardSize,
} from '../shared/shareCard';

export const SHARE_CARD_CHANNELS = {
  save: 'shareCard:save',
  copyImage: 'shareCard:copyImage',
  copyText: 'shareCard:copyText',
  payload: 'shareCard:payload',
  ready: 'shareCard:ready',
} as const;

/** The PNG is always 2x the logical poster (390 → 780 px wide), on any display scaling. */
export const SHARE_CARD_SCALE = 2;
/** Question quoted line by line + the note + the answer; see SHARE_CARD_MAX_COPY_TEXT. */
export const MAX_COPY_TEXT = SHARE_CARD_MAX_COPY_TEXT;
/** Give up if the hidden renderer never reports back. */
export const CAPTURE_TIMEOUT_MS = 12_000;
/** A short beat after resizing/zooming so the hidden window repaints before the capture. */
export const CAPTURE_SETTLE_MS = 150;

type LoadPage = (win: BrowserWindow, query: Record<string, string>) => void | Promise<void>;

export interface ShareCardImage {
  isEmpty(): boolean;
  toPNG(): Buffer;
  /** Native pixel size of the captured image, when the implementation reports it. */
  getSize?(): { width: number; height: number };
  /** Returns a cropped copy; rect is in pixels of the image itself. */
  crop?(rect: { x: number; y: number; width: number; height: number }): ShareCardImage;
}

/** Minimal shape of the hidden window we drive (tests pass a fake). */
export interface ShareCardWindow {
  webContents: HiddenNavigation & {
    once(event: string, listener: (...args: unknown[]) => void): unknown;
    setZoomFactor?(factor: number): void;
    capturePage(): Promise<ShareCardImage>;
  };
  setContentSize(width: number, height: number): void;
  destroy(): void;
  isDestroyed(): boolean;
}

export interface ShareCardSaveDialogOptions {
  defaultPath: string;
  filters: Array<{ name: string; extensions: string[] }>;
}

/** Side effects that touch the outside world; tests replace them. */
export interface ShareCardEnv {
  createWindow(): ShareCardWindow;
  capture(win: ShareCardWindow): Promise<ShareCardImage>;
  showSaveDialog(win: ShareCardWindow | null, options: ShareCardSaveDialogOptions): Promise<{ canceled: boolean; filePath?: string }>;
  writeFile(path: string, data: Buffer): Promise<void>;
  writeImage(png: Buffer): void;
  writeText(text: string): void;
  picturesDir(): string | null;
  sleep(ms: number): Promise<void>;
  /** Scale factor of the display the hidden window lives on (1 when unknown). */
  displayScale(): number;
}

export interface ShareCardIpcRegistrar {
  removeHandler?: (channel: string) => void;
  handle(channel: string, listener: (event: IpcMainInvokeEvent, ...args: any[]) => unknown): void;
}

export interface RegisterShareCardOptions {
  /** Called on every request so a recreated main window is accepted and other senders refused. */
  getMainWindow: () => BrowserWindow | null;
  loadPage: LoadPage;
  /** Preload script of the hidden render window. */
  preload: string;
  env?: Partial<ShareCardEnv>;
  senderIs?: (event: IpcMainInvokeEvent, win: BrowserWindow | null) => boolean;
  ipcMain?: ShareCardIpcRegistrar;
}

export interface ShareCardController {
  /** Main window closed / quitting: drop any pending capture (handlers stay registered). */
  cancel(): void;
  /** Cancel + remove the IPC handlers (tests, shutdown). */
  dispose(): void;
}

interface PendingCapture {
  task: ShareCardRenderTask;
  win: ShareCardWindow;
  finish(png: Buffer | null): void;
  timer: ReturnType<typeof setTimeout>;
  /** `ready` arrived and the capture is underway. */
  handling: boolean;
}

/**
 * Windows rounds the window to whole device pixels, so the captured bitmap can be a few pixels wider or
 * taller than the poster; cut those slivers of page background off. The rect is in bitmap pixels.
 */
function cropToPoster(image: ShareCardImage, size: ShareCardSize): ShareCardImage {
  if (typeof image.getSize !== 'function' || typeof image.crop !== 'function') return image;
  try {
    const have = image.getSize();
    const width = Math.min(Math.round(size.width * SHARE_CARD_SCALE), have.width);
    const height = Math.min(Math.round(size.height * SHARE_CARD_SCALE), have.height);
    if (width <= 0 || height <= 0) return image;
    if (width === have.width && height === have.height) return image;
    return image.crop({ x: 0, y: 0, width, height });
  } catch {
    return image;
  }
}

/** Falls back to 1 when the factor is missing or unusable, so the capture still happens at 2x. */
function resolveDisplayScale(env: ShareCardEnv): number {
  try {
    const factor = env.displayScale();
    return Number.isFinite(factor) && factor > 0 ? factor : 1;
  } catch {
    return 1;
  }
}

function defaultEnv(preload: string): ShareCardEnv {
  return {
    createWindow: () =>
      new BrowserWindow({
        width: SHARE_CARD_WIDTH + 20,
        height: 600,
        show: false,
        webPreferences: {
          preload,
          contextIsolation: true,
          sandbox: true,
          nodeIntegration: false,
          offscreen: true,
          backgroundThrottling: false,
        },
      }) as unknown as ShareCardWindow,
    capture: (win) => win.webContents.capturePage(),
    showSaveDialog: (win, options) => {
      if (win) return dialog.showSaveDialog(win as unknown as BrowserWindow, options);
      return dialog.showSaveDialog(options);
    },
    writeFile: (path, data) => writeFile(path, data),
    writeImage: (png) => {
      const image = nativeImage.createFromBuffer(png);
      if (image.isEmpty()) throw Error('EMPTY_IMAGE');
      clipboard.writeImage(image);
    },
    writeText: (text) => {
      clipboard.writeText(text);
    },
    picturesDir: () => {
      try {
        return app.getPath('pictures');
      } catch {
        return null;
      }
    },
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    displayScale: () => {
      try {
        const factor = screen.getPrimaryDisplay().scaleFactor;
        return Number.isFinite(factor) && factor > 0 ? factor : 1;
      } catch {
        return 1;
      }
    },
  };
}

const fail = (code: ShareCardErrorCode): ShareCardResult => ({ ok: false, code });
const ok: ShareCardResult = { ok: true, data: null };

export function registerShareCardIpc(options: RegisterShareCardOptions): ShareCardController {
  const registrar = options.ipcMain ?? ipcMain;
  const senderIs = options.senderIs ?? guardSenderIs;
  const env: ShareCardEnv = { ...defaultEnv(options.preload), ...(options.env ?? {}) };
  const getMainWindow = options.getMainWindow;
  const loadPage = options.loadPage;

  let pending: PendingCapture | null = null;
  let rendering = false;
  // S162 self-review (a): the last render failed only because the poster is taller than the cap.
  let lastTooLarge = false;

  const fromMain = (event: IpcMainInvokeEvent): boolean => senderIs(event, getMainWindow());
  const fromRenderWindow = (event: IpcMainInvokeEvent): boolean => {
    const p = pending;
    return !!p && senderIs(event, p.win as unknown as BrowserWindow);
  };

  const cancel = (): void => {
    const p = pending;
    if (!p) return;
    pending = null;
    clearTimeout(p.timer);
    p.finish(null);
    try {
      if (!p.win.isDestroyed()) p.win.destroy();
    } catch {
      // already gone
    }
  };

  /** Open the hidden window, let the renderer paint + measure, capture; always closes the window. */
  const renderPoster = async (task: ShareCardRenderTask): Promise<Buffer | null> => {
    let win: ShareCardWindow;
    try {
      win = env.createWindow();
    } catch {
      return null;
    }
    try {
      return await new Promise<Buffer | null>((resolve) => {
        let settled = false;
        const finish = (value: Buffer | null) => {
          if (settled) return;
          settled = true;
          if (pending && pending.win === win) {
            clearTimeout(pending.timer);
            pending = null;
          }
          resolve(value);
        };
        const timer = setTimeout(() => finish(null), CAPTURE_TIMEOUT_MS);
        const t = timer as unknown as { unref?: () => void };
        if (typeof t.unref === 'function') t.unref();
        lastTooLarge = false;
        pending = { task, win, finish, timer, handling: false };
        let load: void | Promise<void>;
        try {
          blockHiddenNavigation(win.webContents);
          win.webContents.once('did-fail-load', () => finish(null));
          win.webContents.once('render-process-gone', () => finish(null));
          load = loadPage(win as unknown as BrowserWindow, { window: 'share-card' });
        } catch {
          finish(null);
          return;
        }
        void Promise.resolve(load).catch(() => finish(null));
      });
    } finally {
      const p = pending;
      if (p && p.win === win) {
        pending = null;
        clearTimeout(p.timer);
      }
      try {
        if (!win.isDestroyed()) win.destroy();
      } catch {
        // already gone
      }
    }
  };

  const runRender = async (payload: unknown, rawOptions: unknown): Promise<ShareCardResult & { png?: Buffer }> => {
    const parsedPayload = parseShareCardPayload(payload);
    const parsedOptions = parseShareCardOptions(rawOptions);
    if (!parsedPayload || !parsedOptions) return fail('INVALID');
    if (rendering) return fail('BUSY');
    rendering = true;
    try {
      const png = await renderPoster({ payload: parsedPayload, options: parsedOptions });
      if (!png || png.length === 0) return fail(lastTooLarge ? 'TOO_LARGE' : 'FAILED');
      return { ...ok, png };
    } finally {
      rendering = false;
    }
  };

  registrar.handle(SHARE_CARD_CHANNELS.save, async (event, rawPayload: unknown, rawOptions: unknown, rawFileName: unknown) => {
    if (!fromMain(event)) return fail('FORBIDDEN');
    const parsedPayload = parseShareCardPayload(rawPayload);
    const parsedOptions = parseShareCardOptions(rawOptions);
    if (!parsedPayload || !parsedOptions) return fail('INVALID');
    if (rendering) return fail('BUSY');
    const name = sanitizeShareFileName(rawFileName);
    let dir: string | null = null;
    try {
      dir = env.picturesDir();
    } catch {
      dir = null;
    }
    let chosen: { canceled: boolean; filePath?: string };
    try {
      chosen = await env.showSaveDialog(getMainWindow() as unknown as ShareCardWindow | null, {
        defaultPath: dir ? join(dir, name) : name,
        filters: [{ name: 'PNG', extensions: ['png'] }],
      });
    } catch {
      return fail('FAILED');
    }
    if (chosen.canceled || !chosen.filePath) return fail('CANCELLED');
    // The dialog was open for a while: check again, then take the busy flag for the capture itself.
    if (rendering) return fail('BUSY');
    rendering = true;
    try {
      const png = await renderPoster({ payload: parsedPayload, options: parsedOptions });
      if (!png || png.length === 0) return fail(lastTooLarge ? 'TOO_LARGE' : 'FAILED');
      try {
        await env.writeFile(chosen.filePath, png);
      } catch {
        return fail('FAILED');
      }
      return ok;
    } finally {
      rendering = false;
    }
  });

  registrar.handle(SHARE_CARD_CHANNELS.copyImage, async (event, rawPayload: unknown, rawOptions: unknown) => {
    if (!fromMain(event)) return fail('FORBIDDEN');
    const result = await runRender(rawPayload, rawOptions);
    if (!result.ok) return result;
    try {
      env.writeImage(result.png as Buffer);
    } catch {
      return fail('FAILED');
    }
    return ok;
  });

  registrar.handle(SHARE_CARD_CHANNELS.copyText, async (event, rawText: unknown) => {
    if (!fromMain(event)) return fail('FORBIDDEN');
    if (typeof rawText !== 'string' || rawText.length > MAX_COPY_TEXT) return fail('INVALID');
    try {
      env.writeText(rawText);
    } catch {
      return fail('FAILED');
    }
    return ok;
  });

  registrar.handle(SHARE_CARD_CHANNELS.payload, async (event) => {
    if (!fromRenderWindow(event)) return fail('FORBIDDEN');
    const p = pending;
    if (!p) return fail('FAILED');
    return { ok: true, data: p.task };
  });

  registrar.handle(SHARE_CARD_CHANNELS.ready, async (event, rawSize: unknown) => {
    if (!fromRenderWindow(event)) return fail('FORBIDDEN');
    const p = pending;
    if (!p) return fail('FAILED');
    if (p.handling) return fail('BUSY');
    const size: ShareCardSize | null = parseShareCardSize(rawSize);
    if (!size) {
      if (shareCardIsTooLarge(rawSize)) {
        // Over the height cap is not a broken render: report it now instead of letting the
        // dialog wait for the capture timeout.
        lastTooLarge = true;
        p.finish(null);
        return fail('TOO_LARGE');
      }
      return fail('INVALID');
    }
    p.handling = true;
    try {
      // The captured PNG is contentSize (DIP) x display scale, whatever the zoom factor is: divide by
      // the display scale so the poster comes out 780 px wide on a 100%, 125% or 150% screen alike,
      // and zoom by the inverse so the page still lays out at 390 CSS px and paints at 2 physical px
      // per CSS px.
      const displayScale = resolveDisplayScale(env);
      if (typeof p.win.webContents.setZoomFactor === 'function') {
        p.win.webContents.setZoomFactor(SHARE_CARD_SCALE / displayScale);
      }
      p.win.setContentSize(
        Math.max(1, Math.round((size.width * SHARE_CARD_SCALE) / displayScale)),
        Math.max(1, Math.round((size.height * SHARE_CARD_SCALE) / displayScale)),
      );
      await env.sleep(CAPTURE_SETTLE_MS);
      if (pending !== p) return fail('FAILED');
      const raw = await env.capture(p.win);
      if (!raw || raw.isEmpty()) {
        p.finish(null);
        return fail('FAILED');
      }
      const png = cropToPoster(raw, size).toPNG();
      if (!png || png.length === 0) {
        p.finish(null);
        return fail('FAILED');
      }
      p.finish(png);
      return ok;
    } catch {
      p.finish(null);
      return fail('FAILED');
    }
  });

  return {
    cancel,
    dispose: () => {
      cancel();
      for (const channel of Object.values(SHARE_CARD_CHANNELS)) registrar.removeHandler?.(channel);
    },
  };
}
