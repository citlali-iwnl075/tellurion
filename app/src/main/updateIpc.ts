import { app, dialog, ipcMain, shell, type BrowserWindow } from 'electron';
import { dirname, join } from 'node:path';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { updateFlow, type Preferences } from './updateFlow';
import { latestRelease, releaseRepository, releaseUrl, stableVersion, updateAgent } from './githubReleases';

export function preferences(path: string): Preferences {
  try {
    const old = JSON.parse(readFileSync(path, 'utf8'));
    // S373 stored a single boolean. In particular, never opt an existing user back in.
    if (typeof old === 'boolean') return { automatic: old };
    return {
      automatic: old?.automatic === true,
      ignoredVersion: stableVersion(old?.ignoredVersion) ?? undefined,
    };
  } catch (error) {
    return { automatic: (error as NodeJS.ErrnoException).code === 'ENOENT' };
  }
}

// electron-updater adds x-user-staging-id by default. This is its dedicated, in-memory
// session, never the main window's session. Replace headers on every hop, including redirects.
export function privateDownload(session: Electron.Session) {
  session.webRequest.onBeforeSendHeaders((_details, done) => {
    done({ requestHeaders: { 'User-Agent': updateAgent, Accept: 'application/octet-stream' } });
  });
}

function prompt(locale: string) {
  if (/^zh-(TW|HK|Hant)/i.test(locale)) return ['新版本已下載。請先儲存工作，再重新啟動 Tellurion。','稍後','重新啟動並更新'];
  if (locale.startsWith('zh')) return ['新版本已下载。请先保存工作，再重启 Tellurion。','稍后','重启更新'];
  if (locale.startsWith('ja')) return ['新しいバージョンをダウンロードしました。作業を保存してから再起動してください。','後で','再起動して更新'];
  return ['Update downloaded. Save your work before restarting Tellurion.','Later','Restart and update'];
}

export function registerUpdates(window: () => BrowserWindow | null) {
  const pref = join(app.getPath('userData'),'update-check.json');
  const desktop = app.isPackaged && process.platform === 'win32';
  const installed = desktop && existsSync(join(dirname(process.execPath), 'Uninstall Tellurion.exe'));
  const repo = desktop ? releaseRepository : null;
  const flow = updateFlow({
    availability: repo ? 'idle' : installed ? 'unconfigured' : 'unsupported',
    preferences: preferences(pref),
    persist: value => writeFileSync(pref, JSON.stringify(value), { mode: 0o600 }),
    latest: () => latestRelease(repo!, app.getVersion()),
    openPage: installed || !repo ? undefined : release => shell.openExternal(releaseUrl(repo, release, 'tag')),
    async engine(release) {
      const { NsisUpdater } = await import('electron-updater');
      const updater = new NsisUpdater();
      updater.logger = null;
      updater.disableWebInstaller = true;
      updater.disableDifferentialDownload = true;
      privateDownload(updater.netSession);
      updater.setFeedURL({
        provider: 'generic', url: releaseUrl(repo!, release, 'download') + '/', useMultipleRangeRequest: false,
      });
      return updater;
    },
    changed(state) {
      const win = window();
      if (win && !win.isDestroyed()) win.webContents.send('updates:changed',state);
    },
    async confirm(version) {
      const win = window();
      if (!win || win.isDestroyed()) return false;
      const [message,later,restart] = prompt(app.getLocale());
      const result = await dialog.showMessageBox(win,{
        type:'question',title:'Tellurion '+version,message,buttons:[later,restart],
        cancelId:0,defaultId:0,noLink:true,
      });
      return result.response===1 && win===window() && !win.isDestroyed();
    },
  });
  for (const action of ['state','setAutomatic','check','download','install','ignore'] as const) {
    ipcMain.handle('updates:'+action,(event,...args:unknown[])=>{
      const win = window();
      if (!win || win.isDestroyed() || event.sender!==win.webContents ||
          !event.senderFrame || event.senderFrame!==win.webContents.mainFrame) return null;
      if (action==='setAutomatic') {
        return args.length===1 && typeof args[0]==='boolean' ? flow.setAutomatic(args[0]) : null;
      }
      if (action === 'ignore') {
        return args.length === 1 && typeof args[0] === 'string' && stableVersion(args[0]) === args[0]
          ? flow.ignore(args[0]) : null;
      }
      return args.length===0 ? flow[action]() : null;
    });
  }
  app.once('before-quit',flow.stop);
}
