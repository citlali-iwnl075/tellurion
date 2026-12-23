// Desktop pet: a small frameless, transparent, always-on-top window that shows partner status.
// It only reads status; clicking it brings the main window forward on the right screen.

import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { app, BrowserWindow, ipcMain, screen } from 'electron';
import { senderIs } from './ipcGuard';
import { dockInArea } from './petGeometry';

const SCREENS = new Set(['home', 'team', 'usage', 'devices', 'settings']);
const MIN = { width: 54, height: 60 };
let capsule = MIN.height;
const MAX = { width: 360, height: 520 };
const MARGIN = 24;
/** First position only: high enough to clear the composer's Send button of a maximised window. */
const FIRST_BOTTOM_GAP = 150;

interface PetState {
  visible: boolean;
  /** Legacy right/bottom coordinate also identifies which display and edge to use. */
  right?: number;
  bottom?: number;
}

let pet: BrowserWindow | null = null;
let quitting = false;
let getMain: () => BrowserWindow | null = () => null;
let drag: { x: number; y: number; mouseX: number; mouseY: number; capsuleBottom: number } | null = null;
/** Where the pet lives (its bottom-right corner). Opening may shift the window to stay on screen;
 *  collapsing returns to this corner. Drag and explicit reset are the only persisted moves. */
let anchor = { right: 0, bottom: 0 };

const stateFile = () => join(app.getPath('userData'), 'pet.json');

function readState(): PetState {
  try {
    const raw = JSON.parse(readFileSync(stateFile(), 'utf8')) as Partial<PetState>;
    return {
      visible: raw.visible !== false,
      right: typeof raw.right === 'number' ? raw.right : undefined,
      bottom: typeof raw.bottom === 'number' ? raw.bottom : undefined,
    };
  } catch {
    return { visible: true };
  }
}

function writeState(patch: Partial<PetState>) {
  try {
    writeFileSync(stateFile(), JSON.stringify({ ...readState(), ...patch }));
  } catch {
    // Losing the pet position is harmless.
  }
}

function clamp(n: unknown, lo: number, hi: number): number {
  const v = typeof n === 'number' && Number.isFinite(n) ? n : lo;
  return Math.round(Math.min(hi, Math.max(lo, v)));
}

/** Keep the corner on a visible display (monitors may have been unplugged since last run). */
function placeCorner(right: number | undefined, bottom: number | undefined) {
  const area = screen.getPrimaryDisplay().workArea;
  const fallback = { right: area.x + area.width - MARGIN, bottom: area.y + area.height - FIRST_BOTTOM_GAP };
  if (right === undefined || bottom === undefined) return fallback;
  const onScreen = screen.getAllDisplays().some(({ workArea: a }) => right > a.x + 40 && right <= a.x + a.width + 1 && bottom > a.y + 40 && bottom <= a.y + a.height + 1);
  return onScreen ? { right, bottom } : fallback;
}

/** Keep the selected screen and the capsule's Y position fixed when opening the panel. */
function placement(width: number, height: number) {
  const area = screen.getDisplayNearestPoint({ x: anchor.right - 1, y: anchor.bottom - 1 }).workArea;
  return dockInArea(anchor, width, height, capsule, area);
}

// Animate the capsule, not the panel's top-left corner. ResizeObserver can
// collapse the panel during the return, so compute its offset on every fit.
let returning: { x: number; bottom: number; start: number; timer: ReturnType<typeof setInterval> } | null = null;
function stopReturn() {
  if (returning) clearInterval(returning.timer);
  returning = null;
}

function resetPosition(reduced: boolean) {
  if (!pet) return;
  stopReturn();
  drag = null;
  const b = pet.getBounds();
  const { dock } = placement(b.width, b.height);
  anchor = placeCorner(undefined, undefined);
  // Omit coordinates so future starts follow the primary display and taskbar.
  writeState({ right: undefined, bottom: undefined });
  if (!reduced && pet.isVisible()) {
    returning = {
      x: b.x + (dock.left ? 0 : b.width - MIN.width),
      bottom: b.y + dock.top + capsule,
      start: performance.now(),
      timer: setInterval(() => {
        if (!pet || pet.isDestroyed()) return stopReturn();
        const size = pet.getBounds();
        fitPet(size.width, size.height, false);
      }, 16),
    };
  }
  fitPet(b.width, b.height);
}

function fitPet(width: number, height: number, notifyDock = true) {
  if (!pet || drag) return;
  const { bounds, dock } = placement(width, height);
  if (returning) {
    const t = (performance.now() - returning.start) / 460;
    if (t >= 1) stopReturn();
    else {
      // Damped spring, zero initial velocity. Limit overshoot on multi-screen trips.
      const rest = Math.exp(-8 * t) * (Math.cos(8 * t) + Math.sin(8 * t));
      const offset = (d: number) => Math.round(rest < 0 ? clamp(d * rest, -5, 5) : d * rest);
      bounds.x += offset(returning.x - (bounds.x + bounds.width - MIN.width));
      bounds.y += offset(returning.bottom - (bounds.y + dock.top + capsule));
    }
  }
  pet.setBounds(bounds);
  // Only a resize or an edge change affects the renderer, not every animation frame.
  if (notifyDock) pet.webContents.send('pet:dock', dock);
}

function broadcastVisibility() {
  const visible = Boolean(pet?.isVisible());
  for (const w of [getMain(), pet]) if (w && !w.isDestroyed()) w.webContents.send('pet:visibility', visible);
}

function setVisible(visible: boolean) {
  if (!pet) return;
  if (visible) pet.showInactive();
  else pet.hide();
  writeState({ visible });
}

export function createPet(loadPage: (win: BrowserWindow, query: Record<string, string>) => void, preload: string, icon: string) {
  const saved = readState();
  anchor = placeCorner(saved.right, saved.bottom);
  const start = placement(MIN.width, MIN.height).bounds;
  pet = new BrowserWindow({
    ...start,
    icon,
    frame: false,
    transparent: true,
    resizable: false,
    maximizable: false,
    minimizable: false,
    fullscreenable: false,
    skipTaskbar: true,
    hasShadow: false,
    alwaysOnTop: true,
    show: false,
    title: 'Tellurion',
    webPreferences: { preload, contextIsolation: true, sandbox: true, nodeIntegration: false },
  });
  pet.setAlwaysOnTop(true, 'floating');
  pet.setVisibleOnAllWorkspaces(true);
  pet.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  pet.webContents.on('will-navigate', (e) => e.preventDefault());
  pet.once('ready-to-show', () => {
    if (saved.visible) pet?.showInactive();
    broadcastVisibility();
  });
  pet.on('show', broadcastVisibility);
  pet.on('hide', broadcastVisibility);
  // Alt+F4 and friends hide the pet; only quitting the app destroys it, so Settings can bring it back.
  pet.on('close', (event) => {
    if (quitting) return;
    event.preventDefault();
    setVisible(false);
  });
  pet.on('closed', () => {
    stopReturn();
    drag = null;
    pet = null;
  });
  // A monitor went away or the taskbar moved: keep the pet reachable.
  const refit = () => {
    if (!pet) return;
    stopReturn();
    anchor = placeCorner(anchor.right, anchor.bottom);
    const b = pet.getBounds();
    fitPet(b.width, b.height);
  };
  screen.on('display-removed', refit);
  screen.on('display-metrics-changed', refit);
  pet.on('closed', () => {
    screen.off('display-removed', refit);
    screen.off('display-metrics-changed', refit);
  });
  loadPage(pet, { window: 'pet' });
}

/** The pet window, if it exists (for IPC sender checks elsewhere). */
export const petWindow = () => pet;

export function destroyPet() {
  quitting = true;
  stopReturn();
  pet?.destroy();
  pet = null;
}

export function registerPetIpc(mainWindow: () => BrowserWindow | null) {
  getMain = mainWindow;
  const fromPet = (e: Parameters<typeof senderIs>[0]) => senderIs(e, pet);
  const fromMain = (e: Parameters<typeof senderIs>[0]) => senderIs(e, getMain());

  // Pet only: resize, drag, open the main window.
  ipcMain.on('pet:resize', (event, size: { width?: unknown; height?: unknown; capsule?: unknown }) => {
    if (!pet || !fromPet(event)) return;
    const height = clamp(size?.height, MIN.height, MAX.height);
    capsule = clamp(size?.capsule, MIN.height, height);
    fitPet(clamp(size?.width, MIN.width, MAX.width), height);
  });

  ipcMain.on('pet:drag', (event, phase: unknown) => {
    if (!pet || !fromPet(event)) return;
    const mouse = screen.getCursorScreenPoint();
    if (phase === 'start') {
      stopReturn();
      const b = pet.getBounds();
      const capsuleBottom = placement(b.width, b.height).dock.top + capsule;
      drag = { x: b.x, y: b.y, mouseX: mouse.x, mouseY: mouse.y, capsuleBottom };
    } else if (phase === 'cancel') {
      drag = null;
    } else if (phase === 'move' && drag) {
      pet.setPosition(drag.x + mouse.x - drag.mouseX, drag.y + mouse.y - drag.mouseY);
    } else if (phase === 'end' && drag) {
      const { capsuleBottom } = drag;
      drag = null;
      const b = pet.getBounds();
      const area = screen.getDisplayNearestPoint(mouse).workArea;
      anchor = {
        right: mouse.x < area.x + area.width / 2 ? area.x + MIN.width : area.x + area.width,
        bottom: clamp(b.y + capsuleBottom, area.y + capsule, area.y + area.height),
      };
      fitPet(b.width, b.height);
      writeState(anchor);
    }
  });

  ipcMain.on('pet:open', (event, target: unknown) => {
    if (!fromPet(event) || typeof target !== 'string' || !SCREENS.has(target)) return;
    const main = getMain();
    if (!main) return;
    if (main.isMinimized()) main.restore();
    main.show();
    main.focus();
    main.webContents.send('app:navigate', target);
  });

  // Never accept coordinates or a display id from the renderer.
  ipcMain.on('pet:resetPosition', (event, reduced: unknown) => {
    if (typeof reduced !== 'boolean' || !(fromPet(event) || fromMain(event))) return;
    resetPosition(reduced);
  });

  // Pet (its hide button) or main window (Settings switch).
  ipcMain.on('pet:setVisible', (event, visible: unknown) => {
    if (typeof visible !== 'boolean' || !(fromPet(event) || fromMain(event))) return;
    setVisible(visible);
  });

  ipcMain.handle('pet:isVisible', (event) => ((fromPet(event) || fromMain(event)) ? Boolean(pet?.isVisible()) : false));
}
