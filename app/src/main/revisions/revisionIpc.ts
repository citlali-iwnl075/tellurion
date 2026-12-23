import { app, dialog, ipcMain, type BrowserWindow, type IpcMainInvokeEvent } from 'electron';
import { join, relative } from 'node:path';
import { notifyLocaleFromSystem } from '../../shared/notify/settings';
import type { RevisionBridge, RevisionErrorCode, RevisionMeta } from '../../shared/revisions/types';
import { validRevisionId as validId } from './store';
import { senderIs } from '../ipcGuard';
import { officeFingerprint, officePath, officeTarget, officeWorkspace, type OfficeWorkspace, type RevisionContext } from './office';

const strings = {
  'zh-CN': ['选择工作文件夹中的 Office 文件', '还原这个文件？', '先保存当前内容，再用所选版本覆盖文件。', '取消', '还原'],
  'zh-TW': ['選擇工作資料夾中的 Office 檔案', '還原這個檔案？', '先儲存目前內容，再用所選版本覆寫檔案。', '取消', '還原'],
  en: ['Choose an Office file in this workspace', 'Restore this file?', 'The current contents will be saved before the selected version replaces them.', 'Cancel', 'Restore'],
  ja: ['作業フォルダー内の Office ファイルを選択', 'ファイルを復元しますか？', '現在の内容を保存してから選択したバージョンで上書きします。', 'キャンセル', '復元'],
};

// No arbitrary root, absolute paths, content, model-supplied notes or binary read IPC.
const counts = { files: 1, pick: 1, list: 2, snapshot: 2, diff: 4, restore: 3 } satisfies Record<keyof RevisionBridge, number>;
const fail = (code: RevisionErrorCode) => ({ ok: false, code } as const);
type Request = { window: BrowserWindow; live: () => Promise<boolean> };

async function pick(ws: OfficeWorkspace, req: Request) {
  const [title] = strings[notifyLocaleFromSystem(app.getLocale())];
  const reply = await dialog.showOpenDialog(req.window, {
    title, defaultPath: ws.root, properties: ['openFile', 'noResolveAliases'],
    filters: [{ name: 'Office', extensions: ['docx', 'xlsx', 'pptx'] }],
  });
  if (!await req.live()) return fail('CHANGED');
  if (reply.canceled || !reply.filePaths.length) return { ok: true, data: null };
  const rel = officePath(relative(ws.root, reply.filePaths[0]));
  if (!rel) return fail('INVALID_PATH');
  const target = await officeTarget(ws.root, rel);
  return target.ok ? { ok: true, data: rel } : target;
}

async function restore(ws: OfficeWorkspace, req: Request, path: string, id: string) {
  const history = await ws.store.list(ws.root, path);
  if (!history.ok) return history;
  const saved = history.data.find(item => item.id === id);
  if (!saved) return fail('NOT_FOUND');
  const original = await officeFingerprint(ws.root, path);
  if (!original.ok) return original;
  if (!await req.live()) return fail('CHANGED');
  const locale = notifyLocaleFromSystem(app.getLocale());
  const [, message, warning, cancel, apply] = strings[locale];
  const stamp = new Date(saved.time).toLocaleString(locale);
  const { response } = await dialog.showMessageBox(req.window, {
    type: 'warning', message, detail: [join(ws.root, path), stamp, warning].join('\n\n'),
    buttons: [cancel, apply], defaultId: 0, cancelId: 0, noLink: true,
  });
  if (response !== 1) return fail('CANCELLED');
  const unchanged = async (backup?: RevisionMeta) => {
    if (!await req.live()) return false;
    const current = await officeFingerprint(ws.root, path);
    return current.ok && current.data === original.data &&
      (!backup || current.data.startsWith(backup.sha256 + ':'));
  };
  if (!await unchanged()) return fail('CHANGED');
  return ws.store.restore(ws.root, path, id, unchanged);
}

export function registerRevisionIpc(getMain: () => BrowserWindow | null, context: RevisionContext): void {
  let prompting = false;
  let inFlight = 0;
  for (const method of Object.keys(counts) as (keyof RevisionBridge)[]) {
    ipcMain.handle('revisions:' + method, async (event: IpcMainInvokeEvent, ...args: unknown[]) => {
      const win = getMain();
      if (!win || !senderIs(event, win)) return fail('FORBIDDEN');
      const [channelId, supplied, idA, idB] = args;
      if (args.length !== counts[method] || typeof channelId !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(channelId) ||
          (args.length >= 3 && !validId(idA)) || (args.length === 4 && idB !== null && !validId(idB))) return fail('INVALID_INPUT');
      const path = officePath(supplied);
      if (args.length >= 2 && !path) return fail('INVALID_PATH');
      const prompt = method === 'pick' || method === 'restore';
      if (inFlight >= 8 || (prompt && prompting)) return fail('BUSY');
      if (prompt) prompting = true;
      inFlight++;
      try {
        if (!context.client()) return fail('OFFLINE');
        const ws = await officeWorkspace(context, channelId);
        if (!ws) return fail('NO_WORKSPACE');
        const sender = () => win === getMain() && senderIs(event, win);
        if (!sender()) return fail('FORBIDDEN');
        const req = { window: win, live: async () => await ws.current() && sender() };
        const { root, store } = ws;
        if (method === 'pick') return await pick(ws, req);
        if (method === 'files') {
          const result = await store.files(root);
          if (!await req.live()) return fail('CHANGED');
          return result.ok ? { ok: true, data: result.data.filter(f => officePath(f.relativePath) === f.relativePath) } : result;
        }
        if (!path) return fail('INVALID_PATH');
        const target = await officeTarget(root, path);
        // A removed file keeps its saved history. Never recreate it on an implicit overwrite.
        if (!target.ok && (target.code !== 'NOT_FOUND' || method === 'snapshot' || method === 'restore')) return target;
        if (!await req.live()) return fail('CHANGED');
        if (method === 'restore' && validId(idA)) return await restore(ws, req, path, idA);
        const result = method === 'list' ? await store.list(root, path) :
          method === 'snapshot' ? await store.snapshot(root, path, 'user') :
          method === 'diff' && validId(idA) && (validId(idB) || idB === null) ? await store.diff(root, path, idA, idB) :
          fail('INVALID_INPUT');
        if (!await req.live()) return fail('CHANGED');
        return result;
      } catch {
        return fail('STORAGE');
      } finally {
        if (prompt) prompting = false;
        inFlight--;
      }
    });
  }
}
