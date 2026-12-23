// Electron side of the partner connections: encryption with safeStorage (Windows DPAPI), the
// "pick a program" dialog, and IPC for the MAIN window only. Keys never go back to a renderer.

import { join } from 'node:path';
import { app, dialog, ipcMain, safeStorage, type BrowserWindow, type IpcMainInvokeEvent } from 'electron';
import { senderIs } from './ipcGuard';
import { createProviderStore, PROVIDER_IDS, type ProviderId, type ProviderStore, type ProviderView } from './providerStore';
import type { LocalClient } from '../../../protocol/local.mjs';
import { apiEndpoint, customId, validKey, type CustomId } from '../../../protocol/apiEndpoint.mjs';
import { testConnection } from './partnerApi';
import { createCodexCatalogReader } from './codexCatalog';
import { createSpeedPreferences } from './codexFast';
import { createGeminiCatalogReader, type GeminiCatalogReader } from './geminiCatalog';
import { createClaudeCatalogReader } from './claudeCatalog';
import { createBalanceHistory } from './deepseekBalanceHistory';
import { createBalanceWatcher, setBalanceWatcher } from './deepseekBalanceWatch';

type Result<T> = { ok: true; data: T } | { ok: false; code: string };

let store: ProviderStore | null = null;

// Health polling must never initialize the credential store.
export function currentCliPath(id: 'claude' | 'codex' | 'gemini') {
  return store ? store.providers[id]?.path ?? null : undefined;
}
let currentClaudeReader: ReturnType<typeof createClaudeCatalogReader> | undefined;
export function invalidateCatalog(id: string) {
  if (id === 'claude') currentClaudeReader?.invalidate();
  if (id === 'gemini') currentGeminiReader?.invalidate?.();
}
let currentGeminiReader: GeminiCatalogReader | undefined;
let registry: { client: LocalClient; seq: number; urls: Map<CustomId, string> } | null = null;

export function bindPartnerRegistry(client: LocalClient | null) {
  registry = client && { client, seq: -1, urls: new Map() };
  if (client) void refreshPartnerKeys();
}

/** Only prune on a successful current snapshot. An offline service is not an empty partner list. */
export async function refreshPartnerKeys() {
  const active = registry;
  if (!active) return null;
  try {
    const { items, seq, inactive = [] } = await active.client.request('/v1/partners');
    if (registry !== active || !Number.isSafeInteger(seq) || seq < 0 || !Array.isArray(items)) return null;
    if (seq <= active.seq) return active.urls;
    const urls = new Map<CustomId, string>();
    // Pausing or removing a card keeps its encrypted binding. Only deleting the
    // custom record or changing its endpoint should revoke that key.
    for (const p of [...items, ...inactive.map(entry => entry.partner)]) {
      if (!customId(p.id)) continue;
      if (p.kind !== 'api' || urls.has(p.id)) return null;
      const target = apiEndpoint(p.baseUrl);
      if (!target) return null;
      urls.set(p.id, target.baseUrl);
    }
    providerStore().prunePartnerKeys(new Map(urls));
    // Keep a disabled key on disk, but don't let an old editor use it for a connection test.
    for (const { partner } of inactive) if (customId(partner.id)) urls.delete(partner.id);
    active.seq = seq;
    active.urls = urls;
    return urls;
  } catch {
    return null;
  }
}

async function savedKey(id: CustomId, baseUrl: string) {
  const urls = await refreshPartnerKeys();
  if (!urls || urls !== registry?.urls || urls.get(id) !== baseUrl) return null;
  return providerStore().partnerKey(id, baseUrl);
}

/** Created on first use (safeStorage needs the app to be ready). */
export function providerStore(): ProviderStore {
  store ??= createProviderStore({
    file: join(app.getPath('userData'), 'providers.json'),
    geminiCatalog: async (exe) => currentGeminiReader?.read(exe) ?? null,
    crypto: {
      available: () => safeStorage.isEncryptionAvailable(),
      encrypt: (text) => safeStorage.encryptString(text),
      decrypt: (data) => safeStorage.decryptString(data),
    },
  });
  return store;
}

/** Packaged installs start without model calls. A test profile may never opt a smoke run in. */
export function dispatchEnabled(): boolean {
  if (process.env.TELLURION_SMOKE) return false;
  return app.isPackaged ? providerStore().dispatchAtStartup : process.env.TELLURION_DISPATCH === '1';
}

const isProvider = (v: unknown): v is ProviderId => typeof v === 'string' && (PROVIDER_IDS as string[]).includes(v);

const DEEPSEEK_BALANCE_URL = 'https://api.deepseek.com/user/balance';
const DEEPSEEK_BALANCE_TIMEOUT_MS = 10_000;
const DEEPSEEK_BALANCE_LIMIT = 64 * 1024;
const CURRENCY = /^[A-Z]{3,8}$/;
const TOTAL = /^\d+(\.\d+)?$/;

export interface DeepseekBalance {
  available: boolean;
  balances: Array<{ currency: string; total: string }>;
}

// Only a successful manual desktop check may populate this in-memory value.
let balanceEpoch = 0;
let checkedBalance: { text: string; checkedAt: number } | undefined;
export function cachedDeepseekBalance() {
  return checkedBalance && { ...checkedBalance };
}

async function readLimitedText(res: Response, limit: number): Promise<string | null> {
  const reader = res.body?.getReader();
  if (!reader) {
    const text = await res.text();
    return Buffer.byteLength(text) > limit ? null : text;
  }
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!value) continue;
    total += value.byteLength;
    if (total > limit) {
      await reader.cancel().catch(() => {});
      return null;
    }
    chunks.push(value);
  }
  return new TextDecoder().decode(Buffer.concat(chunks));
}

/** Only is_available and balance_infos[].currency / total_balance survive; anything else is dropped. */
export function parseDeepseekBalance(raw: unknown): DeepseekBalance | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const o = raw as Record<string, unknown>;
  if (typeof o.is_available !== 'boolean' || !Array.isArray(o.balance_infos)) return null;
  const balances: DeepseekBalance['balances'] = [];
  for (const item of o.balance_infos) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return null;
    const e = item as Record<string, unknown>;
    if (typeof e.currency !== 'string' || !CURRENCY.test(e.currency)) return null;
    if (typeof e.total_balance !== 'string' || !TOTAL.test(e.total_balance)) return null;
    balances.push({ currency: e.currency, total: e.total_balance });
  }
  return { available: o.is_available, balances };
}

export async function fetchDeepseekBalance(key: string, fetchImpl: typeof fetch): Promise<Result<DeepseekBalance>> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), DEEPSEEK_BALANCE_TIMEOUT_MS);
  try {
    const res = await fetchImpl(DEEPSEEK_BALANCE_URL, {
      method: 'GET',
      redirect: 'error',
      credentials: 'omit',
      headers: { Authorization: `Bearer ${key}`, Accept: 'application/json' },
      signal: controller.signal,
    });
    if (res.status === 401) return { ok: false, code: 'UNAUTHORIZED' };
    if (!res.ok) return { ok: false, code: 'FAILED' };
    const text = await readLimitedText(res, DEEPSEEK_BALANCE_LIMIT);
    if (text === null) return { ok: false, code: 'BAD_RESPONSE' };
    let raw: unknown;
    try {
      raw = JSON.parse(text);
    } catch {
      return { ok: false, code: 'BAD_RESPONSE' };
    }
    const data = parseDeepseekBalance(raw);
    return data ? { ok: true, data } : { ok: false, code: 'BAD_RESPONSE' };
  } catch {
    return { ok: false, code: 'NETWORK' };
  } finally {
    clearTimeout(timer);
  }
}

export function registerProviderIpc(
  getMain: () => BrowserWindow | null,
  options: {
    fetchImpl?: typeof fetch;
    codexDir?: string;
    geminiExe?: () => string | null;
    geminiRun?: (exe: string) => Promise<string | null>;
    claudeExe?: () => string | null;
    claudeRun?: (exe: string) => Promise<unknown>;
  } = {},
) {
  const fetchImpl: typeof fetch = options.fetchImpl ?? ((input, init) => fetch(input, init));
  const guard = <T>(e: IpcMainInvokeEvent, run: () => T) =>
    senderIs(e, getMain()) ? run() : { ok: false, code: 'FORBIDDEN' };
  // S401: DeepSeek 余额快照存在 userData 下独立 JSON（只有时间、币种、余额，金钥不进来）。
  // 每天一次 + DeepSeek 伙伴每做完一轮后一次，两次之间至少隔 10 分钟。
  const balanceHistory = createBalanceHistory({ file: join(app.getPath('userData'), 'deepseek-balance.json') });
  const balanceWatcher = createBalanceWatcher({
    history: balanceHistory,
    apiKey: () => providerStore().apiKey('deepseek'),
    fetchBalance: (key) => fetchDeepseekBalance(key, fetchImpl),
  });
  setBalanceWatcher(balanceWatcher);
  balanceWatcher.start();
  // Codex CLI model cache (S145): read-only, mtime-cached; null -> renderer keeps its table.
  const codexCatalog = createCodexCatalogReader(options.codexDir ? { dir: options.codexDir } : {});
  // Antigravity CLI model families (S308): the CLI's read-only `agy models` listing, cached in
  // memory; null -> renderer keeps its hand-written Gemini table.
  const geminiCatalog = createGeminiCatalogReader({
    exe: options.geminiExe ?? (() => process.env.TELLURION_SMOKE ? null : providerStore().providers.gemini?.path ?? null),
    ...(options.geminiRun ? { run: options.geminiRun } : {}),
  });
  currentGeminiReader = geminiCatalog;
  // Separate read-only query. A slow listing must not delay the settings page, keys or Codex.
  ipcMain.handle('providers:geminiCatalog', (e, ...args: unknown[]) =>
    guard(e, async () => {
      if (args.length) return { ok: false, code: 'INVALID' };
      const session = registry;
      // A catalog lookup launches an external CLI. Do not start one on behalf of a paused,
      // removed or unreachable partner, even for an otherwise empty installation.
      if (!session && !options.geminiExe) return { ok: true, data: null };
      if (session) {
        const page = await session.client.request('/v1/partners').catch(() => null);
        if (session !== registry || !page?.items?.some((p) => p.id === 'gemini')) return { ok: true, data: null };
      }
      const data = await geminiCatalog.read();
      return { ok: true, data: session === registry ? data : null };
    }),
  );
  // S378: display names ("Opus 5.6") from Claude Code's handshake. Same rule as above: no CLI is
  // started for a paused, removed or unreachable partner.
  const claudeCatalog = createClaudeCatalogReader({
    exe: options.claudeExe ?? (() => process.env.TELLURION_SMOKE ? null : providerStore().providers.claude?.path ?? null),
    ...(options.claudeRun ? { run: options.claudeRun } : {}),
  });
  currentClaudeReader = claudeCatalog;
  ipcMain.handle('providers:claudeCatalog', (e, ...args: unknown[]) =>
    guard(e, async () => {
      if (args.length) return { ok: false, code: 'INVALID' };
      const session = registry;
      if (!session && !options.claudeExe) return { ok: true, data: null };
      if (session) {
        const page = await session.client.request('/v1/partners').catch(() => null);
        if (session !== registry || !page?.items?.some((p) => p.id === 'claude')) return { ok: true, data: null };
      }
      return { ok: true, data: await claudeCatalog.read() };
    }),
  );
  // Shown only if the installed CLI explicitly reports a trust failure.
  const agyWork = join(app.getPath('userData'), 'local', 'agy-work');
  type View = Omit<ProviderView, 'id'> & { id: ProviderId | CustomId; workDir?: string };
  const views = async (): Promise<Result<View[]>> => {
    const urls = await refreshPartnerKeys();
    const current = providerStore();
    const data: View[] = current.views().map((v) => (v.id === 'gemini' ? { ...v, workDir: agyWork } : v));
    if (urls && urls === registry?.urls) {
      for (const [id, url] of urls) {
        data.push({ id, kind: 'api', path: null, source: null, billing: 'api', hasKey: !!current.partnerKey(id, url) });
      }
    }
    return { ok: true, data };
  };

  const dispatchState = () => ({
    ok: true as const,
    data: app.isPackaged ? { active: dispatchEnabled(), next: providerStore().dispatchNextStart() } : null,
  });
  const speed = createSpeedPreferences(codexCatalog, providerStore);
  ipcMain.handle('providers:codexFast', (e, ...args: unknown[]) => guard(e, () => speed.read(args)));
  ipcMain.handle('providers:setCodexFast', (e, ...args: unknown[]) => guard(e, () => speed.write(args)));
  ipcMain.handle('providers:dispatchState', (e, ...args: unknown[]) =>
    guard(e, () => args.length === 0 ? dispatchState() : { ok: false, code: 'INVALID' }),
  );
  ipcMain.handle('providers:setDispatchNextStart', (e, ...args: unknown[]) =>
    guard(e, () => {
      if (!app.isPackaged || process.env.TELLURION_SMOKE) return { ok: false, code: 'FORBIDDEN' };
      if (args.length !== 1 || typeof args[0] !== 'boolean') return { ok: false, code: 'INVALID' };
      return providerStore().setDispatchNextStart(args[0]) ? dispatchState() : { ok: false, code: 'STORAGE' };
    }),
  );

  ipcMain.handle('providers:state', (e) =>
    guard(e, async () => {
      const state = await views();
      if (!state.ok) return state;
      return { ...state, codexCatalog: await codexCatalog.read(), geminiCatalog: geminiCatalog.peek() };
    }),
  );

  ipcMain.handle('providers:setPartnerKey', (e, id: unknown, baseUrl: unknown, key: unknown) =>
    guard(e, async () => {
      if (!customId(id) || (key !== null && !validKey(key))) return { ok: false, code: 'INVALID' };
      const target = apiEndpoint(baseUrl);
      if (!target) return { ok: false, code: 'BAD_URL' };
      const urls = await refreshPartnerKeys();
      if (!urls || urls !== registry?.urls || !urls.has(id)) return { ok: false, code: 'INVALID' };
      if (urls.get(id) !== target.baseUrl) return { ok: false, code: 'BAD_URL' };
      const code = providerStore().setPartnerKey(id, target.baseUrl, key);
      return code ? { ok: false, code } : { ok: true };
    }),
  );

  ipcMain.handle('providers:testConnection', (e, req: unknown) =>
    guard(e, () => testConnection(req, savedKey, fetchImpl, dispatchEnabled())),
  );

  ipcMain.handle('providers:pickPath', (e, id: unknown) =>
    guard(e, async () => {
      if (!isProvider(id) || id === 'deepseek') return { ok: false, code: 'INVALID' };
      const win = getMain();
      const options = {
        properties: ['openFile' as const],
        filters: [{ name: 'Programs', extensions: process.platform !== 'win32' ? ['*'] :
          id === 'gemini' ? ['exe'] : ['exe', 'cmd', 'js', 'mjs', 'cjs'] }],
      };
      const picked = win ? await dialog.showOpenDialog(win, options) : await dialog.showOpenDialog(options);
      if (picked.canceled || !picked.filePaths[0]) return { ok: false, code: 'CANCELED' };
      if (!providerStore().setPath(id, picked.filePaths[0])) return { ok: false, code: 'UNUSABLE' };
      return views();
    }),
  );

  ipcMain.handle('providers:clearPath', (e, id: unknown) =>
    guard(e, () => (isProvider(id) && providerStore().setPath(id, null) ? views() : { ok: false, code: 'INVALID' })),
  );

  ipcMain.handle('providers:setKey', (e, key: unknown) =>
    guard(e, () => {
      if (key !== null && typeof key !== 'string') return { ok: false, code: 'INVALID' };
      if (key !== null && !safeStorage.isEncryptionAvailable()) return { ok: false, code: 'NO_ENCRYPTION' };
      // S401: 换了 DeepSeek 金钥可能是另一个账号 —— 金钥换成不同的值或被删掉就清空余额快照重新起算；
      // 重存同一把金钥不清。只在内存里比旧值，金钥（和任何杂凑）都不写进快照档。
      const previousKey = providerStore().apiKey('deepseek');
      if (!providerStore().setApiKey('deepseek', key)) return { ok: false, code: 'INVALID' };
      if (previousKey !== key) void balanceHistory.clear();
      balanceEpoch++;
      checkedBalance = undefined;
      return views();
    }),
  );

  ipcMain.handle('providers:setDefaults', (e, map: unknown) =>
    guard(e, () => {
      if (!map || typeof map !== 'object' || Array.isArray(map)) return { ok: false, code: 'INVALID' };
      return providerStore().setDefaults(map as Parameters<ProviderStore['setDefaults']>[0]) ? { ok: true, data: true } : { ok: false, code: 'INVALID' };
    }),
  );

  ipcMain.handle('providers:deepseekBalance', (e) =>
    guard(e, async () => {
      const epoch = ++balanceEpoch;
      checkedBalance = undefined;
      const key = providerStore().apiKey('deepseek');
      if (!key) return { ok: false, code: 'NO_KEY' };
      const result = await fetchDeepseekBalance(key, fetchImpl);
      // 读余额途中金钥被换掉（或删掉）：可能已经是另一个账号，这笔读数丢掉不记。
      if (result.ok && providerStore().apiKey('deepseek') === key) void balanceHistory.record(result.data.balances);
      if (result.ok && epoch === balanceEpoch) {
        const text = result.data.balances.filter(b => b.currency === 'CNY' || b.currency === 'USD')
          .map(b => (b.currency === 'CNY' ? '¥' : 'US$') + b.total).join(' · ');
        if (text && text.length <= 96) checkedBalance = { text, checkedAt: Date.now() };
      }
      return result;
    }),
  );

  // S401: 余额快照（只有时间、币种、余额），给设置页的 DeepSeek 余额对账用。
  ipcMain.handle('providers:balanceHistory', (e) =>
    guard(e, async () => {
      const data = await balanceHistory.read();
      return { ok: true, data };
    }),
  );
}
