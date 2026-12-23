// batch 6 / S21: always-on-top remote session strip window, owned by the Electron main process.
// It only reads GET /v1/remote and calls the existing decide / take-back / stop endpoints through
// the local service client. No capture, no WebRTC, no renderer page code here: the page is loaded
// with `?window=remote-strip` and the shared preload.
//
// Rules from protocol/remote-session.md「电脑端画面」:
//  - Every dedicated IPC call must come from this exact window and its main frame (`senderIs`).
//  - Only ids present in the current snapshot are accepted (old requests / sessions are refused).
//  - After decide / takeBack / stop the main process rereads GET /v1/remote immediately, whether the
//    call succeeded or failed, so late snapshots are dropped in connection and read order.
//  - Closing the strip (Alt+F4 and so on) stops a live session first, then hides the window; the
//    main window closing destroys it.

import { BrowserWindow, ipcMain, screen, type IpcMainInvokeEvent } from 'electron';
import type { RemoteState } from '../../../protocol/index';
import type { LocalClient } from '../../../protocol/local.mjs';
import { senderIs } from './ipcGuard';
import { serviceClient } from './service';

export const REMOTE_STRIP_WIDTH = 520;
export const REMOTE_STRIP_HEIGHT = 96;
export const REMOTE_STRIP_MIN_HEIGHT = 60;
export const REMOTE_STRIP_MAX_HEIGHT = 400;
export const REMOTE_STRIP_POLL_MS = 1000;

type StripResult<T> = { ok: true; data: T } | { ok: false; code: string; status?: number };

const REMOTE_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const emptyState = (): RemoteState => ({ requests: [], session: null });

let strip: BrowserWindow | null = null;
let state: RemoteState = emptyState();
let quitting = false;
let poll: ReturnType<typeof setInterval> | null = null;
let readSeq = 0;
let applied = 0;
let writing = 0;
let owner: LocalClient | null = null;
let closedAt = 0;
let unavailable = false;

function isRemoteId(value: unknown): value is string {
  return typeof value === 'string' && REMOTE_ID.test(value);
}

async function stripResult<T>(run: () => Promise<T>): Promise<StripResult<T>> {
  try {
    return { ok: true, data: await run() };
  } catch (error) {
    const e = error as Error & { status?: number };
    return { ok: false, code: e?.message || 'ERROR', status: e?.status };
  }
}

function stopSession(client: LocalClient, id: string) {
  return stripResult(() => client.request(`/v1/remote/sessions/${id}/stop`, 'POST', {}));
}

// Drop old read results and stop the old client's session, never the replacement's.
function detach(): void {
  closedAt++;
  writing = 0;
  applied = ++readSeq;
  if (owner && state.session) void stopSession(owner, state.session.id);
  owner = null;
  state = emptyState();
}

function stopPolling(): void {
  if (poll !== null) {
    clearInterval(poll);
    poll = null;
  }
}

function startPolling(): void {
  stopPolling();
  poll = setInterval(() => {
    void refresh();
  }, REMOTE_STRIP_POLL_MS);
}

function applyState(next: RemoteState): void {
  state = {
    requests: Array.isArray(next.requests) ? next.requests : [],
    session: next.session ?? null,
  };
  const win = strip;
  if (!win || win.isDestroyed()) return;
  if (state.session === null && state.requests.length === 0) {
    if (win.isVisible()) win.hide();
  } else if (!win.isVisible()) {
    win.showInactive();
  }
  if (!unavailable) win.webContents.send('remoteStrip:changed', state);
}

/** Compare with the last applied read. A slow service can still make progress. */
async function refresh(): Promise<void> {
  const win = strip;
  if (!win || win.isDestroyed()) return;
  const client = serviceClient();
  if (client !== owner) {
    detach();
    if (win.isVisible()) win.hide();
    owner = client;
  }
  if (!client || writing) return;
  const seq = ++readSeq;
  let next: RemoteState;
  try {
    next = await client.request('/v1/remote');
  } catch {
    return;
  }
  if (seq <= applied || win !== strip || win.isDestroyed() || client !== serviceClient()) return;
  if (!next || typeof next !== 'object') return;
  applied = seq;
  if (unavailable) {
    if (next.session && next.session.id !== state.session?.id) void stopSession(client, next.session.id);
    state = next;
    return;
  }
  applyState(next);
}

async function change(client: LocalClient, run: () => Promise<RemoteState>, approving = false) {
  const win = strip;
  const epoch = closedAt;
  const ticket = ++readSeq;
  writing = applied = ticket;
  const result = await stripResult(run);
  const stale = win !== strip || client !== owner || client !== serviceClient() || epoch !== closedAt;
  if (stale) {
    if (ticket === writing) writing = 0;
    // A view decision can commit after the user already closed the strip.
    if (approving && result.ok && result.data.session) await stopSession(client, result.data.session.id);
    return { ok: false, code: 'OFFLINE' };
  }
  // Never rely on a GET issued before the write completed. Keep a confirmed
  // snapshot even if the immediate follow-up GET fails.
  if (ticket === writing) {
    writing = 0;
    if (result.ok) applyState(result.data);
  }
  await refresh();
  return result;
}

export function remoteStripWindow(): BrowserWindow | null {
  return strip;
}

/** A visible request card alone must never enable screen capture. */
export function remoteStripShows(id: string): boolean {
  return !!strip && !strip.isDestroyed() && !unavailable && strip.isVisible()
    && !strip.webContents.isLoadingMainFrame() && !!owner && owner === serviceClient()
    && state.session?.id === id;
}

/** Locking the computer or putting it to sleep ends the session; nobody could take it back. */
export function stopRemoteSession(): void {
  if (owner && state.session) void stopSession(owner, state.session.id).then(() => refresh());
}

export function dismissRemoteRequest(id: string | null): boolean {
  if ((state.session?.id ?? null) !== id) return true;
  applied = ++readSeq;
  if (state.requests.length) applyState({session: state.session, requests: []});
  return state.requests.length === 0;
}

/** Create the hidden strip window, load its page and start the 1-second snapshot poll. */
export function createRemoteStrip(
  loadPage: (win: BrowserWindow, query: Record<string, string>) => void,
  preload: string,
  icon: string
): BrowserWindow {
  if (strip && !strip.isDestroyed()) return strip;
  quitting = false;
  unavailable = false;

  const area = screen.getPrimaryDisplay().workArea;
  const x = Math.round(area.x + (area.width - REMOTE_STRIP_WIDTH) / 2);
  const y = area.y;
  const win = new BrowserWindow({
    x,
    y,
    width: REMOTE_STRIP_WIDTH,
    height: REMOTE_STRIP_HEIGHT,
    icon,
    title: 'Tellurion',
    frame: false,
    resizable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    skipTaskbar: true,
    alwaysOnTop: true,
    show: false,
    webPreferences: {
      preload,
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
    },
  });
  strip = win;
  win.setAlwaysOnTop(true, 'floating');
  win.setVisibleOnAllWorkspaces(true);
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-navigate', (event) => event.preventDefault());

  function lostControl() {
    if (strip !== win || unavailable) return;
    unavailable = true;
    closedAt++;
    writing = 0;
    applied = ++readSeq;
    if (owner && state.session) void stopSession(owner, state.session.id);
  }
  win.on('unresponsive', lostControl);
  win.webContents.on('render-process-gone', lostControl);
  win.webContents.on('did-fail-load', (_e, _code, _reason, _url, main) => { if (main) lostControl(); });
  function restored() {
    if (strip !== win || !unavailable) return;
    unavailable = false;
    void refresh();
  }
  win.on('responsive', restored);
  win.webContents.on('did-finish-load', restored);
  win.on('close', (event: { preventDefault(): void }) => {
    if (quitting || strip !== win) return;
    event.preventDefault();
    closedAt++;
    writing = 0;
    applied = ++readSeq;
    const session = state.session;
    const client = owner;
    if (session && client) {
      void change(client, () => client.request(`/v1/remote/sessions/${session.id}/stop`, 'POST', {}));
    } else win.hide();
  });
  win.on('closed', () => {
    if (strip !== win) return;
    stopPolling();
    strip = null;
    detach();
  });

  loadPage(win, { window: 'remote-strip' });
  startPolling();
  void refresh();
  return win;
}

/** Main window closed: stop polling, drop the snapshot and destroy the strip for good. */
export function destroyRemoteStrip(): void {
  quitting = true;
  stopPolling();
  detach();
  const win = strip;
  strip = null;
  state = emptyState();
  if (win && !win.isDestroyed()) win.destroy();
}

/** Dedicated IPC for the strip window only (`window.tellurion.remoteStrip`). */
export function registerRemoteStripIpc(): void {
  const fromStrip = (event: IpcMainInvokeEvent): boolean => senderIs(event, strip);

  ipcMain.handle('remoteStrip:state', (event, ...args: unknown[]) => {
    if (!fromStrip(event)) return { ok: false, code: 'FORBIDDEN' };
    if (args.length) return { ok: false, code: 'INVALID' };
    return { ok: true, data: owner === serviceClient() ? state : emptyState() };
  });

  ipcMain.handle('remoteStrip:decide', async (event, ...args: unknown[]) => {
    if (!fromStrip(event)) return { ok: false, code: 'FORBIDDEN' };
    const [requestId, allow] = args;
    const client = serviceClient();
    if (!client || owner !== client || unavailable) return { ok: false, code: 'OFFLINE' };
    const valid =
      args.length === 2 &&
      isRemoteId(requestId) &&
      typeof allow === 'boolean' &&
      state.requests.some((request) => request.id === requestId);
    if (!valid) return { ok: false, code: 'INVALID' };
    return change(client, () =>
      client.request(`/v1/remote/requests/${requestId as string}/decision`, 'POST', {
        allow: allow as boolean,
      }), allow === true
    );
  });

  ipcMain.handle('remoteStrip:takeBack', async (event, ...args: unknown[]) => {
    if (!fromStrip(event)) return { ok: false, code: 'FORBIDDEN' };
    const [sessionId] = args;
    const valid =
      args.length === 1 && isRemoteId(sessionId) && state.session?.id === sessionId;
    if (!valid) return { ok: false, code: 'INVALID' };
    const client = serviceClient();
    if (!client || client !== owner) return { ok: false, code: 'OFFLINE' };
    return change(client, () =>
      client.request(`/v1/remote/sessions/${sessionId as string}/take-back`, 'POST', {})
    );
  });

  ipcMain.handle('remoteStrip:stop', async (event, ...args: unknown[]) => {
    if (!fromStrip(event)) return { ok: false, code: 'FORBIDDEN' };
    const [sessionId] = args;
    const valid =
      args.length === 1 && isRemoteId(sessionId) && state.session?.id === sessionId;
    if (!valid) return { ok: false, code: 'INVALID' };
    const client = serviceClient();
    if (!client || client !== owner) return { ok: false, code: 'OFFLINE' };
    return change(client, () =>
      client.request(`/v1/remote/sessions/${sessionId as string}/stop`, 'POST', {})
    );
  });

  ipcMain.handle('remoteStrip:height', (event, ...args: unknown[]) => {
    if (!fromStrip(event) || !strip) return { ok: false, code: 'FORBIDDEN' };
    const [px] = args;
    const valid =
      args.length === 1 &&
      typeof px === 'number' &&
      Number.isInteger(px) &&
      px >= REMOTE_STRIP_MIN_HEIGHT &&
      px <= REMOTE_STRIP_MAX_HEIGHT;
    if (!valid) return { ok: false, code: 'INVALID' };
    const bounds = strip.getBounds();
    strip.setBounds({
      x: bounds.x,
      y: bounds.y,
      width: REMOTE_STRIP_WIDTH,
      height: px as number,
    });
    return { ok: true, data: px as number };
  });
}
