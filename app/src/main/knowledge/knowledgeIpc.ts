import { app, dialog as electronDialog, ipcMain, type BrowserWindow, type IpcMainInvokeEvent } from 'electron';
import type {
  KnowledgeClock,
  KnowledgeFs,
  KnowledgeHit,
  KnowledgeSkipReason,
} from '../../shared/knowledge/types';
import { senderIs as guardSenderIs } from '../ipcGuard';
import {
  createKnowledgeRoots,
  type KnowledgeRootsErrorCode,
  type KnowledgeRootsStore,
} from './rootsStore';
import {
  createSearchClient,
  type SearchClient,
  type SearchClientErrorCode,
  type SearchWorkerHandle,
} from './searchClient';
import {
  listKnowledgeFiles,
  searchKnowledgeFileNames,
  MAX_LIST_LIMIT,
  MAX_RELATIVE_PATH_LENGTH,
  MIN_LIST_LIMIT,
} from './browse';

/**
 * IPC surface for the knowledge library ("資料庫").
 *
 * - Channel names are fixed; every handler checks it was called by the main
 *   window, with the exact argument count and strict argument types.
 * - `knowledge:addRoot` takes no arguments: the main process opens the folder
 *   picker itself, so the renderer can never hand over an arbitrary path.
 * - `knowledge:search` sends the user's roots through the worker-thread
 *   search client (`searchClient.ts`) so indexing never blocks the main process.
 * - `knowledge:searchFiles` matches already-indexed file names (partial,
 *   case-insensitive); `knowledge:listFiles` pages through one root's files
 *   (optionally inside a relative sub-folder that must stay within the root).
 * - Results are `{ ok: true, data }` or `{ ok: false, code }`.
 */

export const KNOWLEDGE_CHANNELS = {
  roots: 'knowledge:roots',
  addRoot: 'knowledge:addRoot',
  removeRoot: 'knowledge:removeRoot',
  search: 'knowledge:search',
  cancelSearch: 'knowledge:cancelSearch',
  searchFiles: 'knowledge:searchFiles',
  listFiles: 'knowledge:listFiles',
} as const;

export const MAX_QUERY_LENGTH = 512;
export const MIN_SEARCH_LIMIT = 1;
export const MAX_SEARCH_LIMIT = 20;
export const MAX_ROOT_ID_LENGTH = 128;

export type KnowledgeIpcCode =
  | KnowledgeRootsErrorCode
  | SearchClientErrorCode
  | 'FORBIDDEN'
  | 'INVALID'
  | 'OUTSIDE_ROOT'
  | 'CANCELLED'
  | 'NO_ROOTS'
  | 'DIALOG_FAILED';

export type KnowledgeIpcResult<T> = { ok: true; data: T } | { ok: false; code: KnowledgeIpcCode };

export interface KnowledgeDialog {
  showOpenDialog(
    win: BrowserWindow | null,
    options: { properties: ['openDirectory'] }
  ): Promise<{ canceled: boolean; filePaths: string[] }>;
}

export interface KnowledgeIpcRegistrar {
  handle(channel: string, listener: (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown): void;
}

export interface KnowledgeIpcOptions {
  /** Electron userData path (default `app.getPath('userData')`). */
  userDataPath?: string;
  /** Mostly for tests; production builds the roots store from `userDataPath`. */
  store?: KnowledgeRootsStore;
  fs?: KnowledgeFs;
  clock?: KnowledgeClock;
  /** Worker factory for the search client; production lazily loads the real `?nodeWorker` entry. */
  createWorker?: () => SearchWorkerHandle;
  /** Per-search timeout in ms (search client default 60 s). */
  timeoutMs?: number;
  /** Folder picker seam for knowledge:addRoot (default electron dialog). */
  dialog?: KnowledgeDialog;
  senderIs?: (event: IpcMainInvokeEvent, win: BrowserWindow | null) => boolean;
  ipcMain?: KnowledgeIpcRegistrar;
}

export interface KnowledgeIpcController {
  /** Terminates the search worker and fails in-flight searches with DISPOSED. */
  dispose(): void;
}

export interface KnowledgeSearchData {
  hits: KnowledgeHit[];
  /** How many files under the roots could not be searched (no text, too large, unreadable, ...). */
  skipped: number;
  /**
   * S426: how many skipped files fell into each reason (only non-zero reasons
   * are present), so the settings screen can say why files were left out
   * (encrypted PDF, damaged PDF, PDF without a text layer, ...).
   */
  skippedReasons: Partial<Record<KnowledgeSkipReason, number>>;
}

function fail<T>(code: KnowledgeIpcCode): KnowledgeIpcResult<T> {
  return { ok: false, code };
}

const defaultDialog: KnowledgeDialog = {
  showOpenDialog: (win, options) =>
    win ? electronDialog.showOpenDialog(win, options) : electronDialog.showOpenDialog(options),
};

function senderKey(event: IpcMainInvokeEvent): number {
  const sender = (event as { sender?: { id?: unknown } } | null)?.sender;
  return typeof sender?.id === 'number' ? sender.id : -1;
}

let activeController: KnowledgeIpcController | null = null;

export function registerKnowledgeIpc(
  getMainWindow: () => BrowserWindow | null,
  options: KnowledgeIpcOptions = {}
): KnowledgeIpcController {
  const senderIs = options.senderIs ?? guardSenderIs;
  const registrar: KnowledgeIpcRegistrar = options.ipcMain ?? (ipcMain as unknown as KnowledgeIpcRegistrar);
  const dialog = options.dialog ?? defaultDialog;
  const userDataPath = options.userDataPath ?? app.getPath('userData');
  const store: KnowledgeRootsStore =
    options.store ?? createKnowledgeRoots({ userDataPath, fs: options.fs, clock: options.clock });

  let disposed = false;
  let client: SearchClient | null = null;
  let realFactory: Promise<() => SearchWorkerHandle> | null = null;
  let seq = 0;
  /** In-flight search ids per main-window webContents id (for cancelSearch). */
  const inFlight = new Map<number, Set<string>>();

  function loadRealFactory(): Promise<() => SearchWorkerHandle> {
    if (!realFactory) {
      realFactory = import('./searchWorkerFactory')
        .then((mod) => mod.createKnowledgeSearchWorker)
        .catch((error: unknown) => {
          realFactory = null;
          throw error;
        });
    }
    return realFactory;
  }

  async function getClient(): Promise<SearchClient | null> {
    if (client) return client;
    let factory = options.createWorker;
    if (!factory) {
      try {
        factory = await loadRealFactory();
      } catch {
        return null;
      }
    }
    if (disposed) return null;
    if (!client) {
      client = createSearchClient({ createWorker: factory, timeoutMs: options.timeoutMs });
    }
    return client;
  }

  function track(sender: number, id: string): void {
    let ids = inFlight.get(sender);
    if (!ids) {
      ids = new Set();
      inFlight.set(sender, ids);
    }
    ids.add(id);
  }

  function untrack(sender: number, id: string): void {
    const ids = inFlight.get(sender);
    if (!ids) return;
    ids.delete(id);
    if (ids.size === 0) inFlight.delete(sender);
  }

  registrar.handle(KNOWLEDGE_CHANNELS.roots, (event, ...args) => {
    if (!senderIs(event, getMainWindow())) return fail('FORBIDDEN');
    if (args.length !== 0) return fail('INVALID');
    return store.list();
  });

  registrar.handle(KNOWLEDGE_CHANNELS.addRoot, async (event, ...args) => {
    if (!senderIs(event, getMainWindow())) return fail('FORBIDDEN');
    if (args.length !== 0) return fail('INVALID');
    let picked: { canceled: boolean; filePaths: string[] };
    try {
      picked = await dialog.showOpenDialog(getMainWindow(), { properties: ['openDirectory'] });
    } catch {
      return fail('DIALOG_FAILED');
    }
    const dir = Array.isArray(picked?.filePaths) ? picked.filePaths[0] : undefined;
    if (!picked || picked.canceled || typeof dir !== 'string' || dir.length === 0) return fail('CANCELLED');
    return store.add(dir);
  });

  registrar.handle(KNOWLEDGE_CHANNELS.removeRoot, (event, ...args) => {
    if (!senderIs(event, getMainWindow())) return fail('FORBIDDEN');
    if (
      args.length !== 1 ||
      typeof args[0] !== 'string' ||
      args[0].length === 0 ||
      args[0].length > MAX_ROOT_ID_LENGTH
    ) {
      return fail('INVALID');
    }
    return store.remove(args[0]);
  });

  registrar.handle(KNOWLEDGE_CHANNELS.search, async (event, ...args) => {
    if (!senderIs(event, getMainWindow())) return fail('FORBIDDEN');
    if (args.length !== 2) return fail('INVALID');
    const [query, limit] = args;
    if (typeof query !== 'string' || query.length < 1 || query.length > MAX_QUERY_LENGTH) return fail('INVALID');
    if (
      typeof limit !== 'number' ||
      !Number.isInteger(limit) ||
      limit < MIN_SEARCH_LIMIT ||
      limit > MAX_SEARCH_LIMIT
    ) {
      return fail('INVALID');
    }
    if (disposed) return fail('DISPOSED');

    const listed = await store.list();
    if (!listed.ok) return listed;
    if (listed.data.length === 0) return fail('NO_ROOTS');
    if (disposed) return fail('DISPOSED');
    const roots = listed.data.map((entry) => ({ pe_id: entry.id, dir: entry.dir }));

    const searchClient = await getClient();
    if (!searchClient) return fail(disposed ? 'DISPOSED' : 'SEARCH_FAILED');

    const id = `knowledge-${++seq}`;
    const sender = senderKey(event);
    track(sender, id);
    try {
      const result = await searchClient.search(
        { roots, query, limit, userDataPath },
        { id }
      );
      if (!result.ok) return { ok: false as const, code: result.code };
      const skippedReasons: Partial<Record<KnowledgeSkipReason, number>> = {};
      for (const file of result.data.skipped ?? []) {
        const reason = file.reason;
        if (typeof reason === 'string') skippedReasons[reason] = (skippedReasons[reason] ?? 0) + 1;
      }
      return {
        ok: true as const,
        data: {
          hits: result.data.hits,
          skipped: result.data.skipped?.length ?? 0,
          skippedReasons,
        },
      };
    } finally {
      untrack(sender, id);
    }
  });

  registrar.handle(KNOWLEDGE_CHANNELS.searchFiles, async (event, ...args) => {
    if (!senderIs(event, getMainWindow())) return fail('FORBIDDEN');
    if (args.length !== 2) return fail('INVALID');
    const [query, limit] = args;
    if (typeof query !== 'string' || query.length < 1 || query.length > MAX_QUERY_LENGTH) return fail('INVALID');
    if (
      typeof limit !== 'number' ||
      !Number.isInteger(limit) ||
      limit < MIN_SEARCH_LIMIT ||
      limit > MAX_SEARCH_LIMIT
    ) {
      return fail('INVALID');
    }
    if (disposed) return fail('DISPOSED');
    const listed = await store.list();
    if (!listed.ok) return listed;
    if (listed.data.length === 0) return fail('NO_ROOTS');
    if (disposed) return fail('DISPOSED');
    return searchKnowledgeFileNames(listed.data, query, limit, { userDataPath, fs: options.fs });
  });

  registrar.handle(KNOWLEDGE_CHANNELS.listFiles, async (event, ...args) => {
    if (!senderIs(event, getMainWindow())) return fail('FORBIDDEN');
    if (args.length !== 4) return fail('INVALID');
    const [rootId, relativePath, offset, limit] = args;
    if (
      typeof rootId !== 'string' ||
      rootId.length === 0 ||
      rootId.length > MAX_ROOT_ID_LENGTH ||
      typeof relativePath !== 'string' ||
      relativePath.length > MAX_RELATIVE_PATH_LENGTH ||
      typeof offset !== 'number' ||
      !Number.isSafeInteger(offset) ||
      offset < 0 ||
      typeof limit !== 'number' ||
      !Number.isInteger(limit) ||
      limit < MIN_LIST_LIMIT ||
      limit > MAX_LIST_LIMIT
    ) {
      return fail('INVALID');
    }
    if (disposed) return fail('DISPOSED');
    const listed = await store.list();
    if (!listed.ok) return listed;
    const root = listed.data.find((entry) => entry.id === rootId);
    if (!root) return fail('NOT_FOUND');
    if (disposed) return fail('DISPOSED');
    return listKnowledgeFiles(root, relativePath, offset, limit, { userDataPath, fs: options.fs });
  });

  registrar.handle(KNOWLEDGE_CHANNELS.cancelSearch, (event, ...args) => {
    if (!senderIs(event, getMainWindow())) return fail('FORBIDDEN');
    if (args.length !== 0) return fail('INVALID');
    if (disposed) return fail('DISPOSED');
    const ids = inFlight.get(senderKey(event));
    let cancelled = false;
    if (ids && client) {
      for (const id of [...ids]) {
        if (client.cancel(id)) cancelled = true;
      }
    }
    return { ok: true, data: { cancelled } };
  });

  function dispose(): void {
    if (disposed) return;
    disposed = true;
    inFlight.clear();
    const running = client;
    client = null;
    running?.dispose();
  }

  const controller: KnowledgeIpcController = { dispose };
  activeController = controller;
  return controller;
}

/** Called when the main window closes / the app quits (mirrors `destroySttIpc`). */
export function destroyKnowledgeIpc(): void {
  activeController?.dispose();
  activeController = null;
}
