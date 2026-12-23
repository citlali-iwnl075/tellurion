import { app, dialog, shell, type BrowserWindow } from 'electron';
import { parseExternalLink } from '../shared/externalLink';
import { notifyLocaleFromSystem } from '../shared/notify/settings';

const messages = {
  'zh-CN': ['HTTP 连接未加密，仍要打开吗？', '取消', '继续打开', '无法打开链接，请检查默认浏览器或邮件应用。'],
  'zh-TW': ['HTTP 連線未加密，仍要開啟嗎？', '取消', '繼續開啟', '無法開啟連結，請檢查預設瀏覽器或郵件應用程式。'],
  en: ['This HTTP connection is unencrypted. Open anyway?', 'Cancel', 'Open', 'Could not open the link. Check your default browser or mail app.'],
  ja: ['暗号化されていない HTTP リンクを開きますか？', 'キャンセル', '開く', 'リンクを開けませんでした。既定のブラウザーまたはメールアプリを確認してください。'],
};

/** The main window denies the popup synchronously. Never echo a URL or OS error on failure. */
export async function openWindowLink(win: BrowserWindow, raw: string): Promise<void> {
  const url = parseExternalLink(raw);
  if (!url || win.isDestroyed()) return;
  const [warning, cancel, open, failure] = messages[notifyLocaleFromSystem(app.getLocale())];
  try {
    if (url.protocol === 'http:') {
      const { response } = await dialog.showMessageBox(win, {
        type: 'warning', message: warning, detail: url.origin, buttons: [cancel, open], defaultId: 0, cancelId: 0,
      });
      if (response !== 1 || win.isDestroyed()) return;
    }
    await shell.openExternal(url.href);
  } catch {
    if (!win.isDestroyed()) await dialog.showMessageBox(win, { type: 'error', message: failure }).catch(() => {});
  }
}
