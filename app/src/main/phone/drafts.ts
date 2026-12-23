import { ipcMain, type BrowserWindow } from 'electron';
import { validDrafts, type DraftAct, type DraftsPublished, type PhoneDraft } from '../../shared/phone/drafts';
import { senderIs } from '../ipcGuard';

/** What a phone request may do with the draft box, which lives in the main window. */
export type Drafting = {
  /** Undefined while the window is not there to hold or send anything. */
  list(channelId: string): PhoneDraft[] | undefined;
  /** names: "@name" of the recipients, empty for everyone. False when the draft is gone or being sent. */
  run(channelId: string, act: DraftAct, names: string[]): Promise<boolean>;
};

const WAIT = 5000;

export function draftBoxLink(getMain: () => BrowserWindow | null): Drafting {
  let page: Electron.WebContents | null = null;
  let all: DraftsPublished = {};
  let next = 0;
  const asked = new Map<number, (ok: boolean) => void>();
  const window = () => {
    const win = getMain();
    return win && !win.isDestroyed() && win.webContents === page ? win : null;
  };
  ipcMain.handle('box:publish', (event, input: unknown) => {
    const win = getMain();
    if (!win || !senderIs(event, win) || !input || typeof input !== 'object' || Array.isArray(input)) return;
    // One team's bad list must not hide the others.
    const entries = Object.entries(input as DraftsPublished).filter(([, list]) => validDrafts(list));
    page = win.webContents;
    all = Object.assign(Object.create(null), Object.fromEntries(entries)) as DraftsPublished;
  });
  ipcMain.handle('box:answer', (event, n: unknown, ok: unknown) => {
    if (senderIs(event, getMain()) && typeof n === 'number') asked.get(n)?.(ok === true);
  });
  return {
    list: (channelId) => (window() ? all[channelId] ?? [] : undefined),
    run: (channelId, act, names) => new Promise((resolve, reject) => {
      const win = window();
      if (!win) return reject(Error('OFFLINE'));
      const n = ++next;
      const timer = setTimeout(() => { asked.delete(n); reject(Error('TIMEOUT')); }, WAIT);
      asked.set(n, (ok) => { clearTimeout(timer); asked.delete(n); resolve(ok); });
      win.webContents.send('box:ask', { n, channelId, act, names });
    }),
  };
}
