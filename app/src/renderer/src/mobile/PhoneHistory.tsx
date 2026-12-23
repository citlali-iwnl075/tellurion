import type { Locale } from '@/i18n';
import type { HistoryPage } from '../../../shared/phone/wire';
import { AuthorFace } from './PhonePills';
import { lineText } from './LineText';

export const historyWords = {
  'zh-CN':['较早消息','较新消息','回到最新','本页没有可分享的文字。','已截短，完整内容请在电脑上看。','空闲','排队中','仅显示可分享的频道文字，部分敏感内容已省略。'],
  'zh-TW':['較早訊息','較新訊息','回到最新','這一頁沒有可分享的文字。','內容已截短，請到電腦上看全文。','閒置','排隊中','僅顯示可分享的頻道文字，部分敏感內容已省略。'],
  en:['Older','Newer','Latest','No shareable text on this page.','Shortened. Read the full message on your computer.','Idle','Queued','Shared channel text only. Some sensitive details are hidden.'],
  ja:['過去の投稿','新しい投稿','最新へ','共有できる本文がありません。','全文はパソコンで確認できます。','待機中','順番待ち','共有可能な本文のみ表示します。機密情報の一部は省略されます。'],
} as const;

export const toEndWords = {'zh-CN':'到底部','zh-TW':'到底部',en:'Scroll to the end',ja:'一番下へ'} as const;

export type Navigation = {older:()=>void; newer?:()=>void; latest?:()=>void};
export function PhoneHistory({page,locale,me,disabled,go}: {
  page:HistoryPage; locale:Locale; me:string; disabled:boolean; go:Navigation;
}) {
  const c=historyWords[locale];
  return <>
    <small>{c[7]}</small>
    <div className="pt-page">
      {page.older && <button type="button" data-land="end" disabled={disabled} onClick={go.older}>{c[0]}</button>}
    </div>
    {!page.lines.length && <p>{c[3]}</p>}
    {page.lines.slice().reverse().map(line=><div className="phone-line" data-own={line.own} key={line.key}>
      <div><AuthorFace name={line.own ? me : line.author} by={line.by} mark={line.mark} />
        <bdi><b>{line.own ? me : line.author}</b></bdi>
        <time>{new Date(line.time).toLocaleString(locale,{month:'numeric',day:'numeric',hour:'2-digit',minute:'2-digit'})}</time>
      </div>
      {line.quote && <blockquote dir="auto"><bdi>{line.quote.author}</bdi> · {line.quote.text}</blockquote>}
      <p dir="auto">{lineText(line.text)}</p>
      {line.clipped && <small>{c[4]}</small>}
    </div>)}
    <div className="pt-page">
      {go.newer && <button type="button" data-land="start" disabled={disabled} onClick={go.newer}>{c[1]}</button>}
      {go.latest && <button type="button" data-land="end" disabled={disabled} onClick={go.latest}>{c[2]}</button>}
    </div>
  </>;
}
