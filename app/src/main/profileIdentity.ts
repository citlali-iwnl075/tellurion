// S175 (#152 follow-up): the app's display name should read "Tellurion" (it used to fall back to the
// package name "tellurion-app"), but the userData folder must stay pinned to %APPDATA%\tellurion-app.
// Electron derives its default userData path from app.getName(), so setName('Tellurion') alone would move
// userData to %APPDATA%\Tellurion — the old Tellurion fork's folder. Always setName and setPath together,
// before requestSingleInstanceLock()/app.whenReady().
import { isAbsolute, join } from 'node:path';

export const APP_DISPLAY_NAME = 'Tellurion';
export const USER_DATA_FOLDER = 'tellurion-app';

export interface ProfileIdentityApp {
  setName(name: string): void;
  getPath(name: 'appData'): string;
  setPath(name: 'userData', path: string): void;
}

/** An absolute TELLURION_USERDATA wins (dev / tests); otherwise <appData>\tellurion-app. */
export function resolveUserDataDir(appDataPath: string, override?: string): string {
  if (override && isAbsolute(override)) return override;
  return join(appDataPath, USER_DATA_FOLDER);
}

/** Sets the display name and pins userData to tellurion-app in one step; returns the chosen folder. */
export function applyProfileIdentity(
  target: ProfileIdentityApp,
  env: Record<string, string | undefined> = process.env,
): string {
  target.setName(APP_DISPLAY_NAME);
  // A sandbox may have no Windows roaming directory; never resolve it for an explicit profile.
  const override = env['TELLURION_USERDATA'];
  const dir = override && isAbsolute(override) ? override : resolveUserDataDir(target.getPath('appData'));
  target.setPath('userData', dir);
  return dir;
}
