/**
 * S415: Codex 续接映射存储（账号 → 键 → 会话记录）。
 *
 * 文件：`<userData>/codex-history/threads.json`
 *   {
 *     "version": 1,
 *     "accounts": {
 *       "<accountId>": {
 *         "<channelId>|<partnerId>|<taskId>": {
 *           "threadId": "019...", "fingerprint": "<64hex>|null",
 *           "boundary": "<64hex>|null", "named": true
 *         }
 *       }
 *     }
 *   }
 *
 * 键：账号、频道、伙伴；③（任务）再加任务编号。只存指纹（角色 + 内容 sha256），不存原文。
 * 写入：临时档 + renameWithRetry；同进程写入排队，避免读改写互相盖掉。
 * 读档坏掉（不是合法 JSON / 结构不对）：把坏档改名搁置（`.corrupt-<时间>-<随机>`）后当空重来；
 * 搁置失败就回 { ok: false }，上层降级成 ①。读写任何错误都不抛出。
 */
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { errnoCode, renameWithRetry } from '../fsRetry';
import {
  CODEX_HISTORY_DIR_NAME,
  CODEX_HISTORY_THREADS_FILE,
  codexHistoryFs,
  type CodexHistoryFs,
} from './settings';

export interface CodexHistoryRecord {
  threadId: string;
  fingerprint: string | null;
  answer?: string;
  boundary: string | null;
  named: boolean;
}

export type CodexHistoryReadResult =
  | { ok: true; record: CodexHistoryRecord | null }
  | { ok: false };

export interface CodexHistoryThreadsStore {
  readonly file: string;
  read(accountId: string, key: string): Promise<CodexHistoryReadResult>;
  /** 写入一条记录；成功回 true，失败回 false（不抛出）。 */
  write(accountId: string, key: string, record: CodexHistoryRecord): Promise<boolean>;
}

export interface CreateCodexHistoryThreadsOptions {
  userDataPath: string;
  fs?: CodexHistoryFs;
  now?: () => number;
  random?: () => string;
}

const THREAD_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const FINGERPRINT_RE = /^[0-9a-f]{64}$/;

function validAccountId(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 200 && !/[\u0000-\u001F\u007F]/.test(value);
}

/** 映射键：频道、伙伴、任务编号（没有就空）用 `|` 连起来，各段 encodeURIComponent 避免撞分隔符。 */
export function codexThreadKey(parts: {
  channelId?: string | null;
  partnerId: string;
  taskId?: string | null;
}): string {
  const enc = (v: string) => encodeURIComponent(v);
  return [enc(parts.channelId ?? ''), enc(parts.partnerId), enc(parts.taskId ?? '')].join('|');
}

function validFingerprint(value: unknown): string | null | undefined {
  if (value === null || value === undefined) return null;
  if (typeof value === 'string' && FINGERPRINT_RE.test(value)) return value;
  return undefined; // 不合法
}

export function validCodexHistoryRecord(value: unknown): CodexHistoryRecord | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const r = value as Record<string, unknown>;
  if (typeof r.threadId !== 'string' || !THREAD_ID_RE.test(r.threadId)) return null;
  const fingerprint = validFingerprint(r.fingerprint);
  if (fingerprint === undefined) return null;
  const boundary = validFingerprint(r.boundary);
  if (boundary === undefined) return null;
  const answer = validFingerprint(r.answer);
  if (answer === undefined) return null;
  return { threadId: r.threadId, fingerprint, boundary, named: r.named === true, ...(answer ? { answer } : {}) };
}

interface StoreData {
  version: 1;
  accounts: Record<string, Record<string, CodexHistoryRecord>>;
}

function emptyData(): StoreData {
  return { version: 1, accounts: {} };
}

function parseStoreData(raw: string): StoreData | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const accounts = (parsed as { accounts?: unknown }).accounts;
  if (!accounts || typeof accounts !== 'object' || Array.isArray(accounts)) return null;
  const data = emptyData();
  for (const [accountId, entries] of Object.entries(accounts as Record<string, unknown>)) {
    if (!validAccountId(accountId)) continue;
    if (!entries || typeof entries !== 'object' || Array.isArray(entries)) continue;
    const clean: Record<string, CodexHistoryRecord> = {};
    for (const [key, entry] of Object.entries(entries as Record<string, unknown>)) {
      if (typeof key !== 'string' || !key) continue;
      const record = validCodexHistoryRecord(entry);
      if (record) clean[key] = record;
    }
    if (Object.keys(clean).length) data.accounts[accountId] = clean;
  }
  return data;
}

export function createCodexHistoryThreadsStore(
  options: CreateCodexHistoryThreadsOptions
): CodexHistoryThreadsStore {
  const fs = options.fs ?? codexHistoryFs;
  const now = options.now ?? Date.now;
  const random = options.random ?? randomUUID;
  const dir = join(options.userDataPath, CODEX_HISTORY_DIR_NAME);
  const file = join(dir, CODEX_HISTORY_THREADS_FILE);
  let queue: Promise<unknown> = Promise.resolve();

  /** 坏档改名搁置；改名成功就当空重来，失败回 false。 */
  const quarantine = async (): Promise<boolean> => {
    const stamp = `${now()}-${random().slice(0, 8)}`;
    try {
      await renameWithRetry(fs, file, `${file}.corrupt-${stamp}`);
      return true;
    } catch (err) {
      // 已经被别的调用移走了：当成功（空档）。
      if (errnoCode(err) === 'ENOENT') return true;
      return false;
    }
  };

  const load = async (): Promise<{ ok: true; data: StoreData } | { ok: false }> => {
    let raw: string;
    try {
      raw = await fs.readFile(file, 'utf8');
    } catch (err) {
      if (errnoCode(err) === 'ENOENT') return { ok: true, data: emptyData() };
      return { ok: false };
    }
    const data = parseStoreData(raw);
    if (data) return { ok: true, data };
    // 坏档：搁置后当空重来。
    const moved = await quarantine();
    if (!moved) return { ok: false };
    return { ok: true, data: emptyData() };
  };

  const serial = <T>(fn: () => Promise<T>): Promise<T> => {
    const next = queue.then(fn, fn);
    queue = next.then(
      () => undefined,
      () => undefined
    );
    return next;
  };

  const readNow = async (accountId: string, key: string): Promise<CodexHistoryReadResult> => {
    if (!validAccountId(accountId) || typeof key !== 'string' || !key) return { ok: false };
    const loaded = await load();
    if (!loaded.ok) return { ok: false };
    const entry = loaded.data.accounts[accountId]?.[key];
    return { ok: true, record: entry ? validCodexHistoryRecord(entry) : null };
  };

  const writeNow = async (
    accountId: string,
    key: string,
    record: CodexHistoryRecord
  ): Promise<boolean> => {
    if (!validAccountId(accountId) || typeof key !== 'string' || !key) return false;
    const clean = validCodexHistoryRecord(record);
    if (!clean) return false;
    const loaded = await load();
    if (!loaded.ok) return false;
    const data = loaded.data;
    if (!data.accounts[accountId]) data.accounts[accountId] = {};
    data.accounts[accountId][key] = clean;
    const tmp = `${file}.tmp-${process.pid}-${now()}-${random().slice(0, 8)}`;
    try {
      await fs.mkdir(dir, { recursive: true });
      await fs.writeFile(tmp, JSON.stringify(data, null, 2), { encoding: 'utf8' });
      await renameWithRetry(fs, tmp, file);
      return true;
    } catch {
      try {
        await fs.rm(tmp, { force: true });
      } catch {
        // 暂存档清不掉不影响结果。
      }
      return false;
    }
  };

  return {
    file,
    read(accountId, key) {
      // 读也排队：避免刚好读到另一个写入的暂存档/改名中间态（虽然改名是原子的，排一下更稳）。
      return serial(() => readNow(accountId, key));
    },
    write(accountId, key, record) {
      return serial(() => writeNow(accountId, key, record));
    },
  };
}
