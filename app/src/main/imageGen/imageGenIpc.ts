import { app, ipcMain, type BrowserWindow, type IpcMainInvokeEvent } from 'electron';
import * as electron from 'electron';
import type { ImageGenSettings, ImageVendor } from '../../shared/imageGen/types';
import { IMAGE_VENDORS, isImageVendor } from '../../shared/imageGen/config';
import { senderIs as guardSenderIs } from '../ipcGuard';
import {
  createImageKeyStore,
  maskKey,
  type ImageGenFs,
  type ImageKeyCrypto,
  type ImageKeyStore,
} from './keyStore';
import { createImageSettingsStore, type ImageSettingsStore } from './settingsStore';

/**
 * IPC surface for image generation settings and API keys.
 *
 * - Channel names are fixed; every handler checks it was called by the main
 *   window, with the exact argument count and strict argument types.
 * - Keys only go in: `status` returns `{ set, masked? }` (last 4 characters),
 *   `setKey` answers with the masked form only, and the key store's
 *   `getForMain` plaintext never leaves the main process.
 * - Results are `{ ok: true, data }` or `{ ok: false, code }`.
 */

export const IMAGE_GEN_CHANNELS = {
  status: 'imageGen:status',
  patch: 'imageGen:patch',
  setKey: 'imageGen:setKey',
  removeKey: 'imageGen:removeKey',
} as const;

export const MIN_IMAGE_KEY_LENGTH = 8;
export const MAX_IMAGE_KEY_LENGTH = 512;

export type ImageGenIpcCode = 'FORBIDDEN' | 'INVALID' | 'UNAVAILABLE' | 'CORRUPT' | 'STORAGE';
export type ImageGenIpcResult<T> = { ok: true; data: T } | { ok: false; code: ImageGenIpcCode };

export interface ImageGenKeyState {
  set: boolean;
  /** Last 4 characters only (`••••0000`); absent when no key is stored. */
  masked?: string;
}

export interface ImageGenStatusData {
  settings: ImageGenSettings;
  keys: Record<ImageVendor, ImageGenKeyState>;
  encryption: 'available' | 'unavailable';
}

export interface ImageGenIpcRegistrar {
  removeHandler?: (channel: string) => void;
  handle(channel: string, listener: (event: IpcMainInvokeEvent, ...args: any[]) => unknown): void;
}

export interface ImageGenIpcOptions {
  /** Defaults to `app.getPath('userData')`. */
  userDataPath?: string;
  /** Defaults to Electron's `safeStorage`; injectable for tests. */
  safeStorage?: ImageKeyCrypto;
  /** Defaults to `node:fs/promises`. */
  fs?: ImageGenFs;
  /** Injectable for tests; by default stores are created from `userDataPath`. */
  keyStore?: ImageKeyStore;
  settingsStore?: ImageSettingsStore;
  senderIs?: (event: IpcMainInvokeEvent, win: BrowserWindow | null) => boolean;
  ipcMain?: ImageGenIpcRegistrar;
}

export interface ImageGenIpcController {
  dispose(): void;
}

const fail = <T>(code: ImageGenIpcCode): ImageGenIpcResult<T> => ({ ok: false, code });

let activeController: ImageGenIpcController | null = null;

/**
 * Register the four image generation channels. `getMainWindow` is called on
 * every request so a recreated window is accepted and other senders refused.
 */
export function registerImageGenIpc(
  getMainWindow: () => BrowserWindow | null,
  options: ImageGenIpcOptions = {}
): ImageGenIpcController {
  const registrar = options.ipcMain ?? ipcMain;
  const senderIs = options.senderIs ?? guardSenderIs;
  const userDataPath = options.userDataPath ?? app.getPath('userData');
  const keyStore = options.keyStore ?? createImageKeyStore({ userDataPath, safeStorage: options.safeStorage, fs: options.fs });
  const settingsStore =
    options.settingsStore ?? createImageSettingsStore({ userDataPath, fs: options.fs });

  const crypto = (): ImageKeyCrypto | undefined => {
    if (options.safeStorage) return options.safeStorage;
    try {
      return (electron as unknown as { safeStorage?: ImageKeyCrypto }).safeStorage;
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
    vendor: ImageVendor
  ): Promise<{ ok: true; data: ImageGenKeyState } | { ok: false; code: 'CORRUPT' | 'STORAGE' }> => {
    if (!encryptionAvailable()) return { ok: true, data: { set: false } };
    const stored = await keyStore.getForMain(vendor);
    if (!stored.ok) {
      if (stored.code === 'CORRUPT' || stored.code === 'STORAGE') return { ok: false, code: stored.code };
      return { ok: true, data: { set: false } };
    }
    // The plaintext is only used here to compute the mask; it is never returned.
    return { ok: true, data: stored.data ? { set: true, masked: maskKey(stored.data) } : { set: false } };
  };

  const channels = Object.values(IMAGE_GEN_CHANNELS);

  registrar.handle(IMAGE_GEN_CHANNELS.status, async (event, ...args) => {
    if (!senderIs(event, getMainWindow())) return fail<ImageGenStatusData>('FORBIDDEN');
    if (args.length !== 0) return fail<ImageGenStatusData>('INVALID');
    const settings = await settingsStore.read();
    if (!settings.ok) return settings;
    const keys = {} as Record<ImageVendor, ImageGenKeyState>;
    for (const vendor of IMAGE_VENDORS) {
      const state = await keyState(vendor);
      if (!state.ok) return state;
      keys[vendor] = state.data;
    }
    const encryption = encryptionAvailable() ? 'available' : 'unavailable';
    return { ok: true as const, data: { settings: settings.data, keys, encryption } };
  });

  registrar.handle(IMAGE_GEN_CHANNELS.patch, async (event, ...args) => {
    if (!senderIs(event, getMainWindow())) return fail<ImageGenSettings>('FORBIDDEN');
    if (args.length !== 1) return fail<ImageGenSettings>('INVALID');
    const patch = args[0];
    if (!patch || typeof patch !== 'object' || Array.isArray(patch)) return fail<ImageGenSettings>('INVALID');
    // Keys never belong in settings; the store rejects unknown fields too.
    if (Object.prototype.hasOwnProperty.call(patch, 'apiKey')) return fail<ImageGenSettings>('INVALID');
    return settingsStore.patch(patch);
  });

  registrar.handle(IMAGE_GEN_CHANNELS.setKey, async (event, ...args) => {
    if (!senderIs(event, getMainWindow())) return fail<{ masked: string }>('FORBIDDEN');
    if (args.length !== 2) return fail<{ masked: string }>('INVALID');
    const [vendor, rawKey] = args;
    if (!isImageVendor(vendor) || typeof rawKey !== 'string') return fail<{ masked: string }>('INVALID');
    const key = rawKey.trim();
    if (
      key.length < MIN_IMAGE_KEY_LENGTH ||
      key.length > MAX_IMAGE_KEY_LENGTH ||
      /[\r\n]/.test(key)
    ) {
      return fail<{ masked: string }>('INVALID');
    }
    const stored = await keyStore.set(vendor, key);
    if (!stored.ok) return stored;
    // Only the masked form leaves the main process.
    return { ok: true as const, data: { masked: stored.data.masked } };
  });

  registrar.handle(IMAGE_GEN_CHANNELS.removeKey, async (event, ...args) => {
    if (!senderIs(event, getMainWindow())) return fail<null>('FORBIDDEN');
    if (args.length !== 1 || !isImageVendor(args[0])) return fail<null>('INVALID');
    const removed = await keyStore.remove(args[0]);
    if (!removed.ok) return removed;
    return { ok: true as const, data: null };
  });

  let disposed = false;
  function dispose(): void {
    if (disposed) return;
    disposed = true;
    for (const channel of channels) registrar.removeHandler?.(channel);
  }

  const controller: ImageGenIpcController = { dispose };
  activeController = controller;
  return controller;
}

/** Called when the main window closes / the app quits (mirrors `destroyVideoGenIpc`). */
export function destroyImageGenIpc(): void {
  activeController?.dispose();
  activeController = null;
}
