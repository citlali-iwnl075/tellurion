// Main-process store for the non-secret image generation settings
// (`<userData>/image-gen/settings.json`). Keys are kept separately in the
// encrypted key store and never accepted here.
import { randomUUID } from 'node:crypto';
import { promises as fsPromises } from 'node:fs';
import { join } from 'node:path';
import { renameWithRetry } from '../fsRetry';
import { DEFAULT_IMAGE_SETTINGS, normalizeImageGenSettings } from '../../shared/imageGen/config';
import type { ImageGenSettings } from '../../shared/imageGen/types';
import { IMAGE_GEN_DIR, IMAGE_SETTINGS_FILE, type ImageGenFs } from './keyStore';

export type SettingsCode = 'INVALID' | 'CORRUPT' | 'STORAGE';
export type SettingsResult = { ok: true; data: ImageGenSettings } | { ok: false; code: SettingsCode };

export interface ImageSettingsStoreOptions {
  userDataPath: string;
  /** Defaults to `node:fs/promises`. */
  fs?: ImageGenFs;
}

export interface ImageSettingsStore {
  /** Read and validate the settings; a missing file means "off". */
  read(): Promise<SettingsResult>;
  /**
   * Merge a validated patch over the stored settings and write them atomically.
   * Allowed fields: `enabled`, `vendor`, `origin`, `model`, `endpoint` (null clears).
   * Turning `enabled` on with an unusable combination returns `INVALID`.
   */
  patch(patch: unknown): Promise<SettingsResult>;
}

const PATCH_KEYS = new Set(['enabled', 'vendor', 'origin', 'model', 'endpoint']);

function validatePatch(input: unknown): Record<string, unknown> | null {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return null;
  const obj = input as Record<string, unknown>;
  for (const [key, value] of Object.entries(obj)) {
    if (!PATCH_KEYS.has(key)) return null;
    if (key === 'enabled') {
      if (typeof value !== 'boolean') return null;
    } else if (key === 'vendor') {
      if (value !== null && value !== 'minimax' && value !== 'ark' && value !== 'openai') return null;
    } else if (value !== null && typeof value !== 'string') {
      return null;
    }
  }
  return obj;
}

export function createImageSettingsStore(options: ImageSettingsStoreOptions): ImageSettingsStore {
  if (!options || typeof options.userDataPath !== 'string' || !options.userDataPath.trim()) {
    throw new TypeError('userDataPath is required');
  }
  const fsImpl: ImageGenFs = options.fs ?? fsPromises;
  const dir = join(options.userDataPath, IMAGE_GEN_DIR);
  const file = join(dir, IMAGE_SETTINGS_FILE);

  let tail: Promise<unknown> = Promise.resolve();
  const enqueue = <T>(task: () => Promise<T>): Promise<T> => {
    const run = tail.then(task, task);
    tail = run.catch(() => undefined);
    return run;
  };

  const load = async (): Promise<SettingsResult> => {
    let raw: string;
    try {
      raw = await fsImpl.readFile(file, 'utf8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException | undefined)?.code === 'ENOENT') {
        return { ok: true, data: { ...DEFAULT_IMAGE_SETTINGS } };
      }
      return { ok: false, code: 'STORAGE' };
    }
    let value: unknown;
    try {
      value = JSON.parse(raw);
    } catch {
      return { ok: false, code: 'CORRUPT' };
    }
    if (!value || typeof value !== 'object' || Array.isArray(value)) return { ok: false, code: 'CORRUPT' };
    return { ok: true, data: normalizeImageGenSettings(value) };
  };

  const write = async (data: ImageGenSettings): Promise<boolean> => {
    const tmp = join(dir, `.${randomUUID()}.tmp`);
    try {
      await fsImpl.mkdir(dir, { recursive: true });
      // Only the known fields are written; no key ever reaches this file.
      const body: ImageGenSettings = { enabled: data.enabled };
      if (data.vendor) body.vendor = data.vendor;
      if (data.model) body.model = data.model;
      if (data.endpoint) body.endpoint = data.endpoint;
      if (data.origin) body.origin = data.origin;
      await fsImpl.writeFile(tmp, JSON.stringify(body, null, 2), { encoding: 'utf8', mode: 0o600 });
      await renameWithRetry(fsImpl, tmp, file);
      return true;
    } catch {
      await fsImpl.rm(tmp, { force: true }).catch(() => undefined);
      return false;
    }
  };

  return {
    read: load,
    patch: (input) => {
      const clean = validatePatch(input);
      if (!clean) return Promise.resolve({ ok: false, code: 'INVALID' });
      return enqueue(async () => {
        const current = await load();
        if (!current.ok) return current;
        const merged: Record<string, unknown> = { ...current.data };
        for (const [key, value] of Object.entries(clean)) {
          if (value === null) delete merged[key];
          else merged[key] = value;
        }
        const next = normalizeImageGenSettings(merged);
        if (clean.enabled === true && !next.enabled) return { ok: false, code: 'INVALID' as const };
        if (!(await write(next))) return { ok: false, code: 'STORAGE' as const };
        return { ok: true, data: next };
      });
    },
  };
}
