/**
 * S402: IPC for per-partner daily quota limits + today's used percentage.
 *
 *   dailyQuota:read      ()                     → DailyQuotaResult (snapshot: limits / starts / views)
 *   dailyQuota:observe   (readings: Reading[])  → DailyQuotaResult (latest weekly readings → record start points)
 *   dailyQuota:setLimit  (partnerId, limit|null) → DailyQuotaResult
 *
 * Every handler checks the sender with `senderIs` and the exact argument count.
 * Settings + start points live in the main-process store (`dailyQuotaSettings.ts`).
 * The active account per partner (claude/codex) is read from the shared accounts store so a
 * switched account starts a fresh start point and never mixes with the previous account.
 */
import { app, ipcMain, type BrowserWindow, type IpcMainInvokeEvent } from 'electron';
import { senderIs as guardSenderIs } from '../ipcGuard';
import { sharedAccountsStore } from '../accounts/sharedStore';
import { createDailyQuotaStore, type DailyQuotaStore } from './dailyQuotaSettings';
import type { DailyQuotaErrorCode, DailyQuotaResult } from '../../shared/quota/dailyQuota';

export const DAILY_QUOTA_CHANNELS = {
  read: 'dailyQuota:read',
  observe: 'dailyQuota:observe',
  setLimit: 'dailyQuota:setLimit',
} as const;

export interface DailyQuotaIpcOptions {
  userDataPath?: string;
  store?: DailyQuotaStore;
  /** Injectable account identity lookup for tests; defaults to the shared accounts store. */
  accountKeys?: () => Promise<Record<string, string>> | Record<string, string>;
  ipcMain?: Pick<typeof ipcMain, 'handle' | 'removeHandler'>;
  senderIs?: (event: IpcMainInvokeEvent, win: BrowserWindow | null) => boolean;
}

export interface DailyQuotaIpcController {
  dispose(): void;
}

function fail(code: DailyQuotaErrorCode): DailyQuotaResult {
  return { ok: false, code };
}

/** claude / codex active account id → account key; other partners stay on the `'system'` key. */
export async function activeAccountKeys(userDataPath: string): Promise<Record<string, string>> {
  try {
    const result = await sharedAccountsStore(userDataPath).read();
    if (!result.ok) return {};
    const providers = result.data.providers;
    const keys: Record<string, string> = {};
    for (const provider of ['claude', 'codex'] as const) {
      const activeId = providers?.[provider]?.activeId;
      if (typeof activeId === 'string' && activeId) keys[provider] = activeId;
    }
    return keys;
  } catch {
    return {};
  }
}

const sharedStores = new Map<string, DailyQuotaStore>();

/**
 * S402 step 2: one store instance per userData directory, shared by the IPC layer and the
 * hold sync (`dailyQuotaHoldSync.ts`) so a limit/reading change made over IPC is seen by the
 * sync through `store.subscribe` without any extra plumbing.
 */
export function dailyQuotaStoreFor(userDataPath: string): DailyQuotaStore {
  let store = sharedStores.get(userDataPath);
  if (!store) {
    store = createDailyQuotaStore({
      userDataPath,
      accountKeys: () => activeAccountKeys(userDataPath),
    });
    sharedStores.set(userDataPath, store);
  }
  return store;
}

export function registerDailyQuotaIpc(
  getMainWindow: () => BrowserWindow | null,
  options: DailyQuotaIpcOptions = {}
): DailyQuotaIpcController {
  const registrar = options.ipcMain ?? ipcMain;
  const senderIs = options.senderIs ?? guardSenderIs;
  const userDataPath = options.userDataPath ?? app.getPath('userData');
  const store =
    options.store ??
    (options.accountKeys
      ? createDailyQuotaStore({ userDataPath, accountKeys: options.accountKeys })
      : dailyQuotaStoreFor(userDataPath));

  registrar.handle(DAILY_QUOTA_CHANNELS.read, async (event, ...args) => {
    if (!senderIs(event, getMainWindow())) return fail('FORBIDDEN');
    if (args.length !== 0) return fail('INVALID');
    return store.read();
  });

  registrar.handle(DAILY_QUOTA_CHANNELS.observe, async (event, ...args) => {
    if (!senderIs(event, getMainWindow())) return fail('FORBIDDEN');
    if (args.length !== 1) return fail('INVALID');
    return store.observe(args[0]);
  });

  registrar.handle(DAILY_QUOTA_CHANNELS.setLimit, async (event, ...args) => {
    if (!senderIs(event, getMainWindow())) return fail('FORBIDDEN');
    if (args.length !== 2) return fail('INVALID');
    return store.setLimit(args[0], args[1]);
  });

  let disposed = false;
  return {
    dispose() {
      if (disposed) return;
      disposed = true;
      registrar.removeHandler(DAILY_QUOTA_CHANNELS.read);
      registrar.removeHandler(DAILY_QUOTA_CHANNELS.observe);
      registrar.removeHandler(DAILY_QUOTA_CHANNELS.setLimit);
    },
  };
}
