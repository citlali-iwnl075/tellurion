// Electron side of the optional partner pictures: real network, nativeImage cropping, IPC.

import { join } from 'node:path';
import { app, ipcMain, nativeImage, net, type BrowserWindow } from 'electron';
import { createAvatarStore, type AvatarStore, type Cropper } from './avatarStore';
import { senderIs } from './ipcGuard';

const FACE_PX = 128;

const cropFace: Cropper = (jpeg, focus) => {
  const img = nativeImage.createFromBuffer(jpeg);
  if (img.isEmpty()) return null;
  const { width, height } = img.getSize();
  const side = Math.max(1, Math.min(Math.round(focus.side * width), width, height));
  const x = Math.min(Math.max(0, Math.round(focus.x * width - side / 2)), width - side);
  const y = Math.min(Math.max(0, Math.round(focus.y * height - side / 2)), height - side);
  return img.crop({ x, y, width: side, height: side }).resize({ width: FACE_PX, height: FACE_PX, quality: 'best' }).toPNG();
};

let store: AvatarStore | null = null;
const getStore = () =>
  (store ??= createAvatarStore({
    dir: join(app.getPath('userData'), 'partner-avatars'),
    fetch: (url, init) => net.fetch(url, { signal: init.signal }),
    crop: cropFace,
  }));

// Already cropped at 128px. This never triggers a download.
export const localAvatarFaces = () => getStore().faces();

/**
 * Main window: everything (it hosts the Settings card).
 * Pet window: read the round faces only.
 * Both are told when the pictures change so they redraw.
 */
export function registerAvatarIpc(mainWindow: () => BrowserWindow | null, petWindow: () => BrowserWindow | null) {
  const fromMain = (e: Parameters<typeof senderIs>[0]) => senderIs(e, mainWindow());
  const fromPet = (e: Parameters<typeof senderIs>[0]) => senderIs(e, petWindow());
  const changed = () => {
    for (const w of [mainWindow(), petWindow()]) if (w && !w.isDestroyed()) w.webContents.send('avatars:changed');
  };

  ipcMain.handle('avatars:state', (e) => (fromMain(e) ? getStore().state() : null));
  ipcMain.handle('avatars:faces', (e) => (fromMain(e) || fromPet(e) ? getStore().faces() : {}));
  ipcMain.handle('avatars:full', (e, id: unknown) => (fromMain(e) ? getStore().full(id) : null));
  ipcMain.handle('avatars:setPrefs', async (e, prefs: unknown) => {
    if (!fromMain(e)) return null;
    const s = await getStore().setPrefs(prefs);
    changed();
    return s;
  });
  ipcMain.handle('avatars:download', async (e) => {
    if (!fromMain(e)) return null;
    const r = await getStore().download();
    changed();
    return r;
  });
  ipcMain.handle('avatars:remove', async (e) => {
    if (!fromMain(e)) return null;
    const s = await getStore().remove();
    changed();
    return s;
  });
}

/** `TELLURION_SMOKE=avatars`: download for real into userData, crop, and print what we got. */
export async function runAvatarSmoke(): Promise<number> {
  const r = await getStore().download();
  const faces = await getStore().faces();
  const out = {
    ok: r.state.credits.length > 0,
    credits: r.state.credits.map((c) => `${c.partnerId}-${c.form}`),
    failed: r.failed,
    faces: Object.fromEntries(Object.entries(faces).map(([k, v]) => [k, v.length])),
  };
  process.stdout.write(`${JSON.stringify(out)}\n`);
  return out.ok ? 0 : 1;
}
