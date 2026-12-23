import { app, ipcMain, shell, type BrowserWindow, type IpcMainInvokeEvent } from 'electron';
import * as electron from 'electron';
import { existsSync } from 'node:fs';
import type { VideoJobView } from '../../shared/videoGen/tool';
import type { VideoGenSettings, VideoVendor } from '../../shared/videoGen/types';
import { senderIs as guardSenderIs } from '../ipcGuard';
import {
  createVideoKeyStore,
  maskKey,
  type VideoGenFs,
  type VideoKeyCrypto,
  type VideoKeyStore,
} from './keyStore';
import type { VideoJobs } from './jobs';
import { createVideoSettingsStore, type VideoSettingsStore } from './settingsStore';

/**
 * IPC surface for video generation settings and API keys.
 *
 * - Channel names are fixed; every handler checks it was called by the main
 *   window, with the exact argument count and strict argument types.
 * - Keys only go in: `status` returns `{ set, masked? }` (last 4 characters),
 *   `setKey` answers with the masked form only, and the key store's
 *   `getForMain` plaintext never leaves the main process.
 * - Results are `{ ok: true, data }` or `{ ok: false, code }`.
 */

export const VIDEO_GEN_CHANNELS = {
  status: 'videoGen:status',
  patch: 'videoGen:patch',
  setKey: 'videoGen:setKey',
  jobs: 'videoGen:jobs',
  showJob: 'videoGen:showJob',
  removeKey: 'videoGen:removeKey',
} as const;

export const MIN_VIDEO_KEY_LENGTH = 8;
export const MAX_VIDEO_KEY_LENGTH = 512;

export type VideoGenIpcCode = 'MISSING' | 'FORBIDDEN' | 'INVALID' | 'UNAVAILABLE' | 'CORRUPT' | 'STORAGE';
export type VideoGenIpcResult<T> = { ok: true; data: T } | { ok: false; code: VideoGenIpcCode };

export interface VideoGenKeyState {
  set: boolean;
  /** Last 4 characters only (`••••0000`); absent when no key is stored. */
  masked?: string;
}

export interface VideoGenStatusData {
  settings: VideoGenSettings;
  keys: Record<VideoVendor, VideoGenKeyState>;
  encryption: 'available' | 'unavailable';
}

export interface VideoGenIpcRegistrar {
  removeHandler?: (channel: string) => void;
  handle(channel: string, listener: (event: IpcMainInvokeEvent, ...args: any[]) => unknown): void;
}

export interface VideoGenIpcOptions {
  /** Defaults to `app.getPath('userData')`. */
  userDataPath?: string;
  /** Defaults to Electron's `safeStorage`; injectable for tests. */
  safeStorage?: VideoKeyCrypto;
  /** Defaults to `node:fs/promises`. */
  fs?: VideoGenFs;
  /** Injectable for tests; by default stores are created from `userDataPath`. */
  keyStore?: VideoKeyStore;
  settingsStore?: VideoSettingsStore;
  senderIs?: (event: IpcMainInvokeEvent, win: BrowserWindow | null) => boolean;
  ipcMain?: VideoGenIpcRegistrar;
  jobs?: () => Pick<VideoJobs, 'list' | 'path'>;
  /** Defaults to Electron's `shell.showItemInFolder`. */
  showItem?: (path: string) => void;
}

export interface VideoGenIpcController {
  dispose(): void;
}

const VENDORS: readonly VideoVendor[] = ['minimax', 'ark'];

const isVendor = (value: unknown): value is VideoVendor => value === 'minimax' || value === 'ark';

const fail = <T>(code: VideoGenIpcCode): VideoGenIpcResult<T> => ({ ok: false, code });

let activeController: VideoGenIpcController | null = null;

/**
 * Register the four video generation channels. `getMainWindow` is called on
 * every request so a recreated window is accepted and other senders refused.
 */
export function registerVideoGenIpc(
  getMainWindow: () => BrowserWindow | null,
  options: VideoGenIpcOptions = {}
): VideoGenIpcController {
  const registrar = options.ipcMain ?? ipcMain;
  const senderIs = options.senderIs ?? guardSenderIs;
  const userDataPath = options.userDataPath ?? app.getPath('userData');
  const keyStore = options.keyStore ?? createVideoKeyStore({ userDataPath, safeStorage: options.safeStorage, fs: options.fs });
  const settingsStore =
    options.settingsStore ?? createVideoSettingsStore({ userDataPath, fs: options.fs });

  const crypto = (): VideoKeyCrypto | undefined => {
    if (options.safeStorage) return options.safeStorage;
    try {
      return (electron as unknown as { safeStorage?: VideoKeyCrypto }).safeStorage;
    } catch {
      return undefined;
    }
  };

  const encryptionAvailable = (): boolean => {
    const safe = crypto();
    if (!safe) return false;
    try {
      return safe.isEncryptionAvailable() === true;
    } catch {
      return false;
    }
  };

  const keyState = async (
    vendor: VideoVendor
  ): Promise<{ ok: true; data: VideoGenKeyState } | { ok: false; code: 'CORRUPT' | 'STORAGE' }> => {
    if (!encryptionAvailable()) return { ok: true, data: { set: false } };
    const stored = await keyStore.getForMain(vendor);
    if (!stored.ok) {
      if (stored.code === 'CORRUPT' || stored.code === 'STORAGE') return { ok: false, code: stored.code };
      return { ok: true, data: { set: false } };
    }
    // The plaintext is only used here to compute the mask; it is never returned.
    return { ok: true, data: stored.data ? { set: true, masked: maskKey(stored.data) } : { set: false } };
  };

  const channels = Object.values(VIDEO_GEN_CHANNELS);

  registrar.handle(VIDEO_GEN_CHANNELS.status, async (event, ...args) => {
    if (!senderIs(event, getMainWindow())) return fail<VideoGenStatusData>('FORBIDDEN');
    if (args.length !== 0) return fail<VideoGenStatusData>('INVALID');
    const settings = await settingsStore.read();
    if (!settings.ok) return settings;
    const keys = {} as Record<VideoVendor, VideoGenKeyState>;
    for (const vendor of VENDORS) {
      const state = await keyState(vendor);
      if (!state.ok) return state;
      keys[vendor] = state.data;
    }
    const encryption = encryptionAvailable() ? 'available' : 'unavailable';
    return { ok: true as const, data: { settings: settings.data, keys, encryption } };
  });

  registrar.handle(VIDEO_GEN_CHANNELS.patch, async (event, ...args) => {
    if (!senderIs(event, getMainWindow())) return fail<VideoGenSettings>('FORBIDDEN');
    if (args.length !== 1) return fail<VideoGenSettings>('INVALID');
    const patch = args[0];
    if (!patch || typeof patch !== 'object' || Array.isArray(patch)) return fail<VideoGenSettings>('INVALID');
    // Keys never belong in settings; the store rejects unknown fields too.
    if (Object.prototype.hasOwnProperty.call(patch, 'apiKey')) return fail<VideoGenSettings>('INVALID');
    return settingsStore.patch(patch);
  });

  registrar.handle(VIDEO_GEN_CHANNELS.setKey, async (event, ...args) => {
    if (!senderIs(event, getMainWindow())) return fail<{ masked: string }>('FORBIDDEN');
    if (args.length !== 2) return fail<{ masked: string }>('INVALID');
    const [vendor, rawKey] = args;
    if (!isVendor(vendor) || typeof rawKey !== 'string') return fail<{ masked: string }>('INVALID');
    const key = rawKey.trim();
    if (
      key.length < MIN_VIDEO_KEY_LENGTH ||
      key.length > MAX_VIDEO_KEY_LENGTH ||
      /[\r\n]/.test(key)
    ) {
      return fail<{ masked: string }>('INVALID');
    }
    const stored = await keyStore.set(vendor, key);
    if (!stored.ok) return stored;
    // Only the masked form leaves the main process.
    return { ok: true as const, data: { masked: stored.data.masked } };
  });

  registrar.handle(VIDEO_GEN_CHANNELS.removeKey, async (event, ...args) => {
    if (!senderIs(event, getMainWindow())) return fail<null>('FORBIDDEN');
    if (args.length !== 1 || !isVendor(args[0])) return fail<null>('INVALID');
    const removed = await keyStore.remove(args[0]);
    if (!removed.ok) return removed;
    return { ok: true as const, data: null };
  });

  registrar.handle(VIDEO_GEN_CHANNELS.jobs, async (event, ...args) => {
    if (!senderIs(event, getMainWindow())) return fail<VideoJobView[]>('FORBIDDEN');
    if (args.length !== 0) return fail<VideoJobView[]>('INVALID');
    return { ok: true as const, data: (await options.jobs?.().list()) ?? [] };
  });

  registrar.handle(VIDEO_GEN_CHANNELS.showJob, async (event, ...args) => {
    if (!senderIs(event, getMainWindow())) return fail<null>('FORBIDDEN');
    if (args.length !== 1 || typeof args[0] !== 'string') return fail<null>('INVALID');
    const path = await options.jobs?.().path(args[0]);
    if (!path || !existsSync(path)) return fail<null>('MISSING');
    (options.showItem ?? ((p) => shell.showItemInFolder(p)))(path);
    return { ok: true as const, data: null };
  });

  let disposed = false;
  function dispose(): void {
    if (disposed) return;
    disposed = true;
    for (const channel of channels) registrar.removeHandler?.(channel);
  }

  const controller: VideoGenIpcController = { dispose };
  activeController = controller;
  return controller;
}

/** Called when the main window closes / the app quits (mirrors `destroyKnowledgeIpc`). */
export function destroyVideoGenIpc(): void {
  activeController?.dispose();
  activeController = null;
}
