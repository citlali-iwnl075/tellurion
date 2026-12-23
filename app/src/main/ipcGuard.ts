// Every IPC handler checks who is asking: the exact window, its main frame (not an iframe), and
// that the frame shows our own page. https://www.electronjs.org/docs/latest/tutorial/security#17-validate-the-sender-of-all-ipc-messages

import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { app, type BrowserWindow, type IpcMainEvent, type IpcMainInvokeEvent } from 'electron';

function isAppPage(url: string): boolean {
  const devUrl = process.env['ELECTRON_RENDERER_URL'];
  if (!app.isPackaged && devUrl) {
    try {
      return new URL(url).origin === new URL(devUrl).origin;
    } catch {
      return false;
    }
  }
  const page = pathToFileURL(join(__dirname, '../renderer/index.html')).href;
  // Same file; query (?window=pet) and hash are allowed.
  return url === page || url.startsWith(`${page}?`) || url.startsWith(`${page}#`);
}

export function senderIs(event: IpcMainEvent | IpcMainInvokeEvent, win: BrowserWindow | null): boolean {
  if (!win || win.isDestroyed() || event.sender !== win.webContents) return false;
  const frame = event.senderFrame;
  const main = win.webContents.mainFrame;
  if (!frame || frame.processId !== main.processId || frame.routingId !== main.routingId) return false;
  return isAppPage(frame.url);
}
