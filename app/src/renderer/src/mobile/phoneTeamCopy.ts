import type { Locale } from '@/i18n';
import type { Progress } from '../../../shared/phone/wire';

export const phoneTeamCopy = {
  'zh-CN': {
    teams: '团队', list: '团队列表', back: '返回团队列表', switchTeam: '切换团队', search: '搜索团队',
    noMatch: '没有符合的团队', unnamed: '未命名团队', hello: '今天想和谁一起工作？', help: '连接说明',
    helpText: '在电脑的「设备」页为这台设备设置权限。频道文字、团队文件和发消息分别授权。',
    unselectable: '团队编号重复，请在电脑上检查。', members: '伙伴', unavailable: '未提供团队成员资料',
    noMembers: '团队里还没有伙伴。', inbox: '给你的', approvals: '手机审批', channel: '团队频道',
    work: '执行中', board: '任务看板', tasks: '任务', locked: '频道未授权', to: '发给',
    noBoard: '看板上还没有任务。', assign: '到「任务看板」选择伙伴下达任务。',
    showTeams: '显示团队列表', hideTeams: '收起团队列表',
    newChat: '新会话', busy: '在忙', free: '闲着', count: '{{n}} 位成员',
  },
  'zh-TW': {
    teams: '團隊', list: '團隊列表', back: '返回團隊列表', switchTeam: '切換團隊', search: '搜尋團隊',
    noMatch: '沒有符合的團隊', unnamed: '未命名團隊', hello: '今天想和誰一起工作？', help: '連線說明',
    helpText: '在電腦的「裝置」頁為這台裝置設定權限。頻道文字、團隊檔案和傳訊息分別授權。',
    unselectable: '團隊編號重複，請在電腦上檢查。', members: '夥伴', unavailable: '未提供團隊成員資料',
    noMembers: '團隊裡還沒有夥伴。', inbox: '給你的', approvals: '手機審批', channel: '團隊頻道',
    work: '執行中', board: '任務看板', tasks: '任務', locked: '頻道未授權', to: '傳給',
    noBoard: '看板上還沒有任務。', assign: '到「任務看板」選擇夥伴下達任務。',
    showTeams: '顯示團隊列表', hideTeams: '收起團隊列表',
    newChat: '新會話', busy: '在忙', free: '閒著', count: '{{n}} 位成員',
  },
  en: {
    teams: 'Teams', list: 'Team list', back: 'Back to teams', switchTeam: 'Switch team', search: 'Search teams',
    noMatch: 'No matching teams', unnamed: 'Untitled team', hello: 'Who will you work with today?', help: 'Connection help',
    helpText: 'Manage this device under Devices on your computer. Message history, team files and sending each have separate permissions.',
    unselectable: 'Duplicate team ID. Check the computer.', members: 'Partners', unavailable: 'Team members unavailable',
    noMembers: 'No partners in this team yet.', inbox: 'For you', approvals: 'Mobile approvals', channel: 'Channel',
    work: 'Running', board: 'Task board', tasks: 'Tasks', locked: 'Channel not shared', to: 'To',
    noBoard: 'No tasks on the board.', assign: 'Choose a partner on the task board to send a task.',
    showTeams: 'Show teams', hideTeams: 'Hide teams',
    newChat: 'New conversation', busy: 'Working', free: 'Free', count: '{{n}} partners',
  },
  ja: {
    teams: 'チーム', list: 'チーム一覧', back: 'チーム一覧に戻る', switchTeam: 'チームを切り替える', search: 'チームを検索',
    noMatch: '一致するチームがありません', unnamed: '無題のチーム', hello: '今日は誰と作業しますか？', help: '接続のヘルプ',
    helpText: 'パソコンの「デバイス」でこの端末の権限を設定できます。メッセージの閲覧、ファイル、送信の権限は別々です。',
    unselectable: 'チームの識別子が重複しています。パソコンで確認してください。', members: 'メンバー', unavailable: 'メンバー情報はありません',
    noMembers: 'まだメンバーがいません。', inbox: 'あなた宛て', approvals: 'モバイル承認', channel: 'チャンネル',
    work: '実行中', board: 'タスクボード', tasks: 'タスク', locked: '未共有', to: '宛先',
    noBoard: 'タスクはまだありません。', assign: 'タスクボードでメンバーを選び、タスクを依頼できます。',
    showTeams: 'チーム一覧を開く', hideTeams: 'チーム一覧を閉じる',
    newChat: '新しい会話', busy: '作業中', free: '手が空いています', count: 'メンバー {{n}} 人',
  },
};

function duplicates(values: string[]) {
  const seen = new Set<string>();
  const repeated = new Set<string>();
  for (const v of values) {
    if (seen.has(v)) repeated.add(v);
    seen.add(v);
  }
  return repeated;
}

// Directory, switcher and new-chat destination must agree even after reordering.
// Short tags are cosmetic only. Fall back to the public room ref on a collision.
export function phoneTeamLabels(teams: Progress['teams'], locale: Locale) {
  const names = teams.map(team=>team.name.trim() || phoneTeamCopy[locale].unnamed);
  const repeated = duplicates(names);
  const refs = teams.flatMap(team=>team.room ? [team.room.ref] : []);
  const ambiguous = duplicates(refs);
  const suffixes = duplicates(refs.map(ref=>ref.slice(-6)));
  return teams.map((team,index)=>{
    const name = names[index];
    const id = team.room?.ref ?? team.chat?.channelId ?? '';
    const suffix = id.slice(-6);
    const tag = repeated.has(name) && id ? '#' + (team.room && suffixes.has(suffix) ? id : suffix) : '';
    return { team, name, tag, label:tag ? tag+' · '+name : name, ambiguous:!!team.room && ambiguous.has(id) };
  });
}
