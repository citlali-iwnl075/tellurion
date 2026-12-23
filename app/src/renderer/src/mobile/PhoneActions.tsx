import { useState } from 'react';
import type { Locale } from '@/i18n';
import type { PhoneLane } from '../../../../../protocol/index';
import { validTask } from './link';

export const actionCopy = {
  'zh-CN': ['已连接 · 可派工和审批','下达任务','任务内容','发送任务','停止本轮','这位伙伴在本频道排队的任务也会停止。','确认停止','取消','已发送任务。','已停止本轮。','不确定有没有生效，先到电脑上看一下。不会自动重发。','正在提交…','太长了，中文最多约 250 字。','没送出去。确认电脑上还开着这台手机的派工权限，再刷新进度。'],
  'zh-TW': ['已連線 · 可派工和審批','下達任務','任務內容','傳送任務','停止本輪','這位夥伴在本頻道排隊的任務也會停止。','確認停止','取消','已傳送任務。','已停止本輪。','不確定有沒有生效，先到電腦上看一下。不會自動重送。','正在送出…','太長了，中文最多約 250 字。','沒送出去。確認電腦上還開著這台手機的派工權限，再重新整理進度。'],
  en: ['Connected · Tasks and approvals','Assign a task','Task details','Send task','Stop this turn','This also stops queued tasks for this partner in this channel.','Confirm stop','Cancel','Task sent.','Turn stopped.','Result unknown. Check on the computer. No automatic retry.','Submitting…','Too long. Keep it under about 760 English characters.','Not submitted. Check access and refresh the task status.'],
  ja: ['接続済み · 依頼と承認が可能','タスクを依頼','タスク内容','送信','今回の実行を停止','このチャンネルでこのメンバーの待機中タスクも停止します。','停止を確定','キャンセル','送信しました。','停止しました。','結果は不明です。パソコンで確認してください。自動再送はありません。','送信中…','長すぎます。日本語は約 250 文字までです。','送信できませんでした。権限と進捗を確認してください。'],
};

type Props = {
  locale: Locale;
  lane: PhoneLane;
  disabled: boolean;
  submit: (lane: PhoneLane, action: 'send'|'stop', text: string) => void;
};

function StopTurn({ locale, lane, disabled, submit }: Props) {
  const [confirm, setConfirm] = useState(false);
  const [,,,,stop,hint,yes,no] = actionCopy[locale];
  if (!confirm) return <button type="button" className="phone-stop" disabled={disabled} onClick={()=>setConfirm(true)}>{stop}</button>;
  return <div className="phone-stop-confirm">
    <p>{hint}</p>
    <button type="button" className="phone-stop" disabled={disabled} onClick={()=>submit(lane,'stop','')}>{yes}</button>
    <button type="button" onClick={()=>setConfirm(false)}>{no}</button>
  </div>;
}

export function PhoneActions(props: Props) {
  const { locale, lane, disabled, submit } = props;
  const [text,setText] = useState('');
  const [expanded,setExpanded] = useState(false);
  const [,assign,details,send] = actionCopy[locale];
  return <div className="phone-actions">
    <strong>{lane.name}</strong>
    {lane.runId && <StopTurn {...props} key={lane.version} />}
    <details open={expanded}>
      <summary onClick={event=>{event.preventDefault();setExpanded(value=>!value);}}>{assign}</summary>
      {expanded && <>
        <label>{details}<textarea rows={3} autoComplete="off" maxLength={768} value={text} onChange={e=>setText(e.target.value)} /></label>
        {text.trim() && !validTask(text) && <p>{actionCopy[locale][12]}</p>}
        <button type="button" className="mobile-back" disabled={disabled || !validTask(text)}
          onClick={()=>submit(lane,'send',text)}>{send}</button>
      </>}
    </details>
  </div>;
}
