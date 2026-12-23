import { randomUUID } from 'node:crypto';
import type { Target } from './desktopRun';
import { validHandle } from './windowIdentity';

// Only the random window/view IDs are public. Never include a Scene in a tool
// result, trace, IPC reply or the approval summary.
export interface Scene {
  main: string;
  foreground: string;
  focus: string;
  targetFocus: string;
  geometry: string;
  mainGeometry: string;
  cover: 'clear' | 'main' | 'blocked';
  inputTick: number;
}
export interface Observation {
  readonly windowId: string;
  readonly viewId: string;
  readonly scene: Readonly<Scene>;
  readonly at: number;
  readonly monotonic: number;
  readonly expiresAt: number;
}

export const VIEW_TTL_MS = 30_000;
const bounds = /^-?\d{1,10},-?\d{1,10},[1-9]\d{0,9},[1-9]\d{0,9},[1-9]\d{0,4}$/;

export function readScene(raw: unknown, t: Target, main: string): Readonly<Scene> | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const s = raw as Partial<Scene>;
  if (!validHandle(main) || main === t.hwnd || s.main !== main ||
      (s.foreground !== main && s.foreground !== t.hwnd) || !validHandle(s.focus) ||
      (s.targetFocus !== '0' && !validHandle(s.targetFocus)) ||
      (s.foreground === t.hwnd && s.targetFocus !== s.focus) ||
      typeof s.geometry !== 'string' || !bounds.test(s.geometry) ||
      s.geometry !== [t.x,t.y,t.width,t.height,t.dpi].join(',') ||
      typeof s.mainGeometry !== 'string' || !bounds.test(s.mainGeometry) ||
      (s.cover !== 'clear' && s.cover !== 'main' && s.cover !== 'blocked') ||
      typeof s.inputTick !== 'number' || !Number.isInteger(s.inputTick) || s.inputTick < 0 || s.inputTick > 0xffffffff)
    return null;
  return Object.freeze({main, foreground:s.foreground, focus:s.focus, targetFocus:s.targetFocus,
    geometry:s.geometry, mainGeometry:s.mainGeometry, cover:s.cover, inputTick:s.inputTick});
}

export function observe(windowId: string, scene: Scene, grantExpiry: number): Observation {
  const at = Date.now();
  return Object.freeze({windowId, viewId:randomUUID(), scene:Object.freeze({...scene}), at,
    monotonic:performance.now(), expiresAt:Math.min(grantExpiry, at + VIEW_TTL_MS)});
}

export function fresh(view: Observation): boolean {
  const now = Date.now();
  const elapsed = performance.now() - view.monotonic;
  return now >= view.at && now < view.expiresAt && elapsed >= 0 && elapsed < VIEW_TTL_MS;
}

// A click on the approval card changes the last input tick. Only that explicit
// decision permits a new baseline. The OS must still report the same scene.
export type PreflightFailure = 'VIEW_EXPIRED' | 'VIEW_USED' | 'FOREGROUND_CHANGED' | 'FOCUS_CHANGED' |
  'GEOMETRY_CHANGED' | 'OBSTRUCTED' | 'INPUT_CHANGED' | 'NATIVE_CHECK_FAILED';

export function sceneChange(a: Scene, b: Scene, afterDecision = false): PreflightFailure | null {
  if (a.main !== b.main || a.foreground !== b.foreground) return 'FOREGROUND_CHANGED';
  if (a.focus !== b.focus || a.targetFocus !== b.targetFocus) return 'FOCUS_CHANGED';
  if (a.geometry !== b.geometry || a.mainGeometry !== b.mainGeometry) return 'GEOMETRY_CHANGED';
  if (a.cover !== b.cover) return 'OBSTRUCTED';
  if (!afterDecision && a.inputTick !== b.inputTick) return 'INPUT_CHANGED';
  return null;
}

export function focusBlock(view: Observation, current: Scene, afterDecision = false): PreflightFailure | null {
  if (!fresh(view)) return 'VIEW_EXPIRED';
  if (current.foreground !== current.main) return 'FOREGROUND_CHANGED';
  if (current.cover !== 'clear' && current.cover !== 'main') return 'OBSTRUCTED';
  return sceneChange(view.scene, current, afterDecision);
}

// A focus switch may uncover its target. A UIA action may never reach through
// either the authorizing window or another top-level window.
export function writeBlock(view: Observation, current: Scene, afterDecision = false): PreflightFailure | null {
  return focusBlock(view,current,afterDecision) ?? (current.cover==='clear' ? null : 'OBSTRUCTED');
}
