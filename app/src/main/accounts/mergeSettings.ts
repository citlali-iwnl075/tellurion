/**
 * S344c: 多账号 Claude settings.json 合并（计划第 3 批规则，本档只做纯逻辑、不接线）。
 *
 * 规则（照 S344a 计划）：
 * - 只在用户的 `claudeUserSettings` 开关为 true 时做；false → SKIPPED，不读不写。
 * - 系统默认的「~/.claude/settings.json」顶层非机密键并进账号目录的 settings.json（<root>\claude\<id>\settings.json）。
 * - 账号自己的值优先（同名顶层键保留账号值）；`env` 这类纯物件按键合并（账号已有的键优先，只补缺的）。
 * - 机密键（apiKey/token/secret/password/credential/auth…）一律不搬，含 `env` 里面的同名键。
 * - 只处理 settings.json；`.credentials.json`、`.claude.json` 等一概不碰，凭证留在各自账号目录。
 * - 改之前把账号原来的 settings.json 原样备份成同目录的 `settings.json.bak`（原来没有就不建）。
 * - 坏 JSON（任一边）→ CORRUPT，原样保留、不覆盖、不备份；写档走 temp + renameWithRetry 原子替换。
 */
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { errnoCode, renameWithRetry } from '../fsRetry';
import type { AccountsResult } from '../../shared/accounts/types';

/** 机密键判定：顶层键或 env 内键只要名字像这些就不搬。 */
const SECRET_KEY_PATTERN = /api[-_]?key|token|secret|password|passwd|credential|authorization|auth[-_]?header|cookie|session[-_]?key/i;

export function isSecretSettingsKey(key: string): boolean {
  return SECRET_KEY_PATTERN.test(key);
}

export interface MergeSettingsFs {
  readFile(path: string, encoding: 'utf8'): Promise<string>;
  writeFile(path: string, data: string, options: { encoding: 'utf8'; mode?: number }): Promise<void>;
  rename(from: string, to: string): Promise<void>;
  mkdir(path: string, options: { recursive: true }): Promise<unknown>;
  rm(path: string, options: { force: true }): Promise<unknown>;
}

const defaultFs = {
  readFile,
  writeFile,
  rename,
  mkdir,
  rm,
} as unknown as MergeSettingsFs;

export interface MergeClaudeSettingsOptions {
  /** 系统默认的 ~/.claude/settings.json（用户原本的设定）。 */
  userSettingsPath: string;
  /** 额外账号目录（<root>\claude\<id>）。 */
  accountDir: string;
  /** 用户「带上我的 Claude 设置」开关（claudeUserSettings）；false → 不做任何事。 */
  enabled: boolean;
  fs?: MergeSettingsFs;
  sleep?: (ms: number) => Promise<void>;
}

export type MergeClaudeSettingsStatus = 'SKIPPED' | 'NO_USER_SETTINGS' | 'UNCHANGED' | 'MERGED';

export interface MergeClaudeSettingsData {
  status: MergeClaudeSettingsStatus;
  /** 从系统默认档新增进来的顶层键。 */
  addedKeys: string[];
  /** 账号已有、按缺键补入而改动过的顶层物件键（例如 env）。 */
  mergedKeys: string[];
}

export type MergeClaudeSettingsResult = AccountsResult<MergeClaudeSettingsData>;

type ReadJson =
  | { state: 'missing' }
  | { state: 'corrupt' }
  | { state: 'storage' }
  | { state: 'ok'; value: Record<string, unknown>; raw: string };

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function cloneJson<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

async function readJsonObject(fsImpl: MergeSettingsFs, path: string): Promise<ReadJson> {
  let raw: string;
  try {
    raw = await fsImpl.readFile(path, 'utf8');
  } catch (err) {
    const code = errnoCode(err);
    if (code === 'ENOENT') return { state: 'missing' };
    return { state: 'storage' };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { state: 'corrupt' };
  }
  if (!isPlainObject(parsed)) return { state: 'corrupt' };
  return { state: 'ok', value: parsed, raw };
}

/**
 * 深拷贝并过滤所有层级的机密键；纯物件过滤后若空了就回 undefined（没有东西可搬）。
 */
function copySanitized(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => {
      const copied = copySanitized(item);
      return copied === undefined ? {} : copied;
    });
  }
  if (isPlainObject(value)) {
    const out: Record<string, unknown> = {};
    for (const [key, nested] of Object.entries(value)) {
      if (isSecretSettingsKey(key)) continue;
      const copied = copySanitized(nested);
      if (copied === undefined) continue;
      out[key] = copied;
    }
    return Object.keys(out).length > 0 ? out : undefined;
  }
  return cloneJson(value);
}

function hasOwn(obj: Record<string, unknown>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

/**
 * 把系统默认物件里非机密、账号还没有的键补进账号物件（账号值优先，物件按键一层层补缺）。
 * `changed` 为 false 表示没有任何改动。
 */
function mergeObject(
  userObj: Record<string, unknown>,
  accountObj: Record<string, unknown>,
): { value: Record<string, unknown>; changed: boolean } {
  const out: Record<string, unknown> = { ...accountObj };
  let changed = false;
  for (const [key, userValue] of Object.entries(userObj)) {
    if (isSecretSettingsKey(key)) continue;
    if (!hasOwn(out, key)) {
      const copied = copySanitized(userValue);
      if (copied === undefined) continue;
      out[key] = copied;
      changed = true;
      continue;
    }
    if (isPlainObject(userValue) && isPlainObject(out[key])) {
      const nested = mergeObject(userValue, out[key] as Record<string, unknown>);
      if (nested.changed) {
        out[key] = nested.value;
        changed = true;
      }
    }
  }
  return { value: out, changed };
}

export async function mergeClaudeSettings(options: MergeClaudeSettingsOptions): Promise<MergeClaudeSettingsResult> {
  if (!options || typeof options !== 'object') return { ok: false, code: 'INVALID' };
  const { userSettingsPath, accountDir, enabled } = options;
  if (typeof userSettingsPath !== 'string' || !userSettingsPath.trim()) return { ok: false, code: 'INVALID' };
  if (typeof accountDir !== 'string' || !accountDir.trim()) return { ok: false, code: 'INVALID' };
  if (typeof enabled !== 'boolean') return { ok: false, code: 'INVALID' };

  if (!enabled) return { ok: true, data: { status: 'SKIPPED', addedKeys: [], mergedKeys: [] } };

  const fsImpl: MergeSettingsFs = options.fs ?? defaultFs;

  const user = await readJsonObject(fsImpl, userSettingsPath);
  if (user.state === 'storage') return { ok: false, code: 'STORAGE' };
  if (user.state === 'corrupt') return { ok: false, code: 'CORRUPT' };
  if (user.state === 'missing') return { ok: true, data: { status: 'NO_USER_SETTINGS', addedKeys: [], mergedKeys: [] } };

  const accountPath = join(accountDir, 'settings.json');
  const account = await readJsonObject(fsImpl, accountPath);
  if (account.state === 'storage') return { ok: false, code: 'STORAGE' };
  if (account.state === 'corrupt') return { ok: false, code: 'CORRUPT' };

  const current: Record<string, unknown> = account.state === 'ok' ? account.value : {};
  const next: Record<string, unknown> = { ...current };
  const addedKeys: string[] = [];
  const mergedKeys: string[] = [];
  for (const [key, userValue] of Object.entries(user.value)) {
    if (isSecretSettingsKey(key)) continue;
    if (!hasOwn(next, key)) {
      const copied = copySanitized(userValue);
      if (copied === undefined) continue;
      next[key] = copied;
      addedKeys.push(key);
      continue;
    }
    if (isPlainObject(userValue) && isPlainObject(next[key])) {
      const nested = mergeObject(userValue, next[key] as Record<string, unknown>);
      if (nested.changed) {
        next[key] = nested.value;
        mergedKeys.push(key);
      }
    }
  }

  if (addedKeys.length === 0 && mergedKeys.length === 0) {
    return { ok: true, data: { status: 'UNCHANGED', addedKeys: [], mergedKeys: [] } };
  }

  const tmp = join(accountDir, `.settings-${randomUUID()}.tmp`);
  const backupPath = join(accountDir, 'settings.json.bak');
  try {
    await fsImpl.mkdir(accountDir, { recursive: true });
  } catch {
    return { ok: false, code: 'STORAGE' };
  }
  try {
    await fsImpl.writeFile(tmp, `${JSON.stringify(next, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
    if (account.state === 'ok') {
      await fsImpl.writeFile(backupPath, account.raw, { encoding: 'utf8', mode: 0o600 });
    }
    await renameWithRetry({ rename: (from, to) => fsImpl.rename(from, to) }, tmp, accountPath, {
      sleep: options.sleep,
    });
  } catch {
    try {
      await fsImpl.rm(tmp, { force: true });
    } catch {
      // best effort cleanup of the half-written temp file
    }
    return { ok: false, code: 'STORAGE' };
  }

  return { ok: true, data: { status: 'MERGED', addedKeys, mergedKeys } };
}
