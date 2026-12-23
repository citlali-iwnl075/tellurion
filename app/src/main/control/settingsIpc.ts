// IPC for the 电脑操控 settings: only two named calls (control:getSettings / control:patchSettings).
// Both check the real main window, its main frame and the app page with senderIs() before any
// validation or disk access; the pet window, subframes and dead windows are rejected. Disk errors
// never echo file content or paths.
import { app, ipcMain, type BrowserWindow, type IpcMainInvokeEvent } from 'electron';
import { join } from 'node:path';
import { senderIs } from '../ipcGuard';
import { validateControlPatch, type DesktopControlSettings, type SettingsResult } from '../../shared/control/settings';
import {
  CONTROL_SETTINGS_FILE,
  createControlSettingsStore,
  type ControlSettingsStore,
} from './settingsStore';

export const CONTROL_GET_SETTINGS_CHANNEL = 'control:getSettings';
export const CONTROL_PATCH_SETTINGS_CHANNEL = 'control:patchSettings';

export interface RegisterControlSettingsOptions {
  /** Override the settings file path (tests). Defaults to userData/desktop-control.json. */
  filePath?: string;
  /** Main-process internal revoke hook, see ControlSettingsStoreOptions.onRevoke. */
  onRevoke?: () => void;
  /** Called after a successful patch with the confirmed settings (the command bar re-registers its shortcut). */
  onChange?: (settings: DesktopControlSettings) => void;
}

/** app.getPath('userData')/desktop-control.json — computed only in the main process. */
export function controlSettingsPath(): string {
  return join(app.getPath('userData'), CONTROL_SETTINGS_FILE);
}

export function registerControlSettingsIpc(
  mainWindow: () => BrowserWindow | null,
  options: RegisterControlSettingsOptions = {},
): ControlSettingsStore {
  const store = createControlSettingsStore({
    filePath: options.filePath ?? controlSettingsPath(),
    onRevoke: options.onRevoke,
  });

  const handle = (
    channel: string,
    listener: (event: IpcMainInvokeEvent, ...args: unknown[]) => Promise<SettingsResult>,
  ): void => {
    if (typeof ipcMain.removeHandler === 'function') ipcMain.removeHandler(channel);
    ipcMain.handle(channel, listener as (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown);
  };

  handle(CONTROL_GET_SETTINGS_CHANNEL, (event, ...args) => {
    if (!senderIs(event, mainWindow())) return Promise.resolve({ ok: false, code: 'DENIED' });
    if (args.length !== 0) return Promise.resolve({ ok: false, code: 'INVALID' });
    return store.read();
  });

  handle(CONTROL_PATCH_SETTINGS_CHANNEL, (event, ...args) => {
    if (!senderIs(event, mainWindow())) return Promise.resolve({ ok: false, code: 'DENIED' });
    if (args.length !== 1) return Promise.resolve({ ok: false, code: 'INVALID' });
    const patch = validateControlPatch(args[0]);
    if (!patch) return Promise.resolve({ ok: false, code: 'INVALID' });
    return store.patch(patch).then((result) => {
      if (result.ok && options.onChange) options.onChange(result.data);
      return result;
    });
  });

  return store;
}
