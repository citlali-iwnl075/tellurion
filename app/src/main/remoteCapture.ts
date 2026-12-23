// batch 6 / S22: hidden capture page lifecycle. This file only manages the screen source and the
// capture window (protocol/remote-session.md「电脑端画面」): no WebRTC, no transport, no input.
//  - The page is loaded with `{ window: 'remote-capture' }` into a hidden, unfocusable window.
//  - The source is injected: production answers getDisplayMedia through
//    session.setDisplayMediaRequestHandler with the primary screen only; tests and offline checks
//    use the synthetic source (the page draws a local canvas and calls canvas.captureStream).
//  - Capture may only start after the remoteStrip window is already visible.
//  - Stop and close the capture page at once on a remoteCleanup order, when the strip closes or is
//    destroyed, on a capture error, or after 3 failed remote reads / a snapshot without session.
//    Stopping is idempotent and every step runs even if an earlier one fails.

import { BrowserWindow, desktopCapturer, ipcMain, screen } from 'electron';
import type { IpcMainInvokeEvent } from 'electron';
import type { RemoteSession } from '../../../protocol/index';
import type { RemoteCleanupHost } from '../../../protocol/local.mjs';
import { SCREEN_BYTES, SCREEN_MAX_WIDTH } from '../shared/phone/screen';
import { senderIs } from './ipcGuard';
import { remoteInputs } from './remoteInput';
import { serviceClient } from './service';
import { dismissRemoteRequest, remoteStripShows, remoteStripWindow } from './remoteStrip';

export const REMOTE_CAPTURE_POLL_MS = 1000;
export const REMOTE_CAPTURE_MAX_FAILS = 3;
export const REMOTE_CAPTURE_STOP_ACK_MS = 800;
export const REMOTE_CAPTURE_GRAB_MS = 1500;
const CAPTURE_WIDTH = 640;
const CAPTURE_HEIGHT = 360;
const MAX_ERROR_CHARS = 200;

export type CaptureSourceKind = 'screen' | 'synthetic';

/** Where the capture page's video track comes from. Injected so tests never touch a real screen. */
export interface RemoteCaptureSource {
  readonly kind: CaptureSourceKind;
  /** Called before the capture page loads on `win`. May throw if the source cannot be prepared. */
  attach(win: BrowserWindow, permitted?: () => boolean): void;
  /** Best-effort release of anything attach() installed. Callers guard it too. */
  detach(win: BrowserWindow): void;
}

/** Production source: getDisplayMedia only for the capture window's main frame, only the primary screen. */
export function primaryScreenSource(): RemoteCaptureSource {
  let release: (() => void) | null = null;
  return {
    kind: 'screen',
    attach(win, permitted = () => true) {
      const ses = win.webContents.session;
      let attached = true;
      ses.setDisplayMediaRequestHandler(
        (request, callback) => {
          const deny = () => {
            try {
              callback({});
            } catch {
              /* the request is gone */
            }
          };
          const ours = () => {
            try {
              if (!attached || !permitted() || win.isDestroyed() || request.audioRequested) return false;
              const main = win.webContents.mainFrame;
              const frame = request.frame;
              return !!frame && frame.processId === main.processId && frame.routingId === main.routingId;
            } catch {
              return false;
            }
          };
          if (!ours()) {
            deny();
            return;
          }
          void desktopCapturer
            .getSources({ types: ['screen'], thumbnailSize: { width: 0, height: 0 } })
            .then((sources) => {
              if (!ours()) {
                deny();
                return;
              }
              let primary = '';
              try {
                primary = String(screen.getPrimaryDisplay().id);
              } catch {
                primary = '';
              }
              const match = primary ? sources.find((item) => item.display_id === primary) : undefined;
              if (!match) {
                deny();
                return;
              }
              try {
                callback({ video: { id: match.id, name: match.name } });
              } catch {
                /* the request is gone */
              }
            })
            .catch(deny);
        },
        { useSystemPicker: false },
      );
      release = () => {
        attached = false;
        ses.setDisplayMediaRequestHandler(null);
      };
    },
    detach() {
      const undo = release;
      release = null;
      if (!undo) return;
      try {
        undo();
      } catch {
        /* the session is already gone */
      }
    },
  };
}

/** Offline verification / tests: the page draws a local canvas and calls canvas.captureStream. */
export function syntheticSource(): RemoteCaptureSource {
  return { kind: 'synthetic', attach() {}, detach() {} };
}

export interface RemoteCaptureOptions {
  /** Injected source; defaults to the primary screen, or the synthetic source when
   * TELLURION_CAPTURE_SYNTHETIC=1 (offline check in the real app). */
  source?: RemoteCaptureSource;
}

type LoadPage = (win: BrowserWindow, query: Record<string, string>) => void;
type Phase = 'idle' | 'starting' | 'running' | 'stopping';

let active = false;
let loadPageFn: LoadPage | null = null;
let preloadPath = '';
let iconPath = '';
let source: RemoteCaptureSource | null = null;

let capture: BrowserWindow | null = null;
let phase: Phase = 'idle';
let sessionId: string | null = null;
/** Reject stale reads even if cleanup arrived before the first capture window. */
const blocked = new Set<string>();
function retire(id: string) {
  blocked.add(id);
  if (blocked.size > 64) blocked.delete(blocked.values().next().value!);
}
/** S408: pointer input lives and dies with the session shown in the strip. */
export const remoteInput = remoteInputs((id) => {
  const client = serviceClient();
  if (!client) return;
  // Input already stopped here. If the service cannot be told, end the whole session instead.
  void client.request(`/v1/remote/sessions/${id}/take-back`, 'POST', {})
    .catch(() => client.request(`/v1/remote/sessions/${id}/stop`, 'POST', {})).catch(() => {});
});

let startTimer: ReturnType<typeof setTimeout> | null = null;

function clearStartTimer() {
  if (startTimer) clearTimeout(startTimer);
  startTimer = null;
}

let pollTimer: ReturnType<typeof setInterval> | null = null;
let readSeq = 0;
let failedReads = 0;

let stopPromise: Promise<boolean> | null = null;
let stopComplete: (() => void) | null = null;
let stopTimer: ReturnType<typeof setTimeout> | null = null;

let watchedStrip: BrowserWindow | null = null;

function stripVisible(id: string): boolean {
  const win = remoteStripWindow();
  return !!win && win === watchedStrip && !win.isDestroyed() && win.isVisible() && remoteStripShows(id);
}

function onStripShow(): void {
  void refresh();
}

function onStripHide(): void {
  readSeq++;
  if (capture) void stopCapture();
}

function onStripClose(): void {
  onStripHide();
}

function onStripClosed(): void {
  detachStrip();
  onStripHide();
}

function detachStrip(): void {
  const win = watchedStrip;
  watchedStrip = null;
  if (!win) return;
  try {
    win.removeListener('show', onStripShow);
    win.removeListener('hide', onStripHide);
    win.removeListener('close', onStripClose);
    win.removeListener('closed', onStripClosed);
    win.removeListener('unresponsive', onStripHide);
  } catch {
    /* the strip is already gone */
  }
}

function attachStrip(): void {
  const win = remoteStripWindow();
  if (win && win === watchedStrip && !win.isDestroyed()) return;
  if (watchedStrip && capture) void stopCapture();
  detachStrip();
  if (!win || win.isDestroyed()) return;
  watchedStrip = win;
  try {
    win.on('show', onStripShow);
    win.on('hide', onStripHide);
    win.on('close', onStripClose);
    win.on('closed', onStripClosed);
    win.on('unresponsive', onStripHide);
  } catch {
    watchedStrip = null;
  }
}

function normalizeSession(value: unknown): RemoteSession | null {
  if (!value || typeof value !== 'object') return null;
  const id = (value as { id?: unknown }).id;
  return typeof id === 'string' && id.length > 0 ? (value as RemoteSession) : null;
}

function noteUnreadable(): void {
  if (!active) return;
  readSeq += 1; // any older read still in flight is now stale
  failedReads += 1;
  if (failedReads >= REMOTE_CAPTURE_MAX_FAILS && capture) void stopCapture();
}

async function refresh(): Promise<void> {
  if (!active) return;
  attachStrip();
  readSeq += 1;
  const seq = readSeq;
  const client = serviceClient();
  if (!client) {
    noteUnreadable();
    return;
  }
  let next: unknown;
  // Bound each read below the polling period. Otherwise each newer poll
  // invalidates its predecessor before a hung service can count as a failure.
  let deadline: ReturnType<typeof setTimeout> | undefined;
  try {
    next = await Promise.race([
      client.request('/v1/remote'),
      new Promise<null>(resolve => {
        deadline = setTimeout(() => resolve(null), REMOTE_CAPTURE_POLL_MS - 50);
      }),
    ]);
  } catch {
    if (seq === readSeq) noteUnreadable();
    return;
  } finally {
    clearTimeout(deadline);
  }
  if (seq !== readSeq || !active) return; // a newer read won; drop the late snapshot
  if (client !== serviceClient() || !next || typeof next !== 'object') {
    noteUnreadable();
    return;
  }
  failedReads = 0;
  applySession(normalizeSession((next as { session?: unknown }).session));
}

function applySession(session: RemoteSession | null): void {
  if (!active) return;
  if (!session) {
    if (capture) void stopCapture();
    return;
  }
  if (stopPromise) return; // a stop is in flight; the next read decides
  if (capture) {
    if (sessionId === session.id && stripVisible(session.id)) return;
    void stopCapture().then((ok) => {
      if (ok && active) void refresh();
    });
    return;
  }
  if (blocked.has(session.id) || !stripVisible(session.id)) return;
  startCapture(session);
}

function onCaptureClosed(win: BrowserWindow): void {
  if (capture !== win) return;
  if (stopComplete) {
    stopComplete();
    return;
  }
  const detached = phase === 'stopping';
  // The page went away on its own: capture has ended; never restart for this session.
  clearStartTimer();
  if (sessionId) retire(sessionId);
  if (stopTimer) {
    clearTimeout(stopTimer);
    stopTimer = null;
  }
  capture = null;
  phase = 'idle';
  sessionId = null;
  try {
    if (!detached) source?.detach(win);
  } catch {
    /* ignore */
  }
}

function startCapture(session: RemoteSession): void {
  const src = source;
  const load = loadPageFn;
  if (!active || !src || !load || capture) return;
  const win = new BrowserWindow({
    width: CAPTURE_WIDTH,
    height: CAPTURE_HEIGHT,
    show: false,
    frame: false,
    focusable: false,
    skipTaskbar: true,
    resizable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    icon: iconPath,
    title: 'Tellurion',
    webPreferences: {
      partition: 'tellurion-remote-capture',
      preload: preloadPath,
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      backgroundThrottling: false,
    },
  });
  capture = win;
  phase = 'starting';
  sessionId = session.id;
  startTimer = setTimeout(() => {
    if (capture === win && phase === 'starting') void stopCapture(false);
  }, 10000);

  win.on('closed', () => onCaptureClosed(win));
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-navigate', (event) => event.preventDefault());
  win.webContents.on('render-process-gone', () => {
    if (capture === win) void stopCapture(false);
  });
  win.webContents.on('did-fail-load', () => {
    if (capture === win) void stopCapture(false);
  });

  try {
    src.attach(win, () => active && capture === win && phase === 'starting'
      && !blocked.has(session.id) && stripVisible(session.id));
  } catch {
    void stopCapture(false);
    return;
  }
  try {
    load(win, { window: 'remote-capture', source: src.kind });
  } catch {
    void stopCapture(false);
  }
}

/**
 * Stop the capture page and close it. Idempotent: repeated calls share one stop. Every step runs
 * even if an earlier one failed (ask the page to stop its tracks, destroy the window, detach the
 * source, clear state). Resolves true only once the capture window is really gone.
 * waitForPage=false skips waiting for the page's `stopped` report (error / no page to answer).
 */
function stopCapture(waitForPage = true): Promise<boolean> {
  if (sessionId) void remoteInput.stop(sessionId);
  if (stopPromise) {
    const pending = stopPromise;
    if (!waitForPage) stopComplete?.();
    return pending;
  }
  const win = capture;
  if (!win) {
    capture = null;
    phase = 'idle';
    sessionId = null;
    return Promise.resolve(true);
  }
  clearStartTimer();
  if (sessionId) retire(sessionId);
  if (phase === 'stopping') {
    // A previous destroy failed. Never acknowledge or start a replacement
    // just because the first attempt already detached its handler.
    try { if (!win.isDestroyed()) win.destroy(); } catch { /* checked below */ }
    if (win.isDestroyed() && capture === win) onCaptureClosed(win);
    return Promise.resolve(win.isDestroyed());
  }
  phase = 'stopping';
  let resolveFn!: (ok: boolean) => void;
  const promise = new Promise<boolean>((resolve) => {
    resolveFn = resolve;
  });
  stopPromise = promise;
  let settled = false;
  const finish = () => {
    if (settled) return;
    settled = true;
    if (stopTimer) {
      clearTimeout(stopTimer);
      stopTimer = null;
    }
    stopComplete = null;
    // Step: release the source handler (own try/catch; later steps still run if this throws).
    try {
      source?.detach(win);
    } catch {
      /* ignore */
    }
    // Step: close the page (own try/catch; the resolve below still runs if this throws).
    try {
      if (!win.isDestroyed()) win.destroy();
    } catch {
      /* verified below */
    }
    // Step: resolve — confirmed only if the window is really gone.
    const destroyed = win.isDestroyed();
    if (destroyed && capture === win) {
      capture = null;
      phase = 'idle';
      sessionId = null;
    }
    stopPromise = null;
    resolveFn(destroyed);
  };
  stopComplete = finish;
  // Step: ask the page to stop its tracks (best effort; a failure must not skip the rest).
  try {
    if (!win.isDestroyed()) win.webContents.send('remoteCapture:stop');
  } catch {
    /* page gone */
  }
  if (settled) {
    // The page answered synchronously (already finished).
  } else if (!waitForPage || win.isDestroyed()) {
    finish();
  } else {
    stopTimer = setTimeout(finish, REMOTE_CAPTURE_STOP_ACK_MS);
  }
  return promise;
}

function stopPolling(): void {
  if (pollTimer) {
    clearInterval(pollTimer);
    pollTimer = null;
  }
}

function startPolling(): void {
  if (pollTimer) return;
  pollTimer = setInterval(() => {
    void refresh();
  }, REMOTE_CAPTURE_POLL_MS);
}

/** Main window closed or app quitting: stop watching/polling and destroy the capture page. */
export function destroyRemoteCapture(): void {
  active = false;
  void remoteInput.stop(null);
  stopPolling();
  detachStrip();
  readSeq += 1;
  failedReads = 0;
  clearStartTimer();
  if (capture) void stopCapture(false);
  if (!capture) blocked.clear();
  loadPageFn = null;
  preloadPath = '';
  iconPath = '';
  source = null;
}

/** Start watching remote state and the strip window. Hidden capture window is created on demand. */
export function createRemoteCapture(
  loadPage: LoadPage,
  preload: string,
  icon: string,
  options: RemoteCaptureOptions = {},
): void {
  if (active) return;
  if (capture) {
    void stopCapture(false);
    if (capture) return;
  }
  active = true;
  loadPageFn = loadPage;
  preloadPath = preload;
  iconPath = icon;
  source = options.source ?? (process.env['TELLURION_CAPTURE_SYNTHETIC'] === '1' ? syntheticSource() : primaryScreenSource());
  capture = null;
  phase = 'idle';
  sessionId = null;
  readSeq++;
  failedReads = 0;
  stopPromise = null;
  stopComplete = null;
  if (stopTimer) {
    clearTimeout(stopTimer);
    stopTimer = null;
  }
  attachStrip();
  startPolling();
  void refresh();
}

/** The hidden capture window, if one is open. */
export function remoteCaptureWindow(): BrowserWindow | null {
  return capture;
}

type Shot = { data: Uint8Array; width: number; height: number };
let grabId = 0;
let grab: { id: number; win: BrowserWindow; done: (shot: Shot | null) => void } | null = null;

/** S407: one JPEG of the approved session. Null while capture is not running for exactly that session. */
export async function captureFrame(wanted: string, width: number): Promise<Shot | null> {
  const win = capture;
  const ready = () => active && !!win && capture === win && phase === 'running' && sessionId === wanted
    && !blocked.has(wanted) && stripVisible(wanted);
  if (!win || !ready() || grab) return null;
  const id = ++grabId;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const shot = await new Promise<Shot | null>((resolve) => {
    grab = { id, win, done: resolve };
    timer = setTimeout(() => resolve(null), REMOTE_CAPTURE_GRAB_MS);
    try { win.webContents.send('remoteCapture:grab', { id, width }); } catch { resolve(null); }
  });
  clearTimeout(timer);
  grab = null;
  // Stopped or replaced while the page was drawing: that picture is no longer allowed out.
  return ready() ? shot : null;
}

function stopView(sessionIdToStop: string | null): Promise<boolean> {
  if (sessionIdToStop === null) return Promise.resolve(true);
  retire(sessionIdToStop);
  if (!capture) return Promise.resolve(true);
  if (sessionId !== sessionIdToStop) return Promise.resolve(true);
  return stopCapture();
}

/**
 * The remoteCleanup host handed to startLocal (protocol/remote-session.md). Each action answers
 * explicitly. The strip invalidates its pending card. stopView waits for actual destruction.
 * Both input actions resolve only after the queue is dropped and a held button was let go (S408).
 */
export const remoteCaptureCleanup: RemoteCleanupHost = {
  cancelPendingRequest: dismissRemoteRequest,
  clearInputQueue: (id) => remoteInput.stop(id),
  releasePointer: (id) => remoteInput.stop(id),
  stopView: (sessionIdToStop) => stopView(sessionIdToStop),
};

/** Dedicated IPC for the capture page: started / stopped / error, sender-checked and strict. */
export function registerRemoteCaptureIpc(): void {
  ipcMain.handle('remoteCapture:started', (event: IpcMainInvokeEvent, ...args: unknown[]) => {
    if (!senderIs(event, capture)) return { ok: false, code: 'FORBIDDEN' };
    if (args.length !== 0) return { ok: false, code: 'INVALID' };
    if (phase !== 'starting') return { ok: false, code: 'INVALID' };
    if (!sessionId || blocked.has(sessionId) || !stripVisible(sessionId)) {
      void stopCapture(false);
      return {ok:false, code:'STALE'};
    }
    clearStartTimer();
    phase = 'running';
    return { ok: true };
  });

  ipcMain.handle('remoteCapture:frame', (event: IpcMainInvokeEvent, ...args: unknown[]) => {
    if (!senderIs(event, capture)) return { ok: false, code: 'FORBIDDEN' };
    const [id, data, width, height] = args;
    const size = (n: unknown, max: number): n is number => Number.isSafeInteger(n) && (n as number) > 0 && (n as number) <= max;
    if (args.length !== 4 || !grab || grab.id !== id || grab.win !== capture) return { ok: false, code: 'STALE' };
    if (!(data instanceof Uint8Array) || data.length < 4 || data.length > SCREEN_BYTES || data[0] !== 0xff || data[1] !== 0xd8 ||
        !size(width, SCREEN_MAX_WIDTH) || !size(height, 4096)) {
      grab.done(null);
      return { ok: false, code: 'INVALID' };
    }
    grab.done({ data, width, height });
    return { ok: true };
  });

  ipcMain.handle('remoteCapture:stopped', (event: IpcMainInvokeEvent, ...args: unknown[]) => {
    if (!senderIs(event, capture)) return { ok: false, code: 'FORBIDDEN' };
    if (args.length !== 0) return { ok: false, code: 'INVALID' };
    if (stopComplete) stopComplete();
    else if (capture) void stopCapture(false);
    return { ok: true };
  });

  ipcMain.handle('remoteCapture:error', (event: IpcMainInvokeEvent, ...args: unknown[]) => {
    if (!senderIs(event, capture)) return { ok: false, code: 'FORBIDDEN' };
    const message = args[0];
    const valid = args.length === 1 && typeof message === 'string' && message.length > 0 && message.length <= MAX_ERROR_CHARS;
    if (!valid) return { ok: false, code: 'INVALID' };
    void stopCapture(false);
    return { ok: true };
  });
}
