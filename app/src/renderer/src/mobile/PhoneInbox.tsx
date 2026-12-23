import { useEffect, useRef, useState, type ReactNode } from 'react';
import { PhoneRoomPanel, type PanelMode } from './PhoneRoomPanel';

import type { Locale } from '@/i18n';
import type { PhoneInboxAction } from '../../../../../protocol/index';
import { validTask } from './link';
import type { InboxItem, InboxDecision, InboxView } from '../../../shared/phone/wire';
import { phoneTeamCopy } from './phoneTeamCopy';

const closeInbox = { 'zh-CN':'收起给你的面板', 'zh-TW':'收起給你的面板', en:'Close inbox', ja:'受信トレイを閉じる' };

const words={
  'zh-CN':{question:'提问',notice:'值班通知',summary:'未读总结',proposal:'任务提议',unsupported:'请到电脑查看',
    unshared:'未分享',unavailable:'暂时读不到',partial:'仅显示部分，请到电脑查看其余内容。',expired:'有审批已过期',ready:'已全部处理',pending:'待查看',pc:'请在电脑上决定'},
  'zh-TW':{question:'提問',notice:'值班通知',summary:'未讀總結',proposal:'任務提議',unsupported:'請到電腦查看',
    unshared:'未分享',unavailable:'暫時讀不到',partial:'僅顯示部分，請到電腦查看其餘內容。',expired:'有審批已過期',ready:'已全部處理',pending:'待查看',pc:'請在電腦上決定'},
  en:{question:'Question',notice:'Duty update',summary:'Unread summary',proposal:'Task proposal',unsupported:'View on computer',
    unshared:'Not shared',unavailable:'Unavailable',partial:'Only some items are shown. Check your computer for the rest.',expired:'Expired approval',ready:'All caught up',pending:'To read',pc:'Decide on computer'},
  ja:{question:'質問',notice:'当番からの通知',summary:'未読のまとめ',proposal:'タスクの提案',unsupported:'パソコンで確認',
    unshared:'未共有',unavailable:'取得できません',partial:'一部のみ表示しています。残りはパソコンで確認してください。',expired:'期限切れの承認あり',ready:'確認済み',pending:'未確認',pc:'パソコンで判断してください'},
};

export const inboxFeedback={
  'zh-CN':{answer:'回复已发送',
    dismiss:'已设为无需回复',
    ackNote:'已确认通知',
    readSummary:'这份总结已标为已读'},
  'zh-TW':{answer:'回覆已送出',
    dismiss:'已設為無需回覆',
    ackNote:'已確認通知',
    readSummary:'這份總結已標為已讀'},
  'en':{answer:'Reply sent',
    dismiss:'Dismissed without reply',
    ackNote:'Notice acknowledged',
    readSummary:'This summary is marked as read'},
  'ja':{answer:'回答を送信しました',
    dismiss:'返信不要にしました',
    ackNote:'通知を確認しました',
    readSummary:'このまとめを既読にしました'},
};
const decisions={
  'zh-CN':{answer:'回复提问',
    dismiss:'无需回复',
    ackNote:'确认通知',
    readSummary:'标为已读',
    placeholder:'回复内容',
    wake:'发送后只会唤醒提问人，可能消耗额度。',
    quiet:'此操作不会唤醒伙伴。',
    send:'确认发送',
    cancel:'取消',
    confirm:'确认',
    long:'回复太长，请缩短后再发。'},
  'zh-TW':{answer:'回覆提問',
    dismiss:'無需回覆',
    ackNote:'確認通知',
    readSummary:'標為已讀',
    placeholder:'回覆內容',
    wake:'送出後只會喚醒提問者，可能消耗額度。',
    quiet:'這個操作不會喚醒夥伴。',
    send:'確認送出',
    cancel:'取消',
    confirm:'確認',
    long:'回覆太長，請縮短後再送出。'},
  'en':{answer:'Reply',
    dismiss:'No reply needed',
    ackNote:'Acknowledge',
    readSummary:'Mark as read',
    placeholder:'Your reply',
    wake:'Only the person asking will be called. This may use quota.',
    quiet:'This will not wake any partner.',
    send:'Send reply',
    cancel:'Cancel',
    confirm:'Confirm',
    long:'Shorten your reply to send it.'},
  'ja':{answer:'回答する',
    dismiss:'返信不要',
    ackNote:'通知を確認',
    readSummary:'既読にする',
    placeholder:'回答内容',
    wake:'質問者だけを呼び出します。利用枠を消費することがあります。',
    quiet:'メンバーは呼び出されません。',
    send:'送信する',
    cancel:'キャンセル',
    confirm:'確定',
    long:'回答を短くしてください。'},
};

type WriteProps={locale:Locale;room?:string;disabled?:boolean;decide?(input:InboxDecision):void};
function Controls({locale,item,room,disabled,decide}:WriteProps & {item:InboxItem}) {
  const labels=decisions[locale];
  const [action,choose]=useState<PhoneInboxAction>();
  const [text,setText]=useState('');
  const [ready,setReady]=useState(false);
  useEffect(()=>{
    if (!action) return;
    // A second tap on the initial action must not send it immediately.
    const timer=setTimeout(()=>setReady(true),600);
    return ()=>clearTimeout(timer);
  },[action]);
  if (!item.actions?.length || !decide || !room || !item.version) return null;
  const answer=action==='answer';
  const tooLong=!!text.trim() && !validTask(text);
  return <div className="pt-decisions">
    {action && <>
      {answer && <>
        {item.options && <div className="pt-options">{item.options.map((s,i)=>
          <button type="button" key={i} onClick={()=>setText(s)}>{s}</button>)}</div>}
        <textarea rows={2} maxLength={768} aria-label={labels.placeholder} placeholder={labels.placeholder}
          value={text} onChange={e=>setText(e.currentTarget.value)}/>
        {tooLong && <small role="alert">{labels.long}</small>}
      </>}
      <small>{answer ? labels.wake : labels.quiet}</small>
    </>}
    <div className="pt-options">
      {action ? <>
        <button type="button" onClick={()=>{choose(undefined);setReady(false);}}>{labels.cancel}</button>
        <button type="button" className="pt-confirm" disabled={disabled || !ready || (answer && !validTask(text))}
          onClick={()=>decide({room,id:item.id,version:item.version!,action,text:answer?text:''})}>
          {answer ? labels.send : labels.confirm+' · '+labels[action]}
        </button>
      </> : item.actions.map(a=>
        <button type="button" key={a} disabled={disabled} onClick={()=>choose(a)}>{labels[a]}</button>)}
    </div>
  </div>;
}

type Props = WriteProps & {
  mode?:PanelMode; view?:InboxView; approvals:ReactNode; approvalCount:number;
  truncated:boolean; expired?:boolean; saving:boolean;
};

export function PhoneInbox({mode='tab',locale,view,approvals,approvalCount,truncated,expired,saving,room,decide,disabled}:Props) {
  const [open,setOpen]=useState(false);
  const toggle=useRef<HTMLButtonElement>(null);
  const c=phoneTeamCopy[locale];
  const w=words[locale];
  const count=view?.items.length ?? 0;
  const partial=view?.status==='partial' || (view && truncated);
  const expandable=!!(count || approvalCount || partial);
  const status=view && (view.status==='unshared' || view.status==='unavailable' ? w[view.status] :
    count ? w.pending+' '+count+(partial?'+':'') : partial ? w.unsupported : !approvalCount && !expired ? w.ready : '');
  // An uncertain reply temporarily clears the cards until the next signed read.
  // Preserve the choice to view the inbox, never its stale controls.
  useEffect(()=>{
    if (!expandable && view?.status!=='unavailable') setOpen(false);
  },[expandable,view?.status]);
  return <div className="pt-inbox" data-inbox={expandable && open ? mode : undefined}>
    <button ref={toggle} type="button" disabled={!expandable || saving} aria-expanded={expandable && open}
      onClick={()=>setOpen(v=>!v)}>
      <b>{c.inbox}</b>
      <span>{[status, (approvalCount || (!view && !expired && !truncated)) ? c.approvals+' '+approvalCount : '', expired && w.expired].filter(Boolean).join(' · ')}</span>
      {expandable && <svg viewBox="0 0 24 24" aria-hidden="true"><path d="m6 9 6 6 6-6"/></svg>}
    </button>
    {expandable && open && <PhoneRoomPanel title={c.inbox} mode={mode} label={closeInbox[locale]} saving={saving}
      close={()=>{setOpen(false);toggle.current?.focus({preventScroll:true});}}>
      <div className="pt-cards">
      {approvalCount>0 && approvals}
      {partial && <small>{w.partial}</small>}
      {view?.items.map(item=><article key={item.id} className="pt-letter">
        <header><b>{w[item.kind]}</b>{item.name && <bdi>{item.name}</bdi>}</header>
        {item.body && <p dir="auto">{item.body}</p>}
        {item.options && <ul>{item.options.map((o,i)=><li key={i}>{o}</li>)}</ul>}
        {item.kind==='proposal' && <small>{w.pc}</small>}
        {item.actions && <Controls key={item.version+':'+item.actions.join()} locale={locale} item={item}
          room={room} disabled={disabled || saving} decide={decide}/>}
      </article>)}
      </div>
    </PhoneRoomPanel>}
  </div>;
}
