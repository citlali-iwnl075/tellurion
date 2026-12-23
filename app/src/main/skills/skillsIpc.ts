import { app, ipcMain, type BrowserWindow, type IpcMainInvokeEvent } from 'electron';
import { senderIs as guardSenderIs } from '../ipcGuard';
import { getSkillEntry, type SkillCatalogEntry } from './catalog';
import { parseLocalSkillId, type LocalSkillInput } from '../../shared/skills/localSkill';
import {
  createSkillStore,
  type SkillFetch,
  type SkillFs,
  type SkillStore,
  type SkillStoreErrorCode,
  type SkillStoreResult,
} from './skillStore';

/** IPC surface for the skill library (main owns catalogue, URLs and downloads). */
export const SKILLS_CHANNELS = {
  list: 'skills:list',
  install: 'skills:install',
  remove: 'skills:remove',
  /** S194 (#122): save a message as a local custom skill (one argument: { name, description, content }). */
  createLocal: 'skills:createLocal',
} as const;

export type SkillsIpcCode = SkillStoreErrorCode | 'FORBIDDEN' | 'INVALID';
export type SkillsIpcResult<T> = { ok: true; data: T } | { ok: false; code: SkillsIpcCode };

const MAX_SKILL_ID_LENGTH = 64;

export interface SkillsIpcRegistrar {
  handle(channel: string, listener: (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown): void;
}

export interface SkillsIpcOptions {
  userDataPath?: string;
  /** Mostly for tests; production builds the store from `userDataPath`. */
  store?: SkillStore;
  fetch?: SkillFetch;
  fs?: SkillFs;
  catalog?: readonly SkillCatalogEntry[];
  randomName?: () => string;
  now?: () => Date;
  timeoutMs?: number;
  maxFileBytes?: number;
  maxTotalBytes?: number;
  maxFiles?: number;
  senderIs?: (event: IpcMainInvokeEvent, win: BrowserWindow | null) => boolean;
  ipcMain?: SkillsIpcRegistrar;
}

function fail<T>(code: SkillsIpcCode): SkillsIpcResult<T> {
  return { ok: false, code };
}

function isValidArgument(id: unknown): id is string {
  return typeof id === 'string' && id.length > 0 && id.length <= MAX_SKILL_ID_LENGTH;
}

const LOCAL_SKILL_INPUT_KEYS = ['name', 'description', 'content'] as const;

/** Exact shape check only; the store validates name / description / content values and sizes. */
function parseLocalSkillInput(value: unknown): LocalSkillInput | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record);
  if (keys.length !== LOCAL_SKILL_INPUT_KEYS.length) return null;
  if (!LOCAL_SKILL_INPUT_KEYS.every((key) => typeof record[key] === 'string')) return null;
  return {
    name: record.name as string,
    description: record.description as string,
    content: record.content as string,
  };
}

export function registerSkillsIpc(
  getMainWindow: () => BrowserWindow | null,
  options: SkillsIpcOptions = {}
): void {
  const senderIs = options.senderIs ?? guardSenderIs;
  const registrar: SkillsIpcRegistrar = options.ipcMain ?? (ipcMain as unknown as SkillsIpcRegistrar);
  const userDataPath = options.userDataPath ?? app.getPath('userData');
  const store: SkillStore =
    options.store ??
    createSkillStore({
      userDataPath,
      fetch: options.fetch,
      fs: options.fs,
      catalog: options.catalog,
      randomName: options.randomName,
      now: options.now,
      timeoutMs: options.timeoutMs,
      maxFileBytes: options.maxFileBytes,
      maxTotalBytes: options.maxTotalBytes,
      maxFiles: options.maxFiles,
    });

  registrar.handle(SKILLS_CHANNELS.list, (event, ...args) => {
    if (!senderIs(event, getMainWindow())) return fail('FORBIDDEN');
    if (args.length !== 0) return fail('INVALID');
    return store.list();
  });

  registrar.handle(SKILLS_CHANNELS.install, (event, ...args) => {
    if (!senderIs(event, getMainWindow())) return fail('FORBIDDEN');
    if (args.length !== 1 || !isValidArgument(args[0])) return fail('INVALID');
    const id = args[0];
    if (getSkillEntry(id) === null) return fail('UNKNOWN_SKILL');
    return store.install(id) as Promise<SkillStoreResult<unknown>>;
  });

  registrar.handle(SKILLS_CHANNELS.remove, (event, ...args) => {
    if (!senderIs(event, getMainWindow())) return fail('FORBIDDEN');
    if (args.length !== 1 || !isValidArgument(args[0])) return fail('INVALID');
    const id = args[0];
    // S194 (#122): `local:<name>` ids are accepted alongside catalogue ids.
    if (getSkillEntry(id) === null && parseLocalSkillId(id) === null) return fail('UNKNOWN_SKILL');
    return store.remove(id) as Promise<SkillStoreResult<unknown>>;
  });

  registrar.handle(SKILLS_CHANNELS.createLocal, (event, ...args) => {
    if (!senderIs(event, getMainWindow())) return fail('FORBIDDEN');
    if (args.length !== 1) return fail('INVALID');
    const input = parseLocalSkillInput(args[0]);
    if (input === null) return fail('INVALID');
    return store.createLocal(input) as Promise<SkillStoreResult<unknown>>;
  });
}
