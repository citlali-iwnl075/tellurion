import { app, ipcMain, type BrowserWindow, type IpcMainInvokeEvent } from 'electron';
import { senderIs as guardSenderIs } from '../ipcGuard';
import { createLocalUsage, type LocalUsageOptions, type LocalUsageService } from './usageLocal';
import type { LocalUsageResult } from '../../shared/usageLocal/types';

/**
 * S151 — IPC `usage:local`.
 *
 * Main-process only: the renderer calls with no arguments and gets either
 * `{ ok: true, data: LocalUsageData }` (numbers only, no paths/text) or
 * `{ ok: false, code: 'FORBIDDEN' | 'INVALID' | 'DISPOSED' | 'SCAN_FAILED' }`.
 * The first call kicks a background scan and returns immediately
 * (`data.scanning: true`); later calls return the aggregated result.
 */
export const USAGE_LOCAL_CHANNEL = 'usage:local';

export interface UsageLocalIpcRegistrar {
  handle(channel: string, listener: (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown): void;
  removeHandler?(channel: string): void;
}

export interface UsageLocalIpcOptions {
  service?: LocalUsageService;
  userDataPath?: string;
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
  clock?: () => number;
  dayOf?: (tsMs: number) => string;
  limits?: LocalUsageOptions['limits'];
  logger?: (err: unknown) => void;
  senderIs?: (event: IpcMainInvokeEvent, win: BrowserWindow | null) => boolean;
  ipcMain?: UsageLocalIpcRegistrar;
}

export interface UsageLocalIpcController {
  dispose(): void;
}

let activeController: UsageLocalIpcController | null = null;

export function registerUsageLocalIpc(
  getMainWindow: () => BrowserWindow | null,
  options: UsageLocalIpcOptions = {},
): UsageLocalIpcController {
  activeController?.dispose();

  const registrar = options.ipcMain ?? (ipcMain as unknown as UsageLocalIpcRegistrar);
  const checkSender = options.senderIs ?? guardSenderIs;
  const service =
    options.service ??
    createLocalUsage({
      userDataPath: options.userDataPath ?? app.getPath('userData'),
      env: options.env,
      homeDir: options.homeDir,
      clock: options.clock,
      dayOf: options.dayOf,
      limits: options.limits,
      logger: options.logger,
    });

  let disposed = false;
  const handler = async (event: IpcMainInvokeEvent, ...args: unknown[]): Promise<LocalUsageResult> => {
    if (!checkSender(event, getMainWindow())) return { ok: false, code: 'FORBIDDEN' };
    if (args.length !== 0) return { ok: false, code: 'INVALID' };
    if (disposed) return { ok: false, code: 'DISPOSED' };
    try {
      return await service.snapshot();
    } catch {
      return { ok: false, code: 'SCAN_FAILED' };
    }
  };
  registrar.handle(USAGE_LOCAL_CHANNEL, handler);

  const controller: UsageLocalIpcController = {
    dispose(): void {
      if (disposed) return;
      disposed = true;
      registrar.removeHandler?.(USAGE_LOCAL_CHANNEL);
      service.dispose();
      if (activeController === controller) activeController = null;
    },
  };
  activeController = controller;
  return controller;
}

export function destroyUsageLocalIpc(): void {
  activeController?.dispose();
}
