import { app, ipcMain, type BrowserWindow, type IpcMainInvokeEvent } from 'electron';
import type { UpdreamCheck, UpdreamState } from '../../shared/batch8/updream';
import { senderIs as guardSenderIs } from '../ipcGuard';
import {
  createUpdreamConfig,
  updreamConfigFile,
  type UpdreamConfigDeps,
  type UpdreamConfigStore,
  type UpdreamCredits,
} from './updreamConfig';

/**
 * IPC surface for Updream (the desktop CLI that reports the video credit balance).
 *
 * - Channel names are fixed; every handler checks it was called by the main window,
 *   with the exact argument count and strict argument types.
 * - The key only goes in (`updream:setKey`); `updream:state` answers with `hasKey` and a
 *   short hint, never the key itself. `check` / `credits` run the CLI in the main process.
 * - Results are `{ ok: true, data }` or `{ ok: false, code }`.
 */

export const UPDREAM_CHANNELS = {
  state: 'updream:state',
  set: 'updream:set',
  setKey: 'updream:setKey',
  check: 'updream:check',
  credits: 'updream:credits',
} as const;

export const MAX_UPDREAM_KEY_INPUT = 1024;
export const MAX_UPDREAM_CLI_PATH = 1024;

export type UpdreamIpcCode =
  | 'FORBIDDEN'
  | 'INVALID'
  | 'CLI'
  | 'NO_KEY'
  | 'NO_CLI'
  | 'BAD_KEY'
  | 'STORAGE'
  | 'UNAVAILABLE'
  | 'CORRUPT';

export type UpdreamIpcResult<T> = { ok: true; data: T } | { ok: false; code: UpdreamIpcCode };

/** `null` means "nothing to show" (tool off or no key saved). */
export type UpdreamCreditsSnapshot = { available?: number; frozen?: number } | null;

export interface UpdreamIpcRegistrar {
  removeHandler?: (channel: string) => void;
  handle(channel: string, listener: (event: IpcMainInvokeEvent, ...args: any[]) => unknown): void;
}

export interface UpdreamIpcOptions {
  /** Defaults to `app.getPath('userData')`. */
  userDataPath?: string;
  /** Injectable for tests; by default the store is created from `userDataPath`. */
  store?: UpdreamConfigStore;
  /** Passed through when the default store is created (spawn, env, clock, findCli …). */
  configDeps?: UpdreamConfigDeps;
  senderIs?: (event: IpcMainInvokeEvent, win: BrowserWindow | null) => boolean;
  ipcMain?: UpdreamIpcRegistrar;
}

export interface UpdreamIpcController {
  dispose(): void;
}

const fail = <T>(code: UpdreamIpcCode): UpdreamIpcResult<T> => ({ ok: false, code });

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value);

const PATCH_KEYS = new Set(['enabled', 'cliPath']);

/** `{ enabled?: boolean; cliPath?: string }` only: no unknown fields, no long or multi-line strings. */
const isPatch = (value: unknown): value is { enabled?: boolean; cliPath?: string } => {
  if (!isPlainObject(value)) return false;
  for (const key of Object.keys(value)) if (!PATCH_KEYS.has(key)) return false;
  if ('enabled' in value && value.enabled !== undefined && typeof value.enabled !== 'boolean') return false;
  if ('cliPath' in value && value.cliPath !== undefined) {
    if (typeof value.cliPath !== 'string') return false;
    if (value.cliPath.length > MAX_UPDREAM_CLI_PATH || /[\r\n]/.test(value.cliPath)) return false;
  }
  return true;
};

let activeController: UpdreamIpcController | null = null;

/**
 * Register the five Updream channels. `getMainWindow` is called on every request so a
 * recreated window is accepted and other senders refused.
 */
export function registerUpdreamIpc(
  getMainWindow: () => BrowserWindow | null,
  options: UpdreamIpcOptions = {}
): UpdreamIpcController {
  const registrar = options.ipcMain ?? ipcMain;
  const senderIs = options.senderIs ?? guardSenderIs;
  const userDataPath = options.userDataPath ?? app.getPath('userData');
  const store = options.store ?? createUpdreamConfig(updreamConfigFile(userDataPath), options.configDeps);

  const stateHandler = async (event: IpcMainInvokeEvent, ...args: unknown[]) => {
    if (!senderIs(event, getMainWindow())) return fail<UpdreamState>('FORBIDDEN');
    if (args.length !== 0) return fail<UpdreamState>('INVALID');
    return { ok: true as const, data: await store.state() };
  };

  registrar.handle(UPDREAM_CHANNELS.state, stateHandler);

  registrar.handle(UPDREAM_CHANNELS.set, async (event, ...args) => {
    if (!senderIs(event, getMainWindow())) return fail<UpdreamState>('FORBIDDEN');
    if (args.length !== 1 || !isPatch(args[0])) return fail<UpdreamState>('INVALID');
    return store.set(args[0]);
  });

  registrar.handle(UPDREAM_CHANNELS.setKey, async (event, ...args) => {
    if (!senderIs(event, getMainWindow())) return fail<UpdreamState>('FORBIDDEN');
    if (args.length !== 1) return fail<UpdreamState>('INVALID');
    const key = args[0];
    if (typeof key !== 'string' || key.length > MAX_UPDREAM_KEY_INPUT || /[\r\n]/.test(key)) {
      return fail<UpdreamState>('INVALID');
    }
    return store.setKey(key);
  });

  registrar.handle(UPDREAM_CHANNELS.check, async (event, ...args) => {
    if (!senderIs(event, getMainWindow())) return fail<UpdreamCheck>('FORBIDDEN');
    if (args.length !== 0) return fail<UpdreamCheck>('INVALID');
    return { ok: true as const, data: await store.check() };
  });

  registrar.handle(UPDREAM_CHANNELS.credits, async (event, ...args) => {
    if (!senderIs(event, getMainWindow())) return fail<UpdreamCreditsSnapshot>('FORBIDDEN');
    if (args.length !== 0) return fail<UpdreamCreditsSnapshot>('INVALID');
    const counters: UpdreamCredits | undefined = await store.credits();
    const data: UpdreamCreditsSnapshot = counters
      ? { available: counters.available, frozen: counters.frozen }
      : null;
    return { ok: true as const, data };
  });

  const channels = Object.values(UPDREAM_CHANNELS);
  let disposed = false;
  function dispose(): void {
    if (disposed) return;
    disposed = true;
    for (const channel of channels) registrar.removeHandler?.(channel);
  }

  const controller: UpdreamIpcController = { dispose };
  activeController = controller;
  return controller;
}

/** Called when the main window closes / the app quits (mirrors `destroyVideoGenIpc`). */
export function destroyUpdreamIpc(): void {
  activeController?.dispose();
  activeController = null;
}
