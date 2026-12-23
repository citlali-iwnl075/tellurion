/**
 * S415: Codex 会话续接设置存储。
 *
 * 设置按伙伴（伙伴 id）存，每个伙伴只有 `{ mode: 'off' | 'team' | 'task' }`，默认 off。
 * 文件：`<userData>/codex-history/settings.json`
 *   { "version": 1, "partners": { "<partnerId>": { "mode": "task" } } }
 *
 * - 写入先写临时档，再用 renameWithRetry 改名到位（Windows 上 EPERM/EBUSY/EACCES 会重试）。
 * - 文件不存在或坏掉时一律当默认（off），下次 set 会重写一份干净的。
 */
import { promises as fsp } from 'node:fs';
import { join } from 'node:path';
import { renameWithRetry } from '../fsRetry';
import type { CodexHistoryMode } from '../../shared/codexHistory/types';

export type { CodexHistoryMode };

export const CODEX_HISTORY_MODES: readonly CodexHistoryMode[] = ['off', 'team', 'task'];
export const CODEX_HISTORY_DIR_NAME = 'codex-history';
export const CODEX_HISTORY_SETTINGS_FILE = 'settings.json';
export const CODEX_HISTORY_THREADS_FILE = 'threads.json';

/** 只用到的 fs 子集，测试可注入。 */
export interface CodexHistoryFs {
  readFile(path: string, encoding: 'utf8'): Promise<string>;
  writeFile(path: string, data: string, options: { encoding: 'utf8' }): Promise<void>;
  mkdir(path: string, options: { recursive: true }): Promise<string | undefined>;
  rm(path: string, options: { force: true }): Promise<void>;
  rename(from: string, to: string): Promise<void>;
}

export const codexHistoryFs = fsp as unknown as CodexHistoryFs;

export function isCodexHistoryMode(value: unknown): value is CodexHistoryMode {
  return value === 'off' || value === 'team' || value === 'task';
}

/** 伙伴 id：非空、无控制字符、不超过 200 字。 */
export function isCodexHistoryPartnerId(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  if (!trimmed || trimmed !== value || trimmed.length > 200) return false;
  return !/[\u0000-\u001F\u007F]/.test(trimmed);
}

export interface CodexHistorySettingsStore {
  readonly file: string;
  /** 伙伴的设置；缺省或坏档一律 'off'。 */
  get(partnerId: string): Promise<CodexHistoryMode>;
  /** 写入；不合法的 id/mode 回 INVALID，写档失败回 STORAGE（不改内存状态）。 */
  set(
    partnerId: string,
    mode: unknown
  ): Promise<{ ok: true; mode: CodexHistoryMode } | { ok: false; code: 'INVALID' | 'STORAGE' }>;
  /** 所有有记录的伙伴（off 不列）。 */
  all(): Promise<Record<string, CodexHistoryMode>>;
}

export interface CreateCodexHistorySettingsOptions {
  userDataPath: string;
  fs?: CodexHistoryFs;
}

type PartnersMap = Record<string, CodexHistoryMode>;

export function createCodexHistorySettingsStore(
  options: CreateCodexHistorySettingsOptions
): CodexHistorySettingsStore {
  const fs = options.fs ?? codexHistoryFs;
  const dir = join(options.userDataPath, CODEX_HISTORY_DIR_NAME);
  const file = join(dir, CODEX_HISTORY_SETTINGS_FILE);
  let queue: Promise<unknown> = Promise.resolve();

  const readPartners = async (): Promise<PartnersMap> => {
    let raw: string;
    try {
      raw = await fs.readFile(file, 'utf8');
    } catch {
      return {};
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return {};
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const partners = (parsed as { partners?: unknown }).partners;
    if (!partners || typeof partners !== 'object' || Array.isArray(partners)) return {};
    const out: PartnersMap = {};
    for (const [partnerId, entry] of Object.entries(partners as Record<string, unknown>)) {
      if (!isCodexHistoryPartnerId(partnerId)) continue;
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
      const mode = (entry as { mode?: unknown }).mode;
      if (isCodexHistoryMode(mode) && mode !== 'off') out[partnerId] = mode;
    }
    return out;
  };

  const writePartners = async (partners: PartnersMap): Promise<boolean> => {
    const tmp = `${file}.tmp-${process.pid}-${Date.now()}-${Math.floor(Math.random() * 1e9)}`;
    const encoded: Record<string, { mode: CodexHistoryMode }> = {};
    for (const [partnerId, mode] of Object.entries(partners)) encoded[partnerId] = { mode };
    try {
      await fs.mkdir(dir, { recursive: true });
      await fs.writeFile(tmp, JSON.stringify({ version: 1, partners: encoded }, null, 2), { encoding: 'utf8' });
      await renameWithRetry(fs, tmp, file);
      return true;
    } catch {
      try {
        await fs.rm(tmp, { force: true });
      } catch {
        // 清不掉暂存档也无所谓，下次改名会覆盖同名目标（名字带随机数，不会撞）。
      }
      return false;
    }
  };

  const serial = <T>(fn: () => Promise<T>): Promise<T> => {
    const next = queue.then(fn, fn);
    queue = next.then(
      () => undefined,
      () => undefined
    );
    return next;
  };

  return {
    file,
    async get(partnerId) {
      if (!isCodexHistoryPartnerId(partnerId)) return 'off';
      const partners = await readPartners();
      return partners[partnerId] ?? 'off';
    },
    async all() {
      return readPartners();
    },
    set(partnerId, mode) {
      if (!isCodexHistoryPartnerId(partnerId) || !isCodexHistoryMode(mode)) {
        return Promise.resolve({ ok: false as const, code: 'INVALID' as const });
      }
      return serial(async () => {
        const partners = await readPartners();
        if (mode === 'off') delete partners[partnerId];
        else partners[partnerId] = mode;
        const ok = await writePartners(partners);
        if (!ok) return { ok: false as const, code: 'STORAGE' as const };
        return { ok: true as const, mode };
      });
    },
  };
}
