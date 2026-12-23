// S156 / #100: floating command bar, owned by the Electron main process.
// One always-on-top borderless small window (loaded with `?window=command-bar`) toggled by a
// global shortcut from the settings (commandBarEnabled + shortcut). Rules:
//  - single instance: the window is created once and shown/hidden (close is prevented and hides);
//  - losing focus hides it; the main window closing destroys it and unregisters the shortcut;
//  - globalShortcut.register failure is recorded (shortcutOk = false) and readable through
//    `control:commandBarState`, so the settings card can ask the user to pick another shortcut;
//  - `commandBar:submit` is accepted from the bar window only: "stop / open / search" lines run here,
//    anything else goes to the current team through the same /v1/channels/<id>/messages endpoint
//    as svc:send (same body: requestId, text, draftRevision, recipientIds).

import { globalShortcut, ipcMain, screen, shell, BrowserWindow, type IpcMainInvokeEvent } from 'electron';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import type { ChannelList, SendMessage } from '../../../protocol/index';
import type { LocalClient } from '../../../protocol/local.mjs';
import { barErrorKind, parseBarCommand, type BarSubmitResult, type CommandBarState } from '../shared/control/commandBar';
import { parseExternalLink } from '../shared/externalLink';
import type { OpenPlan } from '../shared/control/desktopControlRules';
import type { DesktopControlSettings } from '../shared/control/settings';
import { senderIs } from './ipcGuard';
import { serviceClient, stopDesktopTask } from './service';

export const COMMAND_BAR_WIDTH = 680;
export const COMMAND_BAR_HEIGHT = 136;
/** Raw input cap (the parsed send text is capped to 2000 chars by parseBarCommand). */
const MAX_RAW = 8000;
const ID = /^[A-Za-z0-9_-]{1,128}$/;

/** Side effects that touch the outside world; tests replace them. */
export interface CommandBarEnvironment {
  openUrl?: (url: string) => Promise<void>;
  launch?: (plan: OpenPlan) => Promise<void>;
}

type LoadPage = (win: BrowserWindow, query: Record<string, string>) => void | Promise<void>;

let bar: BrowserWindow | null = null;
let loadPageRef: LoadPage | null = null;
let preloadPath = '';
let iconPath = '';
let quitting = false;
let registered: string | null = null;
let shortcutOk = true;
let desired: { enabled: boolean; shortcut: string } = { enabled: false, shortcut: '' };
let env: CommandBarEnvironment = {};
let voice: { press(shortcut:string):void; cancel():void; settings(enabled:boolean):void } | undefined;
export function setVoiceHooks(hooks:NonNullable<typeof voice>) { voice=hooks; }

export function commandBarWindow(): BrowserWindow | null {
  return bar && !bar.isDestroyed() ? bar : null;
}

/** State reported to the settings card (shortcutOk false => the user should pick another shortcut). */
export function commandBarState(): CommandBarState {
  return { enabled: desired.enabled, shortcut: desired.shortcut, shortcutOk };
}

function hideBar(): void {
  voice?.cancel();
  const win = commandBarWindow();
  if (!win) return;
  if (win.isVisible()) win.hide();
}

/** Reads the applied settings; registers (or drops) the global shortcut and reports whether it worked. */
export function applyCommandBarSettings(settings: DesktopControlSettings): CommandBarState {
  voice?.settings(settings.enabled);
  desired = { enabled: settings.commandBarEnabled, shortcut: settings.shortcut };
  const wanted = desired.enabled ? settings.shortcut : null;
  if (registered === wanted) return commandBarState();
  if (registered) {
    // Changing or disabling a task's stop accelerator invalidates its grant.
    stopDesktopTask();
    try {
      globalShortcut.unregister(registered);
    } catch {
      // the shortcut was already gone; nothing to undo
    }
    registered = null;
  }
  shortcutOk = true;
  if (!wanted) {
    hideBar();
    return commandBarState();
  }
  try {
    shortcutOk = globalShortcut.register(wanted, () => {
      if (registered !== wanted || stopDesktopTask()) return;
      toggleCommandBar();
      if (commandBarWindow()?.isVisible()) voice?.press(wanted);
    });
  } catch {
    shortcutOk = false;
  }
  if (shortcutOk) {
    registered = wanted;
    ensureWindow();
  } else {
    hideBar();
  }
  return commandBarState();
}

function barBounds(): { x: number; y: number; width: number; height: number } {
  let area = screen.getPrimaryDisplay().workArea;
  try {
    const cursor = screen.getCursorScreenPoint();
    const display = screen.getDisplayNearestPoint(cursor);
    if (display?.workArea) area = display.workArea;
  } catch {
    // no cursor info (e.g. during tests): fall back to the primary display
  }
  const x = Math.round(area.x + (area.width - COMMAND_BAR_WIDTH) / 2);
  const centered = area.y + area.height * 0.26 - COMMAND_BAR_HEIGHT / 2;
  const y = Math.round(Math.max(area.y, Math.min(area.y + area.height - COMMAND_BAR_HEIGHT, centered)));
  return { x, y, width: COMMAND_BAR_WIDTH, height: COMMAND_BAR_HEIGHT };
}

/** Single instance: reuse the one bar window (or create it once), hidden until toggled. */
function ensureWindow(): BrowserWindow | null {
  const existing = commandBarWindow();
  if (existing) return existing;
  if (!loadPageRef) return null;
  const bounds = barBounds();
  const win = new BrowserWindow({
    x: bounds.x,
    y: bounds.y,
    width: COMMAND_BAR_WIDTH,
    height: COMMAND_BAR_HEIGHT,
    icon: iconPath,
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
      preload: preloadPath,
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
    },
  });
  bar = win;
  win.setAlwaysOnTop(true, 'floating');
  win.setVisibleOnAllWorkspaces(true);
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-navigate', (event) => event.preventDefault());
  win.on('blur', () => {
    if (bar === win) hideBar();
  });
  win.on('close', (event) => {
    if (quitting || bar !== win) return;
    event.preventDefault();
    hideBar();
  });
  win.on('closed', () => {
    if (bar === win) bar = null;
  });
  void loadPageRef(win, { window: 'command-bar' });
  return win;
}

/** Shortcut / main-window action: toggle the bar around the display the cursor is on. */
export function toggleCommandBar(): void {
  const win = ensureWindow();
  if (!win) return;
  if (win.isVisible() && win.isFocused()) {
    hideBar();
    return;
  }
  win.setBounds(barBounds());
  win.show();
  win.moveTop();
  win.focus();
  win.webContents.focus();
  win.webContents.send('commandBar:opened');
}

export function createCommandBar(loadPage: LoadPage, preload: string, icon: string): void {
  loadPageRef = loadPage;
  preloadPath = preload;
  iconPath = icon;
  quitting = false;
  if (desired.enabled && registered) ensureWindow();
}

/** Main window closing / app quitting: drop the shortcut and destroy the window (no preventDefault left). */
export function destroyCommandBar(): void {
  voice?.cancel();
  quitting = true;
  if (registered) {
    try {
      globalShortcut.unregister(registered);
    } catch {
      // already unregistered
    }
    registered = null;
  }
  shortcutOk = true;
  desired = { enabled: false, shortcut: desired.shortcut };
  const win = bar;
  bar = null;
  if (win && !win.isDestroyed()) win.destroy();
}

async function openUrlWithShell(raw: string): Promise<void> {
  const url = parseExternalLink(raw);
  if (!url || url.protocol === 'http:') throw new Error('INVALID');
  await shell.openExternal(url.href);
}

/** Non-reviewed open plans only (parseBarCommand drops plans with review set). */
function launchPlan(plan: OpenPlan): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    if (/^[a-z][a-z0-9+.-]*:/i.test(plan.target)) {
      openUrlWithShell(plan.target).then(resolve, reject);
      return;
    }
    let child: ReturnType<typeof spawn>;
    try {
      const args = plan.target.toLowerCase() === 'explorer.exe' && plan.args ? [plan.args] : [];
      child = spawn(plan.target, args, { detached: true, stdio: 'ignore', windowsHide: false });
    } catch (error) {
      reject(error);
      return;
    }
    child.once('error', reject);
    child.once('spawn', () => {
      child.unref();
      resolve();
    });
  });
}

function teamChannel(channels: ChannelList, channelId: string | null) {
  const teams = (channels?.items ?? []).filter((c) => c.kind === 'team');
  if (channelId) return teams.find((c) => c.id === channelId);
  const sorted = [...teams].sort((a, b) => b.channelSeq - a.channelSeq);
  return sorted[0];
}

async function sendToTeam(text: string, channelId: string | null, client: LocalClient): Promise<BarSubmitResult> {
  let channels: ChannelList;
  try {
    channels = await client.request('/v1/channels');
  } catch {
    return { ok: false, code: 'OFFLINE' };
  }
  const channel = teamChannel(channels, channelId);
  // a remembered team that no longer exists reads as GONE, not as "no team yet"
  if (!channel) return { ok: false, code: channelId ? 'GONE' : 'NO_TEAM' };
  const recipientIds = channel.memberIds && channel.memberIds.length ? channel.memberIds : undefined;
  const body: SendMessage = {
    requestId: randomUUID(),
    text,
    draftRevision: null,
    ...(recipientIds ? { recipientIds } : {}),
  };
  try {
    await client.request(`/v1/channels/${channel.id}/messages`, 'POST', body);
    return { ok: true, data: { kind: 'sent' } };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const kind = barErrorKind(message);
    if (kind === 'gone') return { ok: false, code: 'GONE' };
    if (kind === 'busy') return { ok: false, code: 'BUSY' };
    return { ok: false, code: 'FAILED' };
  }
}

async function submitBarLine(raw: string, channelId: string | null): Promise<BarSubmitResult> {
  const command = parseBarCommand(raw);
  if (!command) return { ok: false, code: 'INVALID' };
  // S403: never waits for the service or a model.
  if (command.kind === 'stop') return { ok: true, data: { kind: stopDesktopTask() ? 'stopped' : 'idle' } };
  if (command.kind === 'send') {
    const client = serviceClient();
    if (!client) return { ok: false, code: 'OFFLINE' };
    return sendToTeam(command.text, channelId, client);
  }
  if (command.kind === 'search') {
    try {
      await (env.openUrl ?? openUrlWithShell)(command.url);
      return { ok: true, data: { kind: 'searched' } };
    } catch {
      return { ok: false, code: 'FAILED' };
    }
  }
  try {
    await (env.launch ?? launchPlan)(command.plan);
    return { ok: true, data: { kind: 'opened' } };
  } catch {
    return { ok: false, code: 'FAILED' };
  }
}

export function registerCommandBarIpc(getMain: () => BrowserWindow | null, environment?: CommandBarEnvironment): void {
  env = environment ?? {};
  const fromBar = (event: IpcMainInvokeEvent): boolean => senderIs(event, commandBarWindow());

  ipcMain.handle('commandBar:submit', async (event, ...args: unknown[]) => {
    if (!fromBar(event)) return { ok: false, code: 'FORBIDDEN' };
    const [raw, channelId] = args;
    const valid =
      args.length === 2 &&
      typeof raw === 'string' &&
      raw.length <= MAX_RAW &&
      (channelId === null || (typeof channelId === 'string' && ID.test(channelId)));
    if (!valid) return { ok: false, code: 'INVALID' };
    voice?.cancel();
    return submitBarLine(raw as string, channelId as string | null);
  });

  ipcMain.handle('commandBar:hide', (event, ...args: unknown[]) => {
    if (!fromBar(event)) return { ok: false, code: 'FORBIDDEN' };
    if (args.length > 0) return { ok: false, code: 'INVALID' };
    hideBar();
    return { ok: true, data: null };
  });

  ipcMain.handle('control:commandBarState', (event, ...args: unknown[]) => {
    if (!senderIs(event, getMain())) return { ok: false, code: 'FORBIDDEN' };
    if (args.length > 0) return { ok: false, code: 'INVALID' };
    return { ok: true, data: commandBarState() };
  });
}
