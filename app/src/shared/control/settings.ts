// Shared settings surface for 电脑操控 (batch 7). Main, preload and the renderer import the
// same defaults, shortcut whitelist, validation and bridge types from here so the renderer
// never drifts from what the main process accepts.
import type { DesktopControlSettings } from '../../../../protocol/index';
import type { CommandBarStateResult } from './commandBar';

export type { DesktopControlSettings };

export type DesktopScope = DesktopControlSettings['scope'];

/** Ctrl+Space is not offered: Chinese Windows uses it to switch input methods. */
export const SHORTCUTS = ['Ctrl+Alt+Space', 'Ctrl+Shift+Space', 'Alt+Shift+Space'] as const;
export type DesktopShortcut = (typeof SHORTCUTS)[number];

export const DEFAULT_CONTROL: DesktopControlSettings = {
  enabled: false,
  scope: 'desktop',
  commandBarEnabled: false,
  shortcut: SHORTCUTS[0],
};

export const SETTINGS_KEYS = ['enabled', 'scope', 'commandBarEnabled', 'shortcut'] as const;

const BLOCKED_KEYS: ReadonlySet<string> = new Set(['__proto__', 'constructor', 'prototype']);

/** IPC result shape (preload comment): { ok, data } or { ok: false, code }; never echoes file content or path. */
export type SettingsErrorCode = 'DENIED' | 'INVALID' | 'IO';
export type SettingsResult = { ok: true; data: DesktopControlSettings } | { ok: false; code: SettingsErrorCode };
export type ControlSettingsPatch = Partial<DesktopControlSettings>;

/** What preload exposes on window.tellurion.desktopControl: only these named calls. */
export interface DesktopControlBridge {
  get(): Promise<SettingsResult>;
  patch(patch: ControlSettingsPatch): Promise<SettingsResult>;
  /** S156: shortcut registration state of the floating command bar (optional so old bridges still fit). */
  commandBarState?(): Promise<CommandBarStateResult>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function isDesktopScope(value: unknown): value is DesktopScope {
  return value === 'desktop' || value === 'window';
}

export function isShortcut(value: unknown): value is DesktopShortcut {
  return typeof value === 'string' && (SHORTCUTS as readonly string[]).includes(value);
}

/** Copy only the four whitelisted fields; anything missing, extra or mistyped returns null. */
export function parseControlSettings(value: unknown): DesktopControlSettings | null {
  if (!isRecord(value)) return null;
  const keys = Object.keys(value);
  if (keys.length !== SETTINGS_KEYS.length) return null;
  for (const key of keys) {
    if (!(SETTINGS_KEYS as readonly string[]).includes(key)) return null;
  }
  const enabled = value.enabled;
  const scope = value.scope;
  const commandBarEnabled = value.commandBarEnabled;
  const shortcut = value.shortcut;
  if (typeof enabled !== 'boolean') return null;
  if (!isDesktopScope(scope)) return null;
  if (typeof commandBarEnabled !== 'boolean') return null;
  if (!isShortcut(shortcut)) return null;
  return { enabled, scope, commandBarEnabled, shortcut };
}

/** Missing file → defaults; corrupt or incomplete file → everything off. */
export function settingsFromStored(raw: string): DesktopControlSettings {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { ...DEFAULT_CONTROL };
  }
  return parseControlSettings(parsed) ?? { ...DEFAULT_CONTROL };
}

/**
 * Strict whitelist validation for a patch coming from IPC: own fields only, real
 * booleans/enums, no empty patch, unknown keys, arrays or prototype-pollution keys.
 */
export function validateControlPatch(value: unknown): ControlSettingsPatch | null {
  if (!isRecord(value)) return null;
  const keys = Object.keys(value);
  if (keys.length === 0) return null;
  const patch: ControlSettingsPatch = {};
  for (const key of keys) {
    if (BLOCKED_KEYS.has(key)) return null;
    if (!(SETTINGS_KEYS as readonly string[]).includes(key)) return null;
    const v = value[key];
    if (key === 'enabled') {
      if (typeof v !== 'boolean') return null;
      patch.enabled = v;
    } else if (key === 'commandBarEnabled') {
      if (typeof v !== 'boolean') return null;
      patch.commandBarEnabled = v;
    } else if (key === 'scope') {
      if (!isDesktopScope(v)) return null;
      patch.scope = v;
    } else {
      if (!isShortcut(v)) return null;
      patch.shortcut = v;
    }
  }
  return patch;
}

/** Merge a validated patch by latest value; returns a fresh four-field object. */
export function mergeControlSettings(
  current: DesktopControlSettings,
  patch: ControlSettingsPatch,
): DesktopControlSettings {
  return {
    enabled: patch.enabled ?? current.enabled,
    scope: patch.scope ?? current.scope,
    commandBarEnabled: patch.commandBarEnabled ?? current.commandBarEnabled,
    shortcut: patch.shortcut ?? current.shortcut,
  };
}

/** Turning an enabled switch off or changing its scope invalidates any task authorization. */
export function shouldRevokeControl(prev: DesktopControlSettings, next: DesktopControlSettings): boolean {
  if (!prev.enabled) return false;
  return !next.enabled || prev.scope !== next.scope;
}

export function sameControlSettings(a: DesktopControlSettings, b: DesktopControlSettings): boolean {
  return (
    a.enabled === b.enabled &&
    a.scope === b.scope &&
    a.commandBarEnabled === b.commandBarEnabled &&
    a.shortcut === b.shortcut
  );
}
