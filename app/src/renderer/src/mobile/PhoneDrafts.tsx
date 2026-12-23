import { useState } from 'react';
import type { Locale } from '@/i18n';
import type { DraftAct, PhoneDraft } from '../../../shared/phone/drafts';
import { validTask } from './link';
import { PhoneSheet } from './PhoneSheet';
import './phoneDrafts.css';

export const draftWords = {
  'zh-CN': { title: '草稿箱', hint: '伙伴忙完后由电脑一次送出', hold: '忙完再送', group: '{{n}} 条一起送出', now: '立刻送出', busy: '在忙，忙完再送', edit: '编辑', remove: '删除', save: '保存', cancel: '取消',
    up: '往前移', down: '往后移', all: '全体', files: '{{n}} 个附件', long: '太长了，请在电脑上编辑', refused: '没改成：这条可能正在送出，或者电脑上正在编辑', unsure: '没收到电脑的回应，请看一下草稿箱再决定', held: '已放进草稿箱', full: '没放进去：草稿箱最多 20 条，或者电脑存不下了',
    states: { sending: '正在送出', waits: '上次没送到，忙完会再送', failed: '没送出去，可以再试一次', changed: '收件人已经不在团队里', files: '附件已失效，再送时只送文字', storage: '电脑存不下了' } },
  'zh-TW': { title: '草稿箱', hint: '夥伴忙完後由電腦一次送出', hold: '忙完再送', group: '{{n}} 則一起送出', now: '立刻送出', busy: '在忙，忙完再送', edit: '編輯', remove: '刪除', save: '儲存', cancel: '取消',
    up: '往前移', down: '往後移', all: '全體', files: '{{n}} 個附件', long: '太長了，請在電腦上編輯', refused: '沒改成：這則可能正在送出，或者電腦上正在編輯', unsure: '沒收到電腦的回應，請看一下草稿箱再決定', held: '已放進草稿箱', full: '沒放進去：草稿箱最多 20 則，或者電腦存不下了',
    states: { sending: '正在送出', waits: '上次沒送到，忙完會再送', failed: '沒送出去，可以再試一次', changed: '收件人已經不在團隊裡', files: '附件已失效，再送時只送文字', storage: '電腦存不下了' } },
  en: { title: 'Drafts', hint: 'The computer sends them together when partners are free', hold: 'Send when free', group: 'Send these {{n}} now', now: 'Send now', busy: 'Busy: sends when free', edit: 'Edit', remove: 'Delete', save: 'Save', cancel: 'Cancel',
    up: 'Move up', down: 'Move down', all: 'Everyone', files: '{{n}} attachments', long: 'Too long to edit here. Use the computer', refused: 'Not changed. It may be on its way, or open on the computer', unsure: 'No answer from the computer. Check the drafts first', held: 'Added to drafts', full: 'Not added. Drafts hold up to 20, or the computer is out of room',
    states: { sending: 'Sending', waits: 'Did not arrive. Will be sent again when free', failed: 'Not sent. You can try again', changed: 'The recipient left the team', files: 'Attachments expired. Only the text will be sent', storage: 'The computer is out of room' } },
  ja: { title: '下書き箱', hint: '手が空いたらパソコンがまとめて送信します', hold: '空いたら送信', group: '{{n}} 件まとめて送信', now: '今すぐ送信', busy: '作業中。空いたら送信', edit: '編集', remove: '削除', save: '保存', cancel: 'キャンセル',
    up: '前へ移動', down: '後ろへ移動', all: '全員', files: '添付 {{n}} 件', long: '長いためパソコンで編集してください', refused: '変更できませんでした。送信中か、パソコンで編集中の可能性があります', unsure: 'パソコンから返事がありません。下書き箱を確認してください', held: '下書き箱に入れました', full: '入れられませんでした。下書きが 20 件に達したか、パソコンの空きがありません',
    states: { sending: '送信中', waits: '届きませんでした。手が空いたら再送します', failed: '送信できませんでした。もう一度試せます', changed: '宛先がチームにいません', files: '添付の期限切れ。本文だけ送信します', storage: 'パソコンの空きがありません' } },
} as const;

export type ChangeDrafts = (act: DraftAct) => Promise<boolean>;

export function PhoneDrafts({ drafts, members, locale, disabled, change }: {
  drafts: PhoneDraft[]; members: { id: string; name: string }[]; locale: Locale; disabled: boolean; change: ChangeDrafts;
}) {
  const c = draftWords[locale];
  const [open, setOpen] = useState(false);
  const [edit, setEdit] = useState<{ id: string; text: string } | null>(null);
  const [failed, setFailed] = useState('');
  if (!drafts.length && !open) return null;
  const act = async (input: DraftAct) => {
    setFailed('');
    const ok = await change(input);
    if (!ok) setFailed(c.refused);
    return ok;
  };
  const toWhom = (d: PhoneDraft) => d.to.length >= members.length ? c.all : d.to.map(id => members.find(m => m.id === id)?.name ?? id).join('、');
  return <>
    {!!drafts.length && <button type="button" className="pt-drafts" aria-haspopup="dialog" onClick={() => { setFailed(''); setOpen(true); }}>
      {c.title} <b>{drafts.length}</b>
    </button>}
    {open && <PhoneSheet title={c.title} onClose={() => { setOpen(false); setEdit(null); }}>
      <p className="pt-drafts-hint">{c.hint}</p>
      {failed && <p className="phone-compose-warn" role="alert">{failed}</p>}
      <ol className="pt-draft-list">
        {drafts.map((d, i) => {
          const fixed = d.state === 'sending' || d.state === 'waits';
          const editing = edit?.id === d.id;
          return <li key={d.id}>
            {editing ? <textarea autoFocus rows={3} maxLength={768} aria-label={c.edit} value={edit.text} onChange={e => setEdit({ id: d.id, text: e.target.value })} />
              : <p>{d.text}{d.clipped ? '…' : ''}</p>}
            <small>
              <span>{toWhom(d)}</span>
              {d.files ? <span>{c.files.replace('{{n}}', String(d.files))}</span> : null}
              {d.clipped ? <span>{c.long}</span> : null}
              {d.state ? <span data-bad={fixed ? undefined : ''}>{c.states[d.state]}</span> : null}
            </small>
            <div className="pt-draft-actions">
              {editing ? <>
                <button type="button" onClick={() => setEdit(null)}>{c.cancel}</button>
                <button type="button" disabled={disabled || !validTask(edit.text)} onClick={() => void act({ act: 'edit', id: d.id, text: edit.text }).then(ok => { if (ok) setEdit(null); })}>{c.save}</button>
              </> : <>
                <button type="button" disabled={disabled || d.state === 'sending'} onClick={() => void act({ act: 'send', id: d.id })}>{d.group ? c.group.replace('{{n}}', String(d.group)) : c.now}</button>
                <button type="button" disabled={disabled || fixed || !!d.clipped} onClick={() => setEdit({ id: d.id, text: d.text })}>{c.edit}</button>
                <button type="button" disabled={disabled || fixed} onClick={() => void act({ act: 'remove', id: d.id })}>{c.remove}</button>
                {drafts.length > 1 && <span>
                  <button type="button" aria-label={c.up} disabled={disabled || !i} onClick={() => void act({ act: 'move', id: d.id, index: i - 1 })}><svg viewBox="0 0 24 24" aria-hidden="true"><path d="m6 15 6-6 6 6" /></svg></button>
                  <button type="button" aria-label={c.down} disabled={disabled || i === drafts.length - 1} onClick={() => void act({ act: 'move', id: d.id, index: i + 1 })}><svg viewBox="0 0 24 24" aria-hidden="true"><path d="m6 9 6 6 6-6" /></svg></button>
                </span>}
              </>}
            </div>
          </li>;
        })}
      </ol>
    </PhoneSheet>}
  </>;
}
