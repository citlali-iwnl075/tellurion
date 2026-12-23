/**
 * S147: IPC for the app-wide workspace root ("工作目录") and the folder picker.
 *
 * Channels (main window only; every handler checks senderIs):
 *  - `workspace:info`       0 args -> Result<WorkspaceRootInfo>
 *  - `workspace:pickFolder` 0 args -> Result<string | null>   (null = dialog cancelled)
 *  - `workspace:pickTeamFolder` (teamId | null, extra: boolean) -> Result<string | null>
 *  - `workspace:setRoot`    (dir: string | null) -> Result<WorkspaceRootInfo>
 *                           null resets to the built-in default root.
 *
 * Result is the same shape as svc:* handlers: `{ok:true, data}` or `{ok:false, code}`
 * with code in FORBIDDEN | INVALID | INVALID_DIR | NOT_FOUND | NOT_DIR | SYSTEM_DIR |
 * NOT_WRITABLE | STORAGE | ERROR.
 *
 * Team workspace changes go through `svc:setTeamWorkspace(teamId, requestId, dir|null, mode)`
 * and new teams through `svc:createTeam({..., workspaceDir?, filePolicy?})` in service.ts.
 */
import { dialog, ipcMain } from 'electron';
import type { BrowserWindow } from 'electron';
import { senderIs } from './ipcGuard';
import { mainWorkspace } from './service';
import { pinnedDirectory, rememberTeamPick } from './workspaceGrants';
import { currentUiLocale } from './notify/runNotify';
import type { NotifyLocale } from '../shared/notify/settings';

export interface WorkspaceDialogTitles {
  folder: string;
  extraFolder: string;
  teamFolder: string;
}

const WORKSPACE_TITLES: Record<NotifyLocale, WorkspaceDialogTitles> = {
  'zh-CN': { folder: '选择工作文件夹', extraFolder: '选择额外允许的文件夹', teamFolder: '选择团队工作文件夹' },
  'zh-TW': { folder: '選擇工作資料夾', extraFolder: '選擇額外允許的資料夾', teamFolder: '選擇團隊工作資料夾' },
  en: { folder: 'Choose workspace folder', extraFolder: 'Choose an additional allowed folder', teamFolder: 'Choose team workspace folder' },
  ja: { folder: '作業フォルダーを選択', extraFolder: '追加で許可するフォルダーを選択', teamFolder: 'チームの作業フォルダーを選択' },
};

/**
 * Native dialog titles follow the UI language the renderer last reported (`notify:setLocale`);
 * when the main process has not received a language yet, English is used.
 */
export function workspaceDialogTitles(locale: NotifyLocale | null = currentUiLocale()): WorkspaceDialogTitles {
  return WORKSPACE_TITLES[locale ?? 'en'];
}

export function registerWorkspaceIpc(getMain: () => BrowserWindow | null): void {
  ipcMain.handle('workspace:info', (e) => {
    if (!senderIs(e, getMain())) return { ok: false, code: 'FORBIDDEN' };
    try {
      return { ok: true, data: mainWorkspace().info() };
    } catch {
      return { ok: false, code: 'ERROR' };
    }
  });
  ipcMain.handle('workspace:pickFolder', async (e) => {
    const win = getMain();
    if (!senderIs(e, win) || !win) return { ok: false, code: 'FORBIDDEN' };
    try {
      const picked = await dialog.showOpenDialog(win, {
        title: workspaceDialogTitles().folder,
        properties: ['openDirectory', 'createDirectory'],
      });
      if (picked.canceled || picked.filePaths.length === 0) return { ok: true, data: null };
      return { ok: true, data: picked.filePaths[0] };
    } catch {
      return { ok: false, code: 'ERROR' };
    }
  });
  ipcMain.handle('workspace:pickTeamFolder', async (e, team: unknown, extra: unknown) => {
    const win = getMain();
    if (!senderIs(e, win) || !win) return { ok: false, code: 'FORBIDDEN' };
    if ((team !== null && (typeof team !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(team))) ||
        typeof extra !== 'boolean') return { ok: false, code: 'INVALID' };
    try {
      const titles = workspaceDialogTitles();
      const picked = await dialog.showOpenDialog(win, {
        title: extra ? titles.extraFolder : titles.teamFolder,
        properties: ['openDirectory', 'createDirectory'],
      });
      if (picked.canceled || !picked.filePaths.length) return { ok: true, data: null };
      if (!senderIs(e, getMain())) return { ok: false, code: 'FORBIDDEN' };
      const checked = pinnedDirectory(mainWorkspace(), picked.filePaths[0]);
      if (!checked.ok) return checked;
      rememberTeamPick(e.sender, team, extra, checked.path);
      return { ok: true, data: checked.path };
    } catch {
      return { ok: false, code: 'ERROR' };
    }
  });
  ipcMain.handle('workspace:setRoot', (e, dir: unknown) => {
    if (!senderIs(e, getMain())) return { ok: false, code: 'FORBIDDEN' };
    if (dir !== null && typeof dir !== 'string') return { ok: false, code: 'INVALID' };
    try {
      const res = mainWorkspace().setRoot(dir);
      return res.ok ? { ok: true, data: res.info } : { ok: false, code: res.code };
    } catch {
      return { ok: false, code: 'STORAGE' };
    }
  });
}
