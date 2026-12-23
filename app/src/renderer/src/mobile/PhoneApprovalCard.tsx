import { useEffect, useState } from 'react';
import type { Locale } from '@/i18n';
import type { PhoneApproval, PhoneLane } from '../../../../../protocol/index';

export const decisionCopy = {
  'zh-CN': ['等你决定','截止','拒绝','允许一次','请先在电脑核对同编号的完整操作。手机不显示参数、路径或文件内容。','已核对，允许一次','取消','已允许一次。','已拒绝。'],
  'zh-TW': ['等你決定','截止','拒絕','允許一次','請先在電腦核對同編號的完整操作。手機不顯示參數、路徑或檔案內容。','已核對，允許一次','取消','已允許一次。','已拒絕。'],
  en: ['Your decision','Expires','Deny','Allow once','Check the full action with the same ID on your computer. Arguments, paths and file contents are hidden here.','Checked, allow once','Cancel','Allowed once.','Denied.'],
  ja: ['承認待ち','期限','拒否','今回のみ許可','パソコンで同じ番号の操作を確認してください。引数・パス・ファイルの内容は非表示です。','確認して今回のみ許可','キャンセル','今回のみ許可しました。','拒否しました。'],
};
const labels: Record<PhoneApproval['hint'], Record<Locale,string>> = {
  'git-status': {'zh-CN':'查看 Git 状态','zh-TW':'查看 Git 狀態',en:'Check Git status',ja:'Git の状態を確認'},
  'git-diff': {'zh-CN':'查看 Git 差异','zh-TW':'查看 Git 差異',en:'View Git changes',ja:'Git の差分を表示'},
  build: {'zh-CN':'运行构建命令','zh-TW':'執行建置指令',en:'Run a build',ja:'ビルドを実行'},
  test: {'zh-CN':'运行测试命令','zh-TW':'執行測試指令',en:'Run tests',ja:'テストを実行'},
  command: {'zh-CN':'执行命令','zh-TW':'執行指令',en:'Run a command',ja:'コマンドを実行'},
  write: {'zh-CN':'新增或覆盖文件','zh-TW':'新增或覆寫檔案',en:'Create or overwrite a file',ja:'ファイルの作成・上書き'},
  edit: {'zh-CN':'修改文件','zh-TW':'修改檔案',en:'Edit a file',ja:'ファイルを編集'},
  files: {'zh-CN':'更改文件','zh-TW':'變更檔案',en:'Change files',ja:'ファイルを変更'},
  other: {'zh-CN':'其他工具操作','zh-TW':'其他工具操作',en:'Other tool action',ja:'その他のツール操作'},
};

type Props = {
  lane: PhoneLane;
  card: PhoneApproval;
  locale: Locale;
  disabled: boolean;
  submit(lane: PhoneLane, action:'allow'|'deny', text:string, card:PhoneApproval): void;
};

export function PhoneApprovalCard({lane,card,locale,disabled,submit}: Props) {
  const [checking,setChecking] = useState(false);
  // A double tap on the initial choice must never confirm the new button.
  const [ready,setReady] = useState(false);
  useEffect(()=>{
    if (!checking) return;
    const timer = setTimeout(()=>setReady(true),600);
    return ()=>clearTimeout(timer);
  },[checking]);
  const [title,until,no,yes,notice,confirmed,cancel] = decisionCopy[locale];
  if (card.expiresAt <= Date.now()) return null;
  return <div className="phone-approval">
    <b>{title}</b> <code>#{card.id.slice(0,8)}</code>
    <div><bdi>{lane.name}</bdi> · {labels[card.hint][locale]}</div>
    <small>{until} {new Date(card.expiresAt).toLocaleTimeString(locale)}</small>
    {checking && <p>{notice}</p>}
    <div className="phone-choices">
      {checking ? <>
        <button type="button" onClick={()=>{ setChecking(false); setReady(false); }}>{cancel}</button>
        <button type="button" disabled={disabled || !ready} onClick={()=>submit(lane,'allow','',card)}>{confirmed}</button>
      </> : <>
        <button type="button" disabled={disabled} onClick={()=>submit(lane,'deny','',card)}>{no}</button>
        <button type="button" disabled={disabled} onClick={()=>setChecking(true)}>{yes}</button>
      </>}
    </div>
  </div>;
}
