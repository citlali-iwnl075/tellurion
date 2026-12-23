/**
 * S348: main-process IPC for the team sidebar「系统资源」panel.
 *
 * Channels `systemResources:read` and `systemResources:details` (0 args). Same sender guard + strict
 * argument checks as aboutMeIpc.ts. Sampling never throws out of the handler:
 * a failing sampler answers `{ ok: false, code: 'UNAVAILABLE' }` and the renderer
 * keeps showing「—」.
 */
import { ipcMain, type BrowserWindow, type IpcMainInvokeEvent } from 'electron';
import { senderIs as guardSenderIs } from './ipcGuard';
import { readSystemResourceDetails } from './systemResourceDetails';
import { createSystemResourceSampler, type SystemResourceSampler } from './systemResources';

export const SYSTEM_RESOURCES_CHANNELS = {
  read: 'systemResources:read',
  details: 'systemResources:details',
} as const;

export interface SystemResourcesIpcOptions {
  ipcMain?: Pick<typeof ipcMain, 'handle' | 'removeHandler'>;
  senderIs?: (event: IpcMainInvokeEvent, mainWindow: BrowserWindow | null) => boolean;
  /** Defaults to createSystemResourceSampler() (os + nvidia-smi + statfs). */
  sampler?: Pick<SystemResourceSampler, 'read'>;
  details?: typeof readSystemResourceDetails;
}

export interface SystemResourcesIpcController {
  dispose(): void;
}

export function registerSystemResourcesIpc(
  getMainWindow: () => BrowserWindow | null,
  options: SystemResourcesIpcOptions = {}
): SystemResourcesIpcController {
  const registrar = options.ipcMain ?? ipcMain;
  const senderIs = options.senderIs ?? guardSenderIs;
  const sampler = options.sampler ?? createSystemResourceSampler();

  registrar.handle(SYSTEM_RESOURCES_CHANNELS.read, async (event, ...args) => {
    if (!senderIs(event, getMainWindow())) return { ok: false, code: 'FORBIDDEN' };
    if (args.length !== 0) return { ok: false, code: 'INVALID' };
    try {
      const data = await sampler.read();
      return { ok: true, data };
    } catch {
      return { ok: false, code: 'UNAVAILABLE' };
    }
  });

  const details = options.details ?? readSystemResourceDetails;
  registrar.handle(SYSTEM_RESOURCES_CHANNELS.details, async (event, ...args) => {
    if (!senderIs(event, getMainWindow())) return { ok: false, code: 'FORBIDDEN' };
    if (args.length !== 0) return { ok: false, code: 'INVALID' };
    const data = await details().catch(() => null);
    return data ? { ok: true, data } : { ok: false, code: 'UNAVAILABLE' };
  });

  let disposed = false;
  return {
    dispose(): void {
      if (disposed) return;
      disposed = true;
      registrar.removeHandler(SYSTEM_RESOURCES_CHANNELS.read);
      registrar.removeHandler(SYSTEM_RESOURCES_CHANNELS.details);
    },
  };
}
