// S169 (#109): 表格出图 — 把工作表预览存成 PNG（或放进剪贴板），由主进程执行。
//
// - `attachments:tableImageSave` / `attachments:tableImageCopy`（只收主窗口）：
//   先验证 renderer 送来的 TableImageRequest（≤200 行 × 40 列、整张 ≤40,000 字元），
//   再用隐藏离屏窗口载入一份纯 HTML 表格（buildTableImageHtml，不含脚本或外部资源），
//   量出高度、把窗口调到 2x 版面尺寸、capturePage 截成 PNG；存盘走系统对话框，复制走剪贴板。
// - 一次只画一张（第二次请求回 BUSY）；取消存盘回 CANCELLED。
// - 隐藏窗口不论成功、失败、逾时或被取消，最后一定 destroy；离开时不留计时器。

import { app, BrowserWindow, clipboard, dialog, ipcMain, nativeImage, screen, type IpcMainInvokeEvent } from 'electron';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { blockHiddenNavigation, type HiddenNavigation } from '../hiddenNavigation';
import { senderIs as guardSenderIs } from '../ipcGuard';
import {
  TABLE_IMAGE_COPY_CHANNEL,
  TABLE_IMAGE_MAX_HEIGHT,
  TABLE_IMAGE_SAVE_CHANNEL,
  TABLE_IMAGE_SCALE,
  TABLE_IMAGE_WIDTH,
  buildTableImageHtml,
  parseTableImageRequest,
  tableImageDefaultName,
  type TableImageRequest,
  type TableImageResult,
} from '../../shared/attachments/tableImage';

/** Give up if the hidden window never finishes loading / measuring / capturing. */
export const TABLE_IMAGE_CAPTURE_TIMEOUT_MS = 12_000;
/** A short beat after resizing / zooming so the hidden window repaints before the capture. */
export const TABLE_IMAGE_SETTLE_MS = 150;

// Measure the body's own content height, NOT documentElement.scrollHeight: the latter is never smaller
// than the viewport (the hidden window starts 600 px tall), so short tables would get a big white bottom.
const MEASURE_HEIGHT_JS =
  'Math.ceil(Math.max(document.body ? document.body.scrollHeight : 0, document.body ? document.body.getBoundingClientRect().height : 0))';

export interface TableImageImage {
  isEmpty(): boolean;
  toPNG(): Buffer;
  /** Native pixel size of the captured image, when the implementation reports it. */
  getSize?(): { width: number; height: number };
  /** Returns a cropped copy; rect is in pixels of the image itself. */
  crop?(rect: { x: number; y: number; width: number; height: number }): TableImageImage;
}

/** Minimal shape of the hidden window we drive (tests pass a fake). */
export interface TableImageWindow {
  webContents: HiddenNavigation & {
    once(event: string, listener: (...args: unknown[]) => void): unknown;
    setZoomFactor?(factor: number): void;
    executeJavaScript?(code: string): Promise<unknown>;
    capturePage(): Promise<TableImageImage>;
  };
  setContentSize(width: number, height: number): void;
  destroy(): void;
  isDestroyed(): boolean;
}

export interface TableImageSaveDialogOptions {
  defaultPath: string;
  filters: Array<{ name: string; extensions: string[] }>;
}

/** Side effects that touch the outside world; tests replace them. */
export interface TableImageEnv {
  createWindow(): TableImageWindow | null;
  loadHtml(win: TableImageWindow, html: string): Promise<unknown>;
  measureHeight(win: TableImageWindow): Promise<unknown>;
  capture(win: TableImageWindow): Promise<TableImageImage>;
  showSaveDialog(
    win: TableImageWindow | null,
    options: TableImageSaveDialogOptions,
  ): Promise<{ canceled: boolean; filePath?: string }>;
  writeFile(path: string, data: Buffer): Promise<void>;
  writeImage(png: Buffer): void;
  picturesDir(): string | null;
  sleep(ms: number): Promise<void>;
  /** Scale factor of the display the hidden window lives on (1 when unknown). */
  displayScale(): number;
}

export interface TableImageIpcRegistrar {
  removeHandler?: (channel: string) => void;
  handle(channel: string, listener: (event: IpcMainInvokeEvent, ...args: any[]) => unknown): void;
}

export interface RegisterTableImageOptions {
  /** Called on every request so a recreated main window is accepted and other senders refused. */
  getMainWindow: () => BrowserWindow | null;
  env?: Partial<TableImageEnv>;
  senderIs?: (event: IpcMainInvokeEvent, win: BrowserWindow | null) => boolean;
  ipcMain?: TableImageIpcRegistrar;
  /** Tests may shorten the capture timeout. */
  captureTimeoutMs?: number;
  captureSettleMs?: number;
}

export interface TableImageController {
  /** Main window closed / quitting: drop any in-flight capture and destroy its hidden window. */
  cancel(): void;
  /** Cancel + remove the IPC handlers (tests, shutdown). */
  dispose(): void;
}

interface PendingCapture {
  win: TableImageWindow;
  finish(png: Buffer | null): void;
  timer: ReturnType<typeof setTimeout>;
}

const ok = (): TableImageResult => ({ ok: true, data: null });
const fail = (code: TableImageResult extends infer R ? (R extends { ok: false; code: infer C } ? C : never) : never): TableImageResult => ({
  ok: false,
  code,
});

/**
 * Windows rounds the window to whole device pixels, so the captured bitmap can be a few pixels wider or
 * taller than the table layout; cut those slivers of page background off. The rect is in bitmap pixels.
 */
function cropToTable(image: TableImageImage, height: number): TableImageImage {
  if (typeof image.getSize !== 'function' || typeof image.crop !== 'function') return image;
  try {
    const have = image.getSize();
    const width = Math.min(Math.round(TABLE_IMAGE_WIDTH * TABLE_IMAGE_SCALE), have.width);
    const wantedHeight = Math.min(Math.round(height * TABLE_IMAGE_SCALE), have.height);
    if (width <= 0 || wantedHeight <= 0) return image;
    if (width === have.width && wantedHeight === have.height) return image;
    return image.crop({ x: 0, y: 0, width, height: wantedHeight });
  } catch {
    return image;
  }
}

/** Falls back to 1 when the factor is missing or unusable, so the capture still happens at 2x. */
function resolveDisplayScale(env: TableImageEnv): number {
  try {
    const factor = env.displayScale();
    return Number.isFinite(factor) && factor > 0 ? factor : 1;
  } catch {
    return 1;
  }
}

function defaultEnv(): TableImageEnv {
  return {
    createWindow: () =>
      new BrowserWindow({
        width: TABLE_IMAGE_WIDTH + 20,
        height: 600,
        show: false,
        webPreferences: {
          contextIsolation: true,
          sandbox: true,
          nodeIntegration: false,
          offscreen: true,
          backgroundThrottling: false,
        },
      }) as unknown as TableImageWindow,
    loadHtml: (win, html) =>
      (win as unknown as BrowserWindow).loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`),
    measureHeight: async (win) => {
      const run = win.webContents.executeJavaScript;
      if (typeof run !== 'function') return NaN;
      return await run.call(win.webContents, MEASURE_HEIGHT_JS);
    },
    capture: (win) => win.webContents.capturePage(),
    showSaveDialog: (win, options) => {
      const typed = options as Electron.SaveDialogOptions;
      return win
        ? dialog.showSaveDialog(win as unknown as BrowserWindow, typed)
        : dialog.showSaveDialog(typed);
    },
    writeFile: (path, data) => writeFile(path, data),
    writeImage: (png) => {
      const image = nativeImage.createFromBuffer(png);
      if (image.isEmpty()) throw new Error('EMPTY_IMAGE');
      clipboard.writeImage(image);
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

export function registerTableImageIpc(options: RegisterTableImageOptions): TableImageController {
  const registrar = options.ipcMain ?? ipcMain;
  const senderIs = options.senderIs ?? guardSenderIs;
  const env: TableImageEnv = { ...defaultEnv(), ...(options.env ?? {}) };
  const getMainWindow = options.getMainWindow;
  const timeoutMs = options.captureTimeoutMs ?? TABLE_IMAGE_CAPTURE_TIMEOUT_MS;
  const settleMs = options.captureSettleMs ?? TABLE_IMAGE_SETTLE_MS;

  let pending: PendingCapture | null = null;
  let rendering = false;
  /** Set when the table layout came out taller than TABLE_IMAGE_MAX_HEIGHT; read right after a null PNG. */
  let lastTooLarge = false;

  const fromMain = (event: IpcMainInvokeEvent): boolean => senderIs(event, getMainWindow());

  const cancel = (): void => {
    const p = pending;
    if (!p) return;
    pending = null;
    clearTimeout(p.timer);
    p.finish(null);
    try {
      if (!p.win.isDestroyed()) p.win.destroy();
    } catch {
      /* already gone */
    }
  };

  const renderTable = (request: TableImageRequest): Promise<Buffer | null> => {
    let win: TableImageWindow | null = null;
    try {
      win = env.createWindow();
    } catch {
      win = null;
    }
    if (!win) return Promise.resolve(null);
    const hidden = win;
    const html = buildTableImageHtml(request);

    return new Promise<Buffer | null>((resolve) => {
      let settled = false;
      let self: PendingCapture;
      const finish = (value: Buffer | null): void => {
        if (settled) return;
        settled = true;
        if (pending === self) {
          pending = null;
          clearTimeout(self.timer);
        }
        resolve(value);
      };
      const timer = setTimeout(() => finish(null), timeoutMs);
      (timer as unknown as { unref?: () => void }).unref?.();
      self = { win: hidden, finish, timer };
      lastTooLarge = false;
      pending = self;

      const work = async (): Promise<Buffer | null> => {
        blockHiddenNavigation(hidden.webContents);
        hidden.webContents.once('did-fail-load', () => finish(null));
        hidden.webContents.once('render-process-gone', () => finish(null));
        await env.loadHtml(hidden, html);
        if (pending !== self) return null; // cancelled before the page settled
        const rawHeight = await env.measureHeight(hidden);
        if (pending !== self) return null;
        if (typeof rawHeight !== 'number' || !Number.isFinite(rawHeight) || rawHeight <= 0) return null;
        const height = Math.ceil(rawHeight);
        if (height > TABLE_IMAGE_MAX_HEIGHT) {
          lastTooLarge = true;
          return null;
        }
        const displayScale = resolveDisplayScale(env);
        if (typeof hidden.webContents.setZoomFactor === 'function') {
          hidden.webContents.setZoomFactor(TABLE_IMAGE_SCALE / displayScale);
        }
        hidden.setContentSize(
          Math.max(1, Math.round((TABLE_IMAGE_WIDTH * TABLE_IMAGE_SCALE) / displayScale)),
          Math.max(1, Math.round((height * TABLE_IMAGE_SCALE) / displayScale)),
        );
        await env.sleep(settleMs);
        if (pending !== self) return null; // cancelled while waiting for the repaint
        const raw = await env.capture(hidden);
        if (pending !== self) return null;
        if (!raw || raw.isEmpty()) return null;
        const png = cropToTable(raw, height).toPNG();
        if (!png || png.length === 0) return null;
        return png;
      };

      void work().then(finish, () => finish(null));
    }).finally(() => {
      if (pending) {
        if (pending.win === hidden) {
          clearTimeout(pending.timer);
          pending = null;
        }
      }
      try {
        if (!hidden.isDestroyed()) hidden.destroy();
      } catch {
        /* already gone */
      }
    });
  };

  registrar.handle(TABLE_IMAGE_SAVE_CHANNEL, async (event, raw: unknown): Promise<TableImageResult> => {
    if (!fromMain(event)) return fail('FORBIDDEN');
    const parsed = parseTableImageRequest(raw);
    if (!parsed.ok) return fail(parsed.code);
    if (rendering) return fail('BUSY');
    // Hold the busy flag across the save dialog too, so a second click cannot open a second dialog.
    rendering = true;
    try {
      const name = tableImageDefaultName(parsed.request.fileName, parsed.request.sheetName);
      let dir: string | null = null;
      try {
        dir = env.picturesDir();
      } catch {
        dir = null;
      }
      let chosen: { canceled: boolean; filePath?: string };
      try {
        chosen = await env.showSaveDialog(getMainWindow() as unknown as TableImageWindow | null, {
          defaultPath: dir ? join(dir, name) : name,
          filters: [{ name: 'PNG', extensions: ['png'] }],
        });
      } catch {
        return fail('FAILED');
      }
      if (chosen.canceled || !chosen.filePath) return fail('CANCELLED');
      const png = await renderTable(parsed.request);
      if (!png || png.length === 0) return fail(lastTooLarge ? 'TOO_LARGE' : 'FAILED');
      try {
        await env.writeFile(chosen.filePath, png);
      } catch {
        return fail('FAILED');
      }
      return ok();
    } finally {
      rendering = false;
    }
  });

  registrar.handle(TABLE_IMAGE_COPY_CHANNEL, async (event, raw: unknown): Promise<TableImageResult> => {
    if (!fromMain(event)) return fail('FORBIDDEN');
    const parsed = parseTableImageRequest(raw);
    if (!parsed.ok) return fail(parsed.code);
    if (rendering) return fail('BUSY');
    rendering = true;
    try {
      const png = await renderTable(parsed.request);
      if (!png || png.length === 0) return fail(lastTooLarge ? 'TOO_LARGE' : 'FAILED');
      try {
        env.writeImage(png);
      } catch {
        return fail('FAILED');
      }
      return ok();
    } finally {
      rendering = false;
    }
  });

  return {
    cancel,
    dispose: () => {
      cancel();
      registrar.removeHandler?.(TABLE_IMAGE_SAVE_CHANNEL);
      registrar.removeHandler?.(TABLE_IMAGE_COPY_CHANNEL);
    },
  };
}
