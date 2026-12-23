import { app, dialog, ipcMain, type BrowserWindow } from 'electron';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { existsSync } from 'node:fs';
import { senderIs } from '../ipcGuard';
import { Manager, codeOf } from './manager';
import { setLocalSource } from './answer';
import { detect } from './runtime';
import type { ModelId } from '../../shared/localModels';

let instance: Promise<Manager> | undefined;
export async function voiceRuntime() { return (await instance)?.current(); }
export async function closeLocalModels() { await instance?.then(m => m.close()).catch(() => { }); }
export function registerLocalModels(main: () => BrowserWindow | null) {
  async function create() {
    if (process.platform !== 'win32' || process.arch !== 'x64') throw Error('UNSUPPORTED');
    const data = app.getPath('userData');
    const gpus = await app.getGPUInfo('complete').then(info =>
      (info as { gpuDevice?: { deviceString?: string; }[]; }).gpuDevice?.map(d => d.deviceString ?? '') ?? []).catch(() => []);
    const hardware = await detect(gpus);
    const base = existsSync('D:\\') ? 'D:\\' : data;
    const manager = new Manager(join(data, 'local-models.json'), join(base, 'Tellurion-Models-' + randomUUID()), hardware, state => {
      const win = main();
      if (win && !win.isDestroyed()) win.webContents.send('localModels:change', state);
    });
    await manager.init();
    setLocalSource(() => manager.current());
    return manager;
  }
  const get = () => instance ??= create();
  if (existsSync(join(app.getPath('userData'), 'local-models.json'))) void get().catch(() => { });
  for (const op of ['status', 'download', 'remove', 'cancel', 'pickDirectory', 'transcribe']) {
    ipcMain.handle('localModels:' + op, async (e, ...args: unknown[]) => {
      const win = main();
      if (!win || !senderIs(e, win) || args.length !== (['download', 'remove', 'transcribe'].includes(op) ? 1 : 0)) return { ok: false, code: 'INVALID' };
      try {
        const m = await get();
        if (op === 'transcribe') {
          const runtime = m.current(), audio = args[0];
          if (!runtime || !(audio instanceof ArrayBuffer) || audio.byteLength > 964096) throw Error('INVALID');
          const text = await runtime.transcribe(Buffer.from(audio), AbortSignal.timeout(90000));
          return text ? { ok: true, data: text } : { ok: false, code: 'ENGINE' };
        }
        if (op === 'download') m.download(args[0] as ModelId);
        if (op === 'remove') await m.remove(args[0] as ModelId);
        if (op === 'cancel') await m.cancel();
        if (op === 'pickDirectory') {
          const result = await dialog.showOpenDialog(win, { properties: ['openDirectory', 'createDirectory'] });
          if (!result.canceled && result.filePaths[0]) await m.move(result.filePaths[0]);
        }
        return { ok: true, data: await m.status() };
      } catch (err) { return { ok: false, code: codeOf(err) }; }
    });
  }
}
