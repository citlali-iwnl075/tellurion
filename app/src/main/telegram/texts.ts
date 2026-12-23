// S419: everything the bot says, in the app's language.
import type { NotifyLocale } from '../../shared/notify/settings';
import { MAX_ON_TEXT, type TelegramBridgeTexts } from './bridge';

export interface TelegramTexts extends TelegramBridgeTexts {
  help: string;
  offline: string;
  sendFailed: string;
  dispatchOff: string;
  pickTeam: string;
  noTeam: string;
  teamSet(team: string): string;
  who: string;
  everyone: string;
  tooMany: string;
  empty: string;
  sent(names: string[], team: string): string;
  injected(names: string[]): string;
  asked: string;
  gone: string;
  failed(name: string): string;
  interrupted(name: string): string;
  silent(name: string): string;
  waiting(n: number): string;
  status(team: string | null, working: string[], waiting: number): string;
}

const TEXTS: Record<NotifyLocale, TelegramTexts> = {
  'zh-CN': {
    paired: '配对好了。直接在这里打字，就会发给电脑上的团队。\n/help 看用法',
    tooLong: `这段超过 ${MAX_ON_TEXT} 字，没有发出去。请分成几段。`,
    stale: '这句话是电脑没连上时发的，没有处理。还需要的话请再发一次。',
    truncated: '\n…（太长了，完整内容在电脑上）',
    more: (n) => `还有 ${n} 条提醒，在电脑上看`,
    help: '直接打字：发给团队，再选给谁\n@名字 开头：只发给那位伙伴\n@全体 开头：发给所有人\n/team 换一个团队\n/status 看谁在忙、有没有事等你\n\n审批要在电脑或手机 App 上处理。',
    offline: '电脑上的服务现在连不上，这句没有发出去。',
    sendFailed: '没发出去，请再试一次。',
    dispatchOff: '电脑上的「伙伴调用」关着，这句没有发出去。',
    pickTeam: '要发给哪个团队？',
    noTeam: '电脑上还没有团队。',
    teamSet: (team) => `之后的消息会发到「${team}」。`,
    who: '要给谁？',
    everyone: '全体',
    tooMany: '这个团队人太多，没办法一次发给全体。请用 @名字 开头。',
    empty: '名字后面写上要说的话。',
    sent: (names, team) => `已发给 ${names.join('、')}（${team}）`,
    injected: (names) => `${names.join('、')} 正在忙，已补充到手上的工作里`,
    asked: '正在问进度',
    gone: '这个选项过期了，请重新发一次。',
    failed: (name) => `${name} 没完成，原因在电脑上看。`,
    interrupted: (name) => `${name} 中途停下了。`,
    silent: (name) => `${name} 做完了，没有留下文字。`,
    waiting: (n) => `有 ${n} 件事等你确认。请在电脑或手机 App 上处理。`,
    status: (team, working, waiting) =>
      [`团队：${team ?? '还没选'}`, working.length ? `正在忙：${working.join('、')}` : '现在没有伙伴在忙', `等你确认：${waiting} 件`].join('\n'),
  },
  'zh-TW': {
    paired: '配對好了。直接在這裡打字，就會發給電腦上的團隊。\n/help 看用法',
    tooLong: `這段超過 ${MAX_ON_TEXT} 字，沒有送出。請分成幾段。`,
    stale: '這句話是電腦沒連上時發的，沒有處理。還需要的話請再發一次。',
    truncated: '\n…（太長了，完整內容在電腦上）',
    more: (n) => `還有 ${n} 則提醒，在電腦上看`,
    help: '直接打字：發給團隊，再選給誰\n@名字 開頭：只發給那位夥伴\n@全體 開頭：發給所有人\n/team 換一個團隊\n/status 看誰在忙、有沒有事等你\n\n審批要在電腦或手機 App 上處理。',
    offline: '電腦上的服務現在連不上，這句沒有送出。',
    sendFailed: '沒送出去，請再試一次。',
    dispatchOff: '電腦上的「夥伴呼叫」關著，這句沒有送出。',
    pickTeam: '要發給哪個團隊？',
    noTeam: '電腦上還沒有團隊。',
    teamSet: (team) => `之後的訊息會發到「${team}」。`,
    who: '要給誰？',
    everyone: '全體',
    tooMany: '這個團隊人太多，沒辦法一次發給全體。請用 @名字 開頭。',
    empty: '名字後面寫上要說的話。',
    sent: (names, team) => `已發給 ${names.join('、')}（${team}）`,
    injected: (names) => `${names.join('、')} 正在忙，已補充到手上的工作裡`,
    asked: '正在問進度',
    gone: '這個選項過期了，請重新發一次。',
    failed: (name) => `${name} 沒完成，原因在電腦上看。`,
    interrupted: (name) => `${name} 中途停下了。`,
    silent: (name) => `${name} 做完了，沒有留下文字。`,
    waiting: (n) => `有 ${n} 件事等你確認。請在電腦或手機 App 上處理。`,
    status: (team, working, waiting) =>
      [`團隊：${team ?? '還沒選'}`, working.length ? `正在忙：${working.join('、')}` : '現在沒有夥伴在忙', `等你確認：${waiting} 件`].join('\n'),
  },
  en: {
    paired: 'Paired. Type here to message your team on the computer.\n/help shows how it works',
    tooLong: `That is over ${MAX_ON_TEXT} characters and was not sent. Please split it up.`,
    stale: 'That was sent while the computer was offline, so nothing was done. Send it again if you still need it.',
    truncated: '\n… (cut short, the rest is on your computer)',
    more: (n) => `${n} more alerts on your computer`,
    help: 'Just type: message the team, then pick who\nStart with @name: only that partner\nStart with @all: everyone\n/team switches team\n/status shows who is busy and what is waiting\n\nApprovals are handled on the computer or in the phone app.',
    offline: "The service on your computer can't be reached. This was not sent.",
    sendFailed: 'Not sent. Please try again.',
    dispatchOff: 'Partner calls are turned off on the computer. This was not sent.',
    pickTeam: 'Which team?',
    noTeam: 'There is no team on the computer yet.',
    teamSet: (team) => `Messages now go to “${team}”.`,
    who: 'Who is it for?',
    everyone: 'Everyone',
    tooMany: 'This team is too large to message everyone at once. Start with @name instead.',
    empty: 'Write your message after the name.',
    sent: (names, team) => `Sent to ${names.join(', ')} (${team})`,
    injected: (names) => `${names.join(', ')} already working, added to the current job`,
    asked: 'Asking for progress',
    gone: 'That choice has expired. Please send it again.',
    failed: (name) => `${name} didn't finish. See the reason on your computer.`,
    interrupted: (name) => `${name} stopped partway.`,
    silent: (name) => `${name} finished without a written reply.`,
    waiting: (n) => `${n} waiting for your decision. Open the computer or the phone app.`,
    status: (team, working, waiting) =>
      [`Team: ${team ?? 'not chosen'}`, working.length ? `Busy: ${working.join(', ')}` : 'No partner is busy', `Waiting for you: ${waiting}`].join('\n'),
  },
  ja: {
    paired: 'ペアリングできました。ここに書くとパソコンのチームに届きます。\n/help で使い方',
    tooLong: `${MAX_ON_TEXT} 文字を超えたため送信していません。分けて送ってください。`,
    stale: 'パソコンがつながっていない間のメッセージのため、処理していません。必要ならもう一度送ってください。',
    truncated: '\n…（長いため省略。全文はパソコンにあります）',
    more: (n) => `ほかに ${n} 件の通知がパソコンにあります`,
    help: 'そのまま入力：チームに送り、相手を選ぶ\n@名前 で始める：そのパートナーだけ\n@全員 で始める：全員に送る\n/team チームを切り替える\n/status 作業中の相手と確認待ちを見る\n\n承認はパソコンかスマホアプリで行います。',
    offline: 'パソコンのサービスにつながらないため、送信していません。',
    sendFailed: '送信できませんでした。もう一度お試しください。',
    dispatchOff: 'パソコンで「パートナー呼び出し」がオフのため、送信していません。',
    pickTeam: 'どのチームに送りますか？',
    noTeam: 'パソコンにまだチームがありません。',
    teamSet: (team) => `これからは「${team}」に送ります。`,
    who: '誰に送りますか？',
    everyone: '全員',
    tooMany: '人数が多く、全員には一度に送れません。@名前 で始めてください。',
    empty: '名前のあとに内容を書いてください。',
    sent: (names, team) => `${names.join('、')} に送りました（${team}）`,
    injected: (names) => `${names.join('、')} は作業中のため、今の作業に追加しました`,
    asked: '進み具合を確認しています',
    gone: 'この選択肢は期限切れです。もう一度送ってください。',
    failed: (name) => `${name} は完了できませんでした。理由はパソコンで確認できます。`,
    interrupted: (name) => `${name} は途中で止まりました。`,
    silent: (name) => `${name} が完了しました。文章の返信はありません。`,
    waiting: (n) => `確認待ちが ${n} 件あります。パソコンかスマホアプリで対応してください。`,
    status: (team, working, waiting) =>
      [`チーム：${team ?? '未選択'}`, working.length ? `作業中：${working.join('、')}` : '作業中のパートナーはいません', `確認待ち：${waiting} 件`].join('\n'),
  },
};

export const telegramTexts = (locale: NotifyLocale): TelegramTexts => TEXTS[locale];
/** Accepted after @ in any app language. */
export const EVERYONE = ['全体', '全體', '全体成员', '全體成員', '所有人', '全員', 'all', 'everyone'];
