/**
 * S198 (#135): main-process store for user-added model ids of the four built-in partners
 * (`<userData>/custom-models/models.json`).
 *
 * The renderer merges these ids into the partner's "默认模型" list; nothing here touches
 * protocol or Rust. Reads are strict about a broken file (`CORRUPT`, never overwritten),
 * writes are serialized and atomic (temp file + `renameWithRetry`).
 */
import { randomUUID } from 'node:crypto';
import { promises as fsPromises } from 'node:fs';
import { join } from 'node:path';
import { errnoCode, renameWithRetry } from './fsRetry';
import {
  emptyCustomModels,
  isCustomModelPartner,
  normalizeCustomModels,
  validateCustomModelList,
  type CustomModels,
  type CustomModelsErrorCode,
  type CustomModelsResult,
} from '../shared/customModels/types';

export const CUSTOM_MODELS_DIR = 'custom-models';
export const CUSTOM_MODELS_FILE = 'models.json';

export interface CustomModelsFs {
  readFile(path: string, encoding: 'utf8'): Promise<string>;
  writeFile(path: string, data: string, options: { encoding: 'utf8'; mode?: number }): Promise<void>;
  mkdir(path: string, options: { recursive: true }): Promise<string | undefined>;
  rm(path: string, options: { force: true }): Promise<void>;
  rename(from: string, to: string): Promise<void>;
}

export interface CustomModelsStoreOptions {
  userDataPath: string;
  /** Defaults to `node:fs/promises`; tests may inject a small fake. */
  fs?: CustomModelsFs;
}

export interface CustomModelsStore {
  /** Absolute path of the models file. */
  readonly file: string;
  /** Read every partner's custom ids (`{ ok: true, data }` / `CORRUPT` / `STORAGE`). */
  get(): Promise<CustomModelsResult<CustomModels>>;
  /** Replace one partner's list after validating every id and the per-partner cap. */
  setPartner(partnerId: unknown, models: unknown): Promise<CustomModelsResult<CustomModels>>;
}

export function customModelsPath(userDataPath: string): string {
  return join(userDataPath, CUSTOM_MODELS_DIR, CUSTOM_MODELS_FILE);
}

interface StoreFile {
  version: 1;
  partners: CustomModels;
}

function parseStoreFile(raw: string): CustomModels | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const partners = (parsed as { partners?: unknown }).partners;
  if (!partners || typeof partners !== 'object' || Array.isArray(partners)) return null;
  // Unknown keys are ignored; bad entries inside a partner list are dropped leniently.
  return normalizeCustomModels(partners);
}

export function createCustomModelsStore(options: CustomModelsStoreOptions): CustomModelsStore {
  if (!options || typeof options.userDataPath !== 'string' || !options.userDataPath.trim()) {
    throw new TypeError('userDataPath is required');
  }
  const fsImpl: CustomModelsFs = options.fs ?? (fsPromises as unknown as CustomModelsFs);
  const dir = join(options.userDataPath, CUSTOM_MODELS_DIR);
  const file = customModelsPath(options.userDataPath);

  // Serialize writes so two quick clicks / windows never race each other.
  let tail: Promise<unknown> = Promise.resolve();
  const enqueue = <T>(task: () => Promise<T>): Promise<T> => {
    const run = tail.then(task, task);
    tail = run.catch(() => undefined);
    return run;
  };

  const load = async (): Promise<CustomModelsResult<CustomModels>> => {
    let raw: string;
    try {
      raw = await fsImpl.readFile(file, 'utf8');
    } catch (err) {
      if (errnoCode(err) === 'ENOENT') return { ok: true, data: emptyCustomModels() };
      return { ok: false, code: 'STORAGE' };
    }
    const data = parseStoreFile(raw);
    if (!data) return { ok: false, code: 'CORRUPT' };
    return { ok: true, data };
  };

  const write = async (data: StoreFile): Promise<boolean> => {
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
    async get() {
      return load();
    },
    setPartner(partnerId, models) {
      if (!isCustomModelPartner(partnerId)) return Promise.resolve({ ok: false as const, code: 'INVALID' as const });
      const clean = validateCustomModelList(models);
      if (!clean.ok) {
        const code: CustomModelsErrorCode = clean.code;
        return Promise.resolve({ ok: false as const, code });
      }
      return enqueue(async () => {
        const current = await load();
        if (!current.ok) return current;
        const next: StoreFile = {
          version: 1,
          partners: { ...current.data, [partnerId]: clean.data },
        };
        if (!(await write(next))) return { ok: false as const, code: 'STORAGE' as const };
        return { ok: true as const, data: next.partners };
      });
    },
  };
}
