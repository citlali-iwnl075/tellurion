import type { Locale } from '@/i18n';
import type { UploadDraft } from './phoneTransfer';

export const uploadWords = {
  'zh-CN': ['选附件','上传','继续上传','已就绪，发送时附上','移除附件','可选文档、图片或视频，单个 1 B～200 MiB。','传输中断，请检查连接和授权后重试。','授权已变更或附件已过期，请移除后重新选择。','正在下载','队内附件','更换附件','本次只发送一个附件。上传后 20 分钟内请发送，退出后需重新选择。'],
  'zh-TW': ['選附件','上傳','繼續上傳','已就緒，傳送時附上','移除附件','可選文件、圖片或影片，單一檔案 1 B～200 MiB。','傳輸中斷，請檢查連線與授權後重試。','授權已變更或附件已過期，請移除後重新選擇。','正在下載','隊內附件','更換附件','每次傳送一個附件。上傳後 20 分鐘內請傳送，退出後需重新選擇。'],
  en:['Choose file','Upload','Resume upload','Ready to attach','Remove file','Select a document, image or video from 1 B to 200 MiB.','Transfer paused. Check connection and access, then retry.','Access changed or upload expired. Remove it and select again.','Downloading','Team attachment','Replace file','One file per message. Send within 20 minutes of upload. Select again after closing.'],
  ja:['添付を選択','アップロード','再開','送信時に添付します','添付を外す','文書・画像・動画を選択（1 B～200 MiB）。','転送を中断しました。接続と権限を確認し再試行してください。','権限の変更または期限切れです。添付を外して再選択してください。','ダウンロード中','チームの添付','ファイルを変更','1 回につき 1 件。アップロード後 20 分以内に送信してください。終了後は再選択が必要です。'],
} as const;

export function PhoneUploadBox({ locale, draft, allowed, invalid, busy, choose, remove, transfer, percent, error }: {
  locale:Locale; draft:UploadDraft | null; allowed:boolean; invalid:boolean; busy:boolean; choose:()=>void;
  remove:()=>void; transfer:()=>void; percent:number; error:string;
}) {
  const c=uploadWords[locale];
  if (!allowed && !draft) return null;
  if (allowed && !draft && !error) return <button type="button" disabled={busy} className="pt-add-file"
    aria-label={c[0]} title={c[5]} onClick={choose}>
    <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" aria-hidden="true">
      <path d="M20.2 11.1 11.7 20A6 6 0 0 1 3.2 11.5l9-9a4 4 0 0 1 5.7 5.7l-9.2 9.2a2 2 0 0 1-2.8-2.8L14.2 6"/>
    </svg>
  </button>;
  return <fieldset className="phone-up" disabled={busy}>
    <legend>{c[9]}</legend>
    {draft && <div>
      <bdi>{draft.file.name}</bdi> · {Math.max(0.01,draft.file.size/1048576).toFixed(2)} MiB
      <div><progress max={100} value={percent} aria-label={c[1]}/> {percent}%</div>
      <small role="status">{invalid ? c[7] : draft.ready ? c[3] : c[11]}</small>
    </div>}
    {allowed && !busy && !draft?.ready && !invalid && draft && <button type="button" onClick={transfer}>{draft.handle ? c[2] : c[1]}</button>}
    {allowed && <button type="button" onClick={choose}>{draft ? c[10] : c[0]}</button>}
    {draft && <button type="button" onClick={remove}>{c[4]}</button>}
    {!draft && <small>{c[5]}</small>}
    {error && <p role="alert">{error}</p>}
  </fieldset>;
}
