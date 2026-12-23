import type { Locale } from '@/i18n';

// This entry needs only the device language. Loading the desktop provider would
// also look up saved desktop preferences and the Electron notification bridge.
export function mobileLocale(language: string): Locale {
  if (/^zh-(TW|HK|MO|Hant)/i.test(language)) return 'zh-TW';
  if (/^zh/i.test(language)) return 'zh-CN';
  if (/^ja/i.test(language)) return 'ja';
  return 'en';
}

const zhCN = {
  choose: '选择使用模式',
  computer: '连电脑',
  computerHint: '通过 Tailscale 私网查看团队任务进度。',
  offline: '离线',
  offlineDetail: '在电脑的设备页开启手机连接，确认两端使用同一账号的 Tailscale 私网。',
  broken: '无法连接',
  brokenDetail: '这个安装包缺少连接功能，请安装新版。',
  local: '手机本机',
  localHint: '直接在这台设备上处理文件。', localReady: '用自己的 API Key 直接聊天，不用开电脑。',
  unavailable: '还没开放',
  localDetail: '开放后，文件只保存在这台设备上，不会同步到电脑。',
  separate: '两种模式的聊天和文件互相独立。',
  back: '返回选择模式',
};

export const mobileCopy: Record<Locale, typeof zhCN> = {
  'zh-CN': zhCN,
  'zh-TW': {
    choose: '選擇使用模式',
    computer: '連電腦',
    computerHint: '透過 Tailscale 私人網路查看團隊任務進度。',
    offline: '離線',
    offlineDetail: '在電腦的裝置頁開啟手機連線，確認兩端使用同一帳號的 Tailscale 私人網路。',
    broken: '無法連線',
    brokenDetail: '這個安裝包缺少連線功能，請安裝新版。',
    local: '手機本機',
    localHint: '直接在這台裝置上處理檔案。', localReady: '用自己的 API Key 直接聊天，不用開電腦。',
    unavailable: '還沒開放',
    localDetail: '開放後，檔案只保存在這台裝置上，不會同步到電腦。',
    separate: '兩種模式的聊天和檔案互相獨立。',
    back: '返回選擇模式',
  },
  en: {
    choose: 'Choose a mode',
    computer: 'Connect to computer',
    computerHint: 'Check team progress over Tailscale.',
    offline: 'Offline',
    offlineDetail: 'Enable phone access on the computer’s Devices page. Use the same Tailscale account on both devices.',
    broken: 'Can’t connect',
    brokenDetail: 'This build is missing the connection feature. Install a newer version.',
    local: 'On this device',
    localHint: 'Work with files directly on this device.', localReady: 'Chat with your own API key. No computer needed.',
    unavailable: 'Not available yet',
    localDetail: 'When this mode is available, files will stay on this device. They won’t sync to your computer.',
    separate: 'Each mode keeps its chats and files separate.',
    back: 'Back to modes',
  },
  ja: {
    choose: 'モードを選択',
    computer: 'パソコンに接続',
    computerHint: 'Tailscale 経由でチームの進捗を確認します。',
    offline: 'オフライン',
    offlineDetail: 'パソコンのデバイス画面でスマホ接続を有効にし、同じ Tailscale アカウントを使用してください。',
    broken: '接続できません',
    brokenDetail: 'このビルドには接続機能が含まれていません。新しいバージョンをインストールしてください。',
    local: 'この端末で作業',
    localHint: 'この端末で直接ファイルを扱います。', localReady: '自分の API キーで直接チャットできます。パソコンは不要です。',
    unavailable: '未提供',
    localDetail: 'このモードはまだ利用できません。対応後もファイルはこの端末だけに保存され、パソコンには同期されません。',
    separate: 'チャットとファイルはモードごとに分かれています。',
    back: 'モード選択に戻る',
  },
};
