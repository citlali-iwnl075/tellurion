/**
 * S192 (#124): main-process store for the per-partner tool delivery switches
 * (`<userData>/tool-delivery/settings.json`).
 *
 * CLI partners (`claude`, `codex`) get every kind through `toolDelivery.prepareRun`; API
 * partners (`deepseek`, `custom-*`) get `teamStatus`, `crossTeam` and `teamDispatch` through
 * the API tool loop (S219, S224). A missing file / missing partner / bad value means "on"
 * (except the opt-in `crossTeam` switch, which defaults to off) — the default is exactly the
 * behaviour from before the switches existed, plus the S224 peer-dispatch tool which is on
 * by default for team-channel runs only.
 *
 * Reads are tolerant (never throw; used on the run path by `toolDelivery.prepareRun` and by
 * the renderer's `toolDelivery:state`), writes are serialized and atomic (temp file +
 * `renameWithRetry`). Everything stays in the main process: no Rust, no protocol changes.
 */
import { randomUUID } from 'node:crypto';
import { promises as fsPromises } from 'node:fs';
import { join } from 'node:path';
import { renameWithRetry } from './fsRetry';
import {
  toolDeliveryEnabled,
  hasToolDeliverySwitches,
  isToolDeliveryKind,
  normalizeToolDeliverySettings,
  partnerToolDeliveryKinds,
  partnerToolSwitches,
  toolDeliveryStateFrom,
  type PartnerToolSwitches,
  type ToolDeliveryErrorCode,
  type ToolDeliveryResult,
  type ToolDeliverySettingsFile,
  type ToolDeliveryState,
} from '../shared/toolDelivery/types';

export const TOOL_DELIVERY_SETTINGS_DIR = 'tool-delivery';
export const TOOL_DELIVERY_SETTINGS_FILE = 'settings.json';

export type ToolDeliverySettingsCode = Extract<ToolDeliveryErrorCode, 'INVALID' | 'STORAGE'>;
export type ToolDeliverySettingsResult =
  | Extract<ToolDeliveryResult, { ok: true }>
  | { ok: false; code: ToolDeliverySettingsCode };

export interface ToolDeliveryFs {
  readFile(path: string, encoding: 'utf8'): Promise<string>;
  writeFile(path: string, data: string, options: { encoding: 'utf8'; mode?: number }): Promise<void>;
  mkdir(path: string, options: { recursive: true }): Promise<string | undefined>;
  rm(path: string, options: { force: true }): Promise<void>;
  rename(from: string, to: string): Promise<void>;
}

export interface ToolDeliverySettingsStoreOptions {
  userDataPath: string;
  /** Defaults to `node:fs/promises`; tests may inject a small fake. */
  fs?: ToolDeliveryFs;
  /** For state().active, use the same default as the worker. */
  isPackaged?: boolean;
  env?: Readonly<Record<string, string | undefined>>;
}

export interface ToolDeliverySettingsStore {
  /** Absolute path of the settings file. */
  readonly file: string;
  /** Every deliverable partner with defaults filled in (tolerant: unreadable file → all on). */
  state(): Promise<ToolDeliveryState>;
  /** Switches for one partner, used by `toolDelivery.prepareRun` (tolerant, never throws). */
  partner(partnerId: string): Promise<PartnerToolSwitches>;
  /** Validate a patch (`{ skills?, knowledge?, teamStatus? }` booleans) and persist it. */
  patch(partnerId: unknown, patch: unknown): Promise<ToolDeliverySettingsResult>;
  /** Drop every override (back to all on). Mostly for tests / reset. */
  reset(): Promise<ToolDeliverySettingsResult>;
}

export function toolDeliverySettingsPath(userDataPath: string): string {
  return join(userDataPath, TOOL_DELIVERY_SETTINGS_DIR, TOOL_DELIVERY_SETTINGS_FILE);
}

/** `patch` must be a non-empty plain object of boolean switches that apply to this partner. */
function validatePatch(partnerId: string, input: unknown): Partial<PartnerToolSwitches> | null {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return null;
  const entries = Object.entries(input as Record<string, unknown>);
  if (entries.length === 0) return null;
  const allowed = partnerToolDeliveryKinds(partnerId);
  const out: Partial<PartnerToolSwitches> = {};
  for (const [key, value] of entries) {
    if (!isToolDeliveryKind(key) || typeof value !== 'boolean' || !allowed.includes(key)) return null;
    out[key] = value;
  }
  return out;
}

export function createToolDeliverySettingsStore(options: ToolDeliverySettingsStoreOptions): ToolDeliverySettingsStore {
  if (!options || typeof options.userDataPath !== 'string' || !options.userDataPath.trim()) {
    throw new TypeError('userDataPath is required');
  }
  const fsImpl: ToolDeliveryFs = options.fs ?? (fsPromises as unknown as ToolDeliveryFs);
  const env = options.env ?? process.env;
  const gateOpen = (): boolean => toolDeliveryEnabled(env, options.isPackaged);
  const dir = join(options.userDataPath, TOOL_DELIVERY_SETTINGS_DIR);
  const file = toolDeliverySettingsPath(options.userDataPath);

  // Serialize writes so two quick toggle clicks never race each other.
  let tail: Promise<unknown> = Promise.resolve();
  const enqueue = <T>(task: () => Promise<T>): Promise<T> => {
    const run = tail.then(task, task);
    tail = run.catch(() => undefined);
    return run;
  };

  /** Missing / unreadable / invalid file → no overrides (all switches on). Never throws. */
  const load = async (): Promise<ToolDeliverySettingsFile> => {
    let raw: string;
    try {
      raw = await fsImpl.readFile(file, 'utf8');
    } catch {
      return normalizeToolDeliverySettings(null);
    }
    try {
      return normalizeToolDeliverySettings(JSON.parse(raw));
    } catch {
      return normalizeToolDeliverySettings(null);
    }
  };

  const write = async (data: ToolDeliverySettingsFile): Promise<boolean> => {
    const tmp = join(dir, `.${randomUUID()}.tmp`);
    try {
      await fsImpl.mkdir(dir, { recursive: true });
      await fsImpl.writeFile(tmp, `${JSON.stringify(data, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
      await renameWithRetry(fsImpl, tmp, file);
      return true;
    } catch {
      try {
        await fsImpl.rm(tmp, { force: true });
      } catch {
        // best effort
      }
      return false;
    }
  };

  return {
    file,
    async state() {
      return toolDeliveryStateFrom(await load(), gateOpen());
    },
    async partner(partnerId: string) {
      return partnerToolSwitches(await load(), partnerId);
    },
    patch(partnerId, patch) {
      if (!hasToolDeliverySwitches(partnerId)) return Promise.resolve({ ok: false as const, code: 'INVALID' as const });
      const clean = validatePatch(partnerId, patch);
      if (!clean) return Promise.resolve({ ok: false as const, code: 'INVALID' as const });
      return enqueue(async () => {
        const current = await load();
        const next: ToolDeliverySettingsFile = {
          version: 1,
          partners: {
            ...current.partners,
            [partnerId]: { ...partnerToolSwitches(current, partnerId), ...clean },
          },
        };
        if (!(await write(next))) return { ok: false as const, code: 'STORAGE' as const };
        return { ok: true as const, data: toolDeliveryStateFrom(next, gateOpen()) };
      });
    },
    reset() {
      return enqueue(async () => {
        const next: ToolDeliverySettingsFile = { version: 1, partners: {} };
        if (!(await write(next))) return { ok: false as const, code: 'STORAGE' as const };
        return { ok: true as const, data: toolDeliveryStateFrom(next, gateOpen()) };
      });
    },
  };
}
