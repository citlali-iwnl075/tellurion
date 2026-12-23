import './phoneFiles.css';
import { PairingQr } from './PairingQr';
import { useDispatchBlocked } from '@/components/DispatchSettings';
import { useEffect, useState, type ReactNode } from 'react';
import type { Locale } from '@/i18n';
import { shortFingerprint, type Device, type Invitation, type DevicesBridge } from '@/lib/devices';
import { inboxActions, type ListenerState, type PhoneScope } from '../../../shared/phone/wire';

const labels = {
  'zh-CN': ['开启手机连接','关闭手机连接','允许配对后，手机可查看所有团队名、任务标题和状态，以及伙伴额度。点击「生成配对码」，用手机扫码或手动输入，最后核对手机指纹。','无法开启连接。请确认电脑已连接 Tailscale。','电脑指纹'],
  'zh-TW': ['開啟手機連線','關閉手機連線','允許配對後，手機可查看所有團隊名稱、任務標題和狀態，以及夥伴額度。產生配對碼，用手機掃碼或手動輸入，最後核對手機指紋。','無法開啟連線。請確認電腦已連上 Tailscale。','電腦指紋'],
  en: ['Enable phone access','Turn off phone access','Pairing allows access to all team names, task titles, statuses and partner quotas. Generate a pairing code, scan or enter it manually, then compare the phone fingerprint.','Cannot enable access. Check the Tailscale connection.','Computer fingerprint'],
  ja: ['スマホ接続をオン','スマホ接続をオフ','ペアリング後、全チーム名とタスク名、状態と利用枠を確認できます。コードを発行し、スマホで読み取るか手入力して、スマホの指紋を照合してください。','接続できません。Tailscale の接続を確認してください。','パソコンの指紋'],
};

const accessLabels = {
  'zh-CN': ['本次连接可逐台开放所有团队的派工、停止和审批权限，关闭连接后恢复只读。','允许派工、停止和审批','恢复只读','权限没改成，刷新设备列表后再试。'],
  'zh-TW': ['本次連線可逐台開放所有團隊的派工、停止和審批權限，關閉連線後恢復唯讀。','允許派工、停止和審批','恢復唯讀','權限沒改成，重新整理裝置清單後再試。'],
  en: ['Allow sending tasks, stopping runs and deciding approval requests for all teams per device until this listener closes.','Allow tasks, stops and approvals','Make read only','Access unchanged. Refresh devices.'],
  ja: ['接続を閉じるまで、端末ごとに全チームの依頼・停止・承認を許可できます。','依頼・停止・承認を許可','閲覧のみに戻す','権限を変更できません。端末を再読み込みしてください。'],
};

const rights = {
  'zh-CN': ['授权还包括新增会话、在所有团队发言和查看电脑最近查询的余额。', '伙伴调用已关闭。手机可保存消息，不能启动任务或审批。'],
  'zh-TW': ['授權還包括新增對話、在所有團隊發言和查看電腦最近查詢的餘額。', '夥伴呼叫已關閉。手機可儲存訊息，不能啟動任務或審批。'],
  en: ['This also allows starting chats, posting in all teams and viewing the last balance checked on this computer.', 'Model calls are off. Phones can save messages but cannot start tasks or decide approvals.'],
  ja: ['新規会話、全チームへの投稿、パソコンで確認した直近の残高の表示も含みます。', 'モデル呼び出しがオフです。メッセージを保存できますが、タスク開始と承認はできません。'],
};

const sharing = {
  'zh-CN': ['只分享选中团队最近的文字消息。关闭手机连接后停止分享。私聊和附件不会传到手机。','分享频道消息','还没有可分享的团队。'],
  'zh-TW': ['只分享所選團隊最近的文字訊息。關閉手機連線後停止分享。私訊和附件不會傳到手機。','分享頻道訊息','還沒有可分享的團隊。'],
  en: ['Only recent text from selected teams is shared until phone access is turned off. Private chats and attachments stay on this computer.','Share channel messages','There are no teams to share.'],
  ja: ['選んだチームの最近のテキストのみ共有します。スマホ接続をオフにすると共有は終了します。個別チャットと添付ファイルは共有されません。','チャンネルのメッセージを共有','共有できるチームがありません。'],
};

const permitWords = {
  'zh-CN': { tasks:'任务详情 · 说明、负责人和要等的任务', submissions:'提交 · 摘要和文件名，不含文件内容', memory:'团队记忆本', usage:'用量 · 本队今天和本周的 Token', answer:'回复并唤醒提问人', dismiss:'无需回复', ackNote:'确认值班通知', readSummary:'逐条标记总结已读', inbox:'查看「给你的」· 提问、通知、提议及未读总结，不会自动标为已读', members:'队内成员资料 · 昵称、模型、内建图标和工作状态', history:'允许翻阅更早的频道文字和引用 · 先勾选上方的频道', upload:'允许手机在本队发附件 · 文档、图片和视频，每次一件，最大 200 MiB。发送时按当前派工设置处理。' },
  'zh-TW': { tasks:'任務詳情 · 說明、負責人和要等的任務', submissions:'提交 · 摘要和檔名，不含檔案內容', memory:'團隊記憶本', usage:'用量 · 本隊今天和本週的 Token', answer:'回覆並喚醒提問者', dismiss:'無需回覆', ackNote:'確認值班通知', readSummary:'逐則標記總結已讀', inbox:'查看「給你的」· 提問、通知、提議及未讀總結，不會自動標為已讀', members:'團隊成員資料 · 暱稱、模型、內建圖示和工作狀態', history:'允許翻閱較早的頻道文字和引用 · 請先勾選上方的頻道', upload:'允許手機在本隊傳送附件 · 文件、圖片和影片，每次一件，最大 200 MiB。傳送時依目前派工設定處理。' },
  en: { tasks:'Task details · Description, owner and what it waits for', submissions:'Submissions · Summaries and file names, not the files', memory:'Team memory', usage:'Usage · This team’s tokens today and this week', answer:'Reply and wake the asker', dismiss:'Dismiss without reply', ackNote:'Acknowledge duty notices', readSummary:'Mark individual summaries read', inbox:'View For you · Questions, notices, proposals and unread summaries. Opening does not mark them read.', members:'Team profiles · Names, models, built-in icons and activity', history:'Earlier channel text and quotes · Enable recent messages above first', upload:'Allow phone attachments in this team · One document, image or video up to 200 MiB. Current dispatch settings apply when sent.' },
  ja: { tasks:'タスクの詳細 · 説明、担当者、先に終わるのを待つタスク', submissions:'提出物 · 概要とファイル名のみ、中身は含みません', memory:'チームメモリ', usage:'使用量 · このチームの今日と今週の Token', answer:'返信して質問者を呼ぶ', dismiss:'返信不要', ackNote:'当番通知を確認', readSummary:'まとめを個別に既読にする', inbox:'「あなた宛て」を表示 · 質問、通知、提案、未読のまとめ。自動で既読にはなりません。', members:'メンバー情報 · 名前、モデル、標準アイコン、稼働状況', history:'過去の本文と引用 · 上のチャンネル共有を先に有効にしてください', upload:'このチームへの添付を許可 · 文書・画像・動画 1 件、最大 200 MiB。送信時の派遣設定が適用されます。' },
};
// S458: one switch per phone. It covers every team, also new ones, and is remembered with the pairing.
const fullCopy = {
  'zh-CN': ['全部开放','可以看和回复所有团队，也能派工、停止和审批，新团队一样。电脑文件和电脑画面另外开放。','只开放一部分','单独分享文件'],
  'zh-TW': ['全部開放','可以看和回覆所有團隊，也能派工、停止和審批，新團隊一樣。電腦檔案和電腦畫面另外開放。','只開放一部分','單獨分享檔案'],
  en: ['Full access','Read and reply in every team, send tasks, stop runs and decide approvals, including new teams. Computer files and the screen are shared separately.','Allow only some things','Share files'],
  ja: ['すべて許可','すべてのチームの閲覧と返信、依頼・停止・承認ができます。新しいチームも含みます。パソコンのファイルと画面は別に許可します。','一部だけ許可','ファイルを個別に共有'],
} as const;
const fileCopy = {
  'zh-CN': ['分享团队文件', '只分享从工作文件夹选出的文件，每队最多 20 个。单个超过 200 MiB 时，手机只能看到名称和大小。文件变更后请重新选择。关闭连接会停止分享，已保存的副本会保留。','选文件','重新选择','停止分享','请先设置团队工作文件夹','未能更新文件分享。请从该团队的工作文件夹选择不同名的文档或图片，不含隐藏文件和链接。'],
  'zh-TW': ['分享團隊檔案', '只分享從工作資料夾選取的檔案，每隊最多 20 個。單一檔案超過 200 MiB 時，手機只能看到檔名和大小。變更後請重新選取。關閉連線會停止分享，已儲存的副本會保留。','選檔案','重新選取','停止分享','請先設定團隊工作資料夾','檔案分享未更新。請從團隊工作資料夾選取不同名的文件或圖片，不含隱藏檔和連結。'],
  en: ['Share team files','Choose up to 20 workspace files per team. Only the name and size are shared for files over 200 MiB. Select changed files again. Disconnecting ends access, but saved copies remain.','Choose files','Replace selection','Stop sharing','Set a team workspace first','Could not update sharing. Choose documents or images with different names in this workspace. Hidden files and links are excluded.'],
  ja: ['チームのファイルを共有','作業フォルダーからチームごとに20件まで選べます。200 MiB を超える場合は名前とサイズのみ表示します。変更後は再選択してください。接続を切ると共有が停止しますが、保存済みのコピーは残ります。','ファイルを選択','選択を変更','共有を停止','先に作業フォルダーを設定してください','共有を更新できません。作業フォルダー内の名前の異なる文書か画像を選んでください。隠しファイルやリンクは使えません。'],
} as const;

export function PhoneLink({ run, locale, devices = [], invitation, pairing, onReady, refreshKey }: {
  /** Read the link again when this changes; the QR code is hidden meanwhile. */
  refreshKey?: number;
  devices?: Device[];
  invitation?: Invitation | null;
  pairing?: ReactNode;
  onReady?: (ready: boolean) => void;
  run: NonNullable<DevicesBridge['phoneLink']>;
  locale: Locale;
}) {
  const blocked = useDispatchBlocked();
  const [start,stop,hint,error,pin] = labels[locale];
  const [explain,enable,disable,accessError] = accessLabels[locale];
  const [shareHint,shareTitle,noRooms] = sharing[locale];
  const [filesTitle,filesHint,choose,replace,revoke,needsFolder,filesError] = fileCopy[locale];
  const [state,setState] = useState<ListenerState>({ enabled: false });
  const [busy,setBusy] = useState(true);
  const [failed,setFailed] = useState<'link'|'files'|null>(null);
  const deviceKey = devices.map(d => [d.id, d.generation].join(':')).join(',');
  useEffect(() => {
    let active = true;
    setBusy(true);
    void run('read').then(r => { if (active) setState(r.ok ? r.data : { enabled: false }); })
      .catch(() => { if (active) setState({ enabled: false }); })
      .finally(() => { if (active) setBusy(false); });
    return () => { active = false; };
  },[run, deviceKey, refreshKey]);
  useEffect(() => { onReady?.(state.enabled && !busy); }, [state.enabled, busy, onReady]);
  const sharedBy = (d: Device, room: string) => state.enabled && !!state.shared?.some(s =>
    s.deviceId === d.id && s.generation === d.generation && s.room === room);
  const permitted = (d:Device,room:string,scope:PhoneScope) => state.enabled && !!state.permissions?.some(p=>
    p.deviceId===d.id && p.generation===d.generation && p.room===room && p.scope===scope);
  const [fullTitle,fullHint,someTitle,filesOnly] = fullCopy[locale];
  const isFull = (d: Device) => state.enabled && !!state.full?.includes(d.id);
  async function openAll(device: Device) {
    setBusy(true);
    setFailed(null);
    try {
      const answer = await run({deviceId:device.id, generation:device.generation, all:true, allow:!isFull(device)});
      if (answer.ok) setState(answer.data);
      else setFailed('link');
    } catch { setFailed('link'); } finally { setBusy(false); }
  }
  async function toggle(device?: Device, room?: string, files?: boolean, scope?: PhoneScope) {
    setBusy(true);
    setFailed(null);
    const fail = files === undefined ? 'link' : 'files';
    try {
      const answer = await run(device && state.enabled
        ? {deviceId:device.id, generation:device.generation, ...(room && scope ? {room,scope,allow:!permitted(device,room,scope)} : room && files !== undefined ? {room,files:true as const,allow:files} : room ? {room,allow:!sharedBy(device,room)} : {allow:!state.writers?.includes(device.id)})}
        : state.enabled ? 'stop' : 'start');
      if (answer.ok) setState(answer.data);
      else setFailed(fail);
    } catch { setFailed(fail); } finally { setBusy(false); }
  }
  return <div className="dp-note">
    <button className="btn sm" type="button" disabled={busy} onClick={()=>void toggle()}>{state.enabled ? stop : start}</button>
    {failed && <p role="alert">{failed==='files' ? filesError : state.enabled ? accessError : error}</p>}
    {state.enabled && <>
      <p>{hint}</p>
      {invitation && <PairingQr locale={locale} ticket={{...invitation, address:state.address,pin:state.pin}} />}
    </>}
    {pairing}
    {state.enabled && <>
      <div>Tailscale · <code>{state.address}</code></div>
      <div>{pin} · <code>{state.pin.match(/.{4}/g)?.join(' ')}</code></div>
      {blocked && <p>{rights[locale][1]}</p>}
      {devices.map(device=><div className="dp-row dp-phone" key={device.id}>
        <span>{device.name} · <code>{shortFingerprint(device.fingerprint)}</code></span>
        <button type="button" role="switch" className={'dc-switch dp-full'+(isFull(device) ? ' on' : '')} aria-checked={isFull(device)} aria-label={fullTitle+' · '+device.name}
          disabled={busy} onClick={()=>void openAll(device)}><span /></button>
        <p className="dp-full-hint"><b>{fullTitle}</b> {fullHint}</p>
        <details className="dp-file-list dp-some">
        <summary>{isFull(device) ? filesOnly : someTitle}</summary>
        {!isFull(device) && <>
        <p>{explain} {rights[locale][0]}</p>
        <button className="btn sm" type="button" disabled={busy} onClick={()=>void toggle(device)}>
          {state.writers?.includes(device.id) ? disable : enable}
        </button>
        <p>{shareHint}</p>
        <fieldset className="dp-share" disabled={busy}>
          <legend>{shareTitle}</legend>
          {!state.rooms?.length && <span>{noRooms}</span>}
          {state.rooms?.map(room=><label key={room.ref}>
            <input type="checkbox" checked={sharedBy(device,room.ref)}
              onChange={()=>void toggle(device,room.ref)} />
            <span>{room.name}</span><code>#{room.ref.slice(-6)}</code>
          </label>)}
        </fieldset>
        {(['members','history','inbox','tasks','submissions','memory','usage','upload'] as const).map(scope=>
          (scope!=='upload' || state.writers?.includes(device.id)) && <details className="dp-file-list" key={scope}>
          <summary>{permitWords[locale][scope]}</summary>
          <fieldset className="dp-share" disabled={busy}>
            {state.rooms?.map(room=><div key={room.ref}>
              <label><input type="checkbox" disabled={scope==='history' && !sharedBy(device,room.ref)} checked={permitted(device,room.ref,scope)} onChange={()=>void toggle(device,room.ref,undefined,scope)} />
              <span>{room.name}</span><code>#{room.ref.slice(-6)}</code>
            </label>
              {scope==='inbox' && permitted(device,room.ref,scope) && state.writers?.includes(device.id) &&
                <div className="dp-inbox-actions">{inboxActions.map(action=><label key={action}>
                  <input type="checkbox" checked={permitted(device,room.ref,action)} onChange={()=>void toggle(device,room.ref,undefined,action)} />
                  <span>{permitWords[locale][action]}</span>
                </label>)}</div>}
            </div>)}
          </fieldset>
        </details>)}
        </>}
        <details className="dp-file-list">
          <summary>{filesTitle} ({state.fileShares?.filter(g=>g.deviceId===device.id && g.generation===device.generation)
            .reduce((n,g)=>n+g.names.length,0) ?? 0})</summary>
          <p>{filesHint}</p>
          {!state.rooms?.length && <span>{noRooms}</span>}
          {state.rooms?.map(room=>{
            const shared = state.fileShares?.find(g=>g.deviceId===device.id && g.generation===device.generation && g.room===room.ref);
            return <div className="dp-file-team" key={room.ref}>
              <span>{room.name} <code>#{room.ref.slice(-6)}</code></span>
              {room.canShareFiles ? <button type="button" className="btn sm" disabled={busy}
                onClick={()=>void toggle(device,room.ref,true)}>{shared ? replace : choose}</button> : <small>{needsFolder}</small>}
              {shared && <>
                <button type="button" className="btn sm" disabled={busy} onClick={()=>void toggle(device,room.ref,false)}>{revoke}</button>
                <small>{shared.names.join(' · ')}</small>
              </>}
            </div>;
          })}
        </details>
        </details>
      </div>)}
    </>}
  </div>;
}
