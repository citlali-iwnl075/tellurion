import { app, dialog, type BrowserWindow } from 'electron';
import type { Channel, Device } from '../../../../protocol/index';
import { PHONE_TRANSFER_BYTES, PHONE_FILE_TYPES } from '../../shared/phone/files';
import { notifyLocaleFromSystem } from '../../shared/notify/settings';
import type { Workspace } from '../workspace';
import { prepareSelection, teamRoot } from './files';

const labels = {
  'zh-CN': ['选择这个团队工作文件夹里的文件', '允许这台设备保存以下文件？', '只能读取当前版本。停止分享无法收回已经保存的副本。', '取消', '允许分享', '仅显示名称和大小'],
  'zh-TW': ['選擇這個團隊工作資料夾裡的檔案', '允許這部裝置儲存下列檔案？', '只能讀取目前版本。停止分享無法收回已儲存的副本。', '取消', '允許分享', '只顯示檔名和大小'],
  en: ['Choose files in this team workspace', 'Let this device save these files?', 'Only these versions are accessible. Stopping access cannot recall saved copies.', 'Cancel', 'Share files', 'Name and size only'],
  ja: ['このチームの作業フォルダーから選択', 'この端末へのファイル保存を許可しますか？', '現在の版のみ読み取れます。共有を停止しても、保存済みのコピーは削除されません。', 'キャンセル', '共有する', '名前とサイズのみ'],
} as const;

const line = (s: string) => s.replace(/[\u0000-\u001f\u007f-\u009f\u2028-\u202e\u2066-\u2069]/g,' ').slice(0,96);

// A renderer can request the native picker, but can neither pass paths nor
// authorize a file without the separate native, device-specific confirmation.
export async function pickTeamFiles(window: BrowserWindow, channel: Channel, device: Device, room: string, workspace: Pick<Workspace,'validateDir'>) {
  const ctx = { validate:workspace.validateDir, userData:app.getPath('userData') };
  const root = teamRoot(channel,ctx);
  const [title,prompt,note,cancel,share,large] = labels[notifyLocaleFromSystem(app.getLocale())];
  const chosen = await dialog.showOpenDialog(window, {
    title, defaultPath:root, properties:['openFile','multiSelections','noResolveAliases','dontAddToRecent'],
    filters:[{name:title, extensions:[...PHONE_FILE_TYPES]}],
  });
  if (chosen.canceled || !chosen.filePaths.length || window.isDestroyed()) return null;
  const selection = await prepareSelection(channel,ctx,chosen.filePaths);
  if (window.isDestroyed()) return null;
  const description = [
    line(device.name) + ' · ' + device.fingerprint.slice(0,12),
    line(channel.name) + ' · #' + room.slice(-6),
    '',
    ...selection.entries.map(({public:file})=>file.name + (file.bytes > PHONE_TRANSFER_BYTES ? ' · ' + large : '')),
    '', note,
  ];
  const confirmation = await dialog.showMessageBox(window, {
    type:'question', buttons:[cancel,share], defaultId:0, cancelId:0,
    message:prompt, detail:description.join('\n'), noLink:true,
  });
  return confirmation.response === 1 && !window.isDestroyed() ? selection : null;
}
