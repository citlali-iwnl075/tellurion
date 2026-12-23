import { useState } from 'react';
import type { Locale } from '@/i18n';
import { PHONE_FILE_BYTES, PHONE_TRANSFER_BYTES, previewText, type PhoneFile } from '../../../shared/phone/files';

export const fileWords = {
  'zh-CN': ['团队文件','预览文字','保存副本','超过 4 MiB，请到电脑查看。','收起文字','文件已变更、分享已停止或连接已断开。请在电脑上检查后重试。','正在读取…','副本已保存。','已取消保存。','无法读取文字，可尝试保存副本。','空文件','请更新手机版后再保存。','无法保存，请检查保存位置。'],
  'zh-TW': ['團隊檔案','預覽文字','儲存副本','超過 4 MiB，請到電腦查看。','收合文字','檔案已變更、分享已停止或連線中斷。請在電腦檢查後重試。','讀取中…','副本已儲存。','已取消儲存。','無法讀取文字，可嘗試儲存副本。','空檔案','請更新手機版後再儲存。','無法儲存，請檢查儲存位置。'],
  en: ['Team files','Preview text','Save a copy','Over 4 MiB. View on your computer.','Hide text','File changed, access ended or connection lost. Check the computer and try again.','Reading…','Copy saved.','Save canceled.','Cannot preview this text. Try saving a copy.','Empty file','Update the mobile app to save files.','Cannot save. Check the destination.'],
  ja: ['チームのファイル','テキストを表示','コピーを保存','4 MiB を超えるためパソコンで確認してください。','閉じる','ファイルの変更、共有停止、または接続切れです。パソコンを確認してください。','読み込み中…','コピーを保存しました。','保存をキャンセルしました。','テキストを表示できません。コピーを保存してください。','空のファイル','保存にはアプリの更新が必要です。','保存できません。保存先を確認してください。'],
} as const;

export type GetFile = (room:string, file:PhoneFile, preview:boolean, report:(message:string)=>void)=>Promise<string | null>;

function size(bytes:number,cap:number) {
  // Do not round an over-limit file down to the downloadable size.
  const limit = cap/(1024*1024);
  const mib = (bytes/(1024*1024)).toFixed(2);
  if (bytes > cap && Number(mib) === limit) return '> ' + limit + ' MiB';
  return bytes < 1024 ? bytes + ' B' : bytes < 1024*1024 ?
    (bytes/1024).toFixed(1) + ' KiB' : mib + ' MiB';
}

// Keep a single preview, mounted only while this device has this exact list.
// Never interpret text as markup, Markdown, a URL, or an interactive card.
export function PhoneFiles({files,room,locale,getFile,disabled,chunked}: {
  files:PhoneFile[]; room:string; locale:Locale; getFile:GetFile; disabled:boolean; chunked?:boolean;
}) {
  const cap=chunked ? PHONE_TRANSFER_BYTES : PHONE_FILE_BYTES;
  const [title,preview,save,large,hide] = fileWords[locale];
  const [text,setText] = useState<{ref:string;value:string} | null>(null);
  const [note,setNote] = useState<{ref:string;message:string} | null>(null);
  const status = (f:PhoneFile) => (message:string)=>setNote(message ? {ref:f.ref,message} : null);
  async function show(file:PhoneFile) {
    setNote(null);
    setText(null);
    if (text?.ref === file.ref) return;
    const value = await getFile(room,file,true,status(file));
    if (value !== null) setText({ref:file.ref,value});
  }
  return <section aria-label={title} className="phone-files">
    <h3 className="phone-board-title">{title} · {files.length}</h3>
    {files.map(f=><div className="phone-file" key={f.ref}>
      <span><bdi>{f.name}</bdi> <small>{size(f.bytes,cap)}</small></span>
      {f.bytes > cap ? <p>{chunked ? large.replace('4 MiB','200 MiB') : large}</p> : <div>
        {previewText(f) && <button type="button" disabled={disabled} aria-expanded={text?.ref===f.ref}
          onClick={()=>void show(f)}>{text?.ref===f.ref ? hide : preview}</button>}
        <button type="button" disabled={disabled} onClick={()=>void getFile(room,f,false,status(f))}>{save}</button>
      </div>}
      {note?.ref===f.ref && <p role="status">{note.message}</p>}
      {text?.ref===f.ref && <pre dir="auto">{text.value || fileWords[locale][10]}</pre>}
    </div>)}
  </section>;
}
