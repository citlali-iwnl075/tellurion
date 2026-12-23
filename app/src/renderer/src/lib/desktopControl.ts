// Settings for 电脑操控 (batch 7). Shape: the switch only allows partners to ask;
// every task still has to be started by the person, and every sensitive step is approved in 「给你的」.
// On the desktop the settings live in the main process (main/control/settingsIpc.ts) and are only
// read/patched through the named preload bridge. The desktop never reads, writes or migrates the old
// localStorage copy. Only a plain browser preview (no window.tellurion) keeps the simulated store.

import { useSyncExternalStore } from 'react';
import type { ControlOperation } from '../../../../../protocol/index';
import {
  DEFAULT_CONTROL,
  SHORTCUTS,
  parseControlSettings,
  sameControlSettings,
  type ControlSettingsPatch,
  type DesktopControlBridge,
  type DesktopControlSettings,
  type SettingsResult,
} from '../../../shared/control/settings';
import { host } from './host';

export type { DesktopControlSettings };
export type DesktopScope = DesktopControlSettings['scope'];
export { SHORTCUTS, DEFAULT_CONTROL };

/** Operations an approval card can be about (PendingApproval.operation). */
export const DESKTOP_OPERATIONS: readonly ControlOperation[] = ['desktop_focus', 'desktop_click', 'desktop_type', 'desktop_keys', 'desktop_scroll', 'desktop_open'];
export type DesktopOperation = ControlOperation;
export const isDesktopOperation = (v: unknown): v is DesktopOperation => typeof v === 'string' && (DESKTOP_OPERATIONS as readonly string[]).includes(v);

const KEY = 'tellurion.desktopControl';
const listeners = new Set<() => void>();

// ---- preview / simulated store (plain browser only) ----
let preview: DesktopControlSettings | null = null;

function readPreview(): DesktopControlSettings {
  if (preview) return preview;
  let saved: Partial<DesktopControlSettings> = {};
  try {
    saved = JSON.parse(localStorage.getItem(KEY) ?? '{}') as Partial<DesktopControlSettings>;
  } catch {
    saved = {};
  }
  preview = {
    enabled: saved.enabled === true,
    scope: saved.scope === 'window' ? 'window' : 'desktop',
    commandBarEnabled: saved.commandBarEnabled === true,
    shortcut: SHORTCUTS.includes(saved.shortcut as (typeof SHORTCUTS)[number]) ? saved.shortcut! : DEFAULT_CONTROL.shortcut,
  };
  return preview;
}

// ---- desktop store: only the values main confirmed ----
/** Stable snapshot object; replaced only by a confirmed main-process answer. */
let snapshot: DesktopControlSettings = DEFAULT_CONTROL;
let generation = 0; // bumped by resetDesktopControl: answers from before the reset are dropped
let requestSeq = 0; // bumped by every desktop patch: only the newest call's answer may be shown
let initialReadStarted = false;

function isDesktop(): boolean {
  return host() !== undefined;
}

function bridge(): DesktopControlBridge | undefined {
  return host()?.desktopControl;
}

function publish(next: DesktopControlSettings): void {
  if (sameControlSettings(snapshot, next)) return;
  snapshot = next;
  for (const l of listeners) l();
}

function fromResult(res: SettingsResult | null): DesktopControlSettings {
  if (res && res.ok === true) {
    const parsed = parseControlSettings(res.data);
    if (parsed) return parsed;
  }
  return { ...DEFAULT_CONTROL };
}

function startInitialRead(): void {
  if (initialReadStarted) return;
  initialReadStarted = true;
  const b = bridge();
  if (!b) {
    // Host present but bridge missing: stay off. No localStorage fallback on the desktop.
    publish({ ...DEFAULT_CONTROL });
    return;
  }
  const gen = generation;
  const seq = requestSeq;
  let request: Promise<SettingsResult>;
  try {
    request = b.get();
  } catch {
    request = Promise.reject(new Error('desktop control bridge failed'));
  }
  request.then(
    (res) => {
      if (generation !== gen || requestSeq !== seq) return; // late read cannot overwrite a newer write
      publish(fromResult(res));
    },
    () => {
      if (generation !== gen || requestSeq !== seq) return;
      publish({ ...DEFAULT_CONTROL }); // read failure goes back to off
    },
  );
}

async function reread(b: DesktopControlBridge, gen: number, seq: number): Promise<void> {
  let res: SettingsResult | null = null;
  try {
    res = await b.get();
  } catch {
    res = null;
  }
  if (generation !== gen) return;
  if (seq !== requestSeq) return; // a newer write was sent while re-reading: keep its answer
  publish(fromResult(res));
}

/** Answers from an older call, a failed patch's stale re-read, or before a reset are all ignored. */
async function settleDesktop(
  b: DesktopControlBridge,
  gen: number,
  seq: number,
  res: SettingsResult | null,
): Promise<void> {
  if (generation !== gen) return; // reset while in flight: discard the old answer
  if (seq !== requestSeq) return; // an older reply (even a late failure) must not overwrite a newer one
  if (res && res.ok === true) {
    const next = parseControlSettings(res.data);
    if (next) {
      publish(next); // only the value main confirmed
      return;
    }
  }
  await reread(b, gen, seq); // exception or rejected patch: re-read; a failed read goes back to off
}

function setDesktop(patch: ControlSettingsPatch): void {
  requestSeq += 1;
  const seq = requestSeq;
  const b = bridge();
  if (!b) return; // desktop without the bridge: stay off, never fall back to localStorage
  const gen = generation;
  let request: Promise<SettingsResult>;
  try {
    // Send in call order right away; main serialises the disk writes on its side.
    request = b.patch(patch);
  } catch {
    request = Promise.reject(new Error('desktop control bridge failed'));
  }
  request.then(
    (res) => void settleDesktop(b, gen, seq, res),
    () => void settleDesktop(b, gen, seq, null),
  );
}

export function setDesktopControl(patch: Partial<DesktopControlSettings>): void {
  if (!isDesktop()) {
    preview = { ...readPreview(), ...patch };
    try {
      localStorage.setItem(KEY, JSON.stringify(preview));
    } catch {
      // storage unavailable: keep the in-memory value
    }
    for (const l of listeners) l();
    return;
  }
  setDesktop(patch);
}

/** Tests start from the defaults. On the desktop this never clears the real file. */
export function resetDesktopControl(): void {
  generation += 1;
  requestSeq = 0;
  initialReadStarted = false;
  snapshot = DEFAULT_CONTROL;
  if (!isDesktop()) {
    preview = null;
    try {
      localStorage.removeItem(KEY);
    } catch {
      // ignore
    }
  }
  for (const l of listeners) l();
}

function getSnapshot(): DesktopControlSettings {
  return isDesktop() ? snapshot : readPreview();
}

function subscribe(cb: () => void): () => void {
  listeners.add(cb);
  if (isDesktop()) startInitialRead();
  return () => {
    listeners.delete(cb);
  };
}

export function useDesktopControl(): DesktopControlSettings {
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}
