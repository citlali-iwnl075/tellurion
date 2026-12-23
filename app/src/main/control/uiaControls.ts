import { randomUUID } from 'node:crypto';
import type { UiaWriteCall } from '../../../../protocol/control.mjs';
import type { Target } from './desktopRun';
import type { HelperControl } from './windowsHelper';
import { isSensitiveWindow, SENSITIVE_TEXT } from './windowsHelper';

export type UiaControl = Readonly<HelperControl & {runtime:string; role:'button'|'textbox'}>;
export type UiaListing = {
  readonly controls:string;
  resolve(id:string):UiaControl|undefined;
};
export type UiaAction =
  | {readonly operation:'desktop_click'; readonly control:UiaControl}
  | {readonly operation:'desktop_type'; readonly control:UiaControl; readonly text:string};

const unsafe=/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u;
const secret=/https?:|@|[0-9]{6}|[a-zA-Z0-9_-]{24}|token|secret|api.?key|密钥|验证码|驗證碼|私钥|私鑰|one.time.code|\b(?:otp|pin|cvv|cvc)\b/i;
const protectedField=/(?:sign[ -]?in|log[ -]?in|passkey|password|authorization|authenticate|security code|sign[ -]?up|recovery|账户|帐号|账号|帳號|帳戶|登录|登入|認證|验证|同意并|银行卡|信用卡|轉帳|转账|购买|購買|结账|結帳|授权|授權|確認付款|承認|パスワード|認証|支払)/i;
const commandSurface=/\b(?:terminal|powershell|pwsh|cmd|wscript|cscript|mshta|regedit|bash|zsh|wsl|conhost|windowsterminal|openconsole|mintty|run|command|devtools|console|address bar)\b|控制台|命令|终端|終端|运行|執行|地址栏|網址列|开发者工具|開發人員工具|ターミナル/i;
const privateProgram=/^(?:electron|systemsettings|taskmgr|mmc|regedt32|rundll32|wt|credentialuibroker|logonui|securityhealthsystray|keepass\w*|1password|bitwarden)\.exe$/i;
const keyOf=(c:HelperControl)=>c.role+'\n'+c.name.normalize('NFKC').trim().toLowerCase();
const eligible=(s:string)=>!unsafe.test(s) && ![SENSITIVE_TEXT,secret,protectedField,commandSurface].some(r=>r.test(s.normalize('NFKC')));

export function acceptsUia(t:Target):boolean {
  return !isSensitiveWindow(t) && !t.minimized && !privateProgram.test(t.program) &&
    ![t.program,t.title].some(s=>unsafe.test(s) || protectedField.test(s.normalize('NFKC')) || commandSurface.test(s.normalize('NFKC')));
}

export function safeLiteral(s:string):boolean {
  if (!s.trim() || [...s].length>2048 || unsafe.test(s)) return false;
  const normalized=s.normalize('NFKC');
  // No command, file, link, pasted secret or invisible second line. Never trim,
  // decode, expand or append anything to a permitted literal.
  return !/(?:[a-z][a-z\d+.-]*:\/\/|(?:javascript|data|file|mailto|shell|vbscript|ms-settings):|[a-z]:[\\/]|\\\\|^(\s|["'])*(?:~?\/|\.\.?[\\/])|<script\b|(?:^|\s)(?:cmd|powershell|pwsh|wscript|cscript|mshta|bash|python|node)(?:\.exe)?\s+[-/]|(?:api[_ -]?key|password|bearer|token|secret)\s*[:= ]\s*\S|(?:sk|ghp|github_pat|xox[baprs])[-_][a-z0-9_-]{8,})/i.test(normalized);
}

function allowed(c:HelperControl,t:Target):c is UiaControl {
  return !!c.runtime && /^-?\d{1,10}(?:\.-?\d{1,10}){0,23}$/.test(c.runtime) &&
    (c.role==='button' || c.role==='textbox') &&
    [c.x,c.y,c.w,c.h].every(Number.isSafeInteger) && c.w>=2 && c.h>=2 &&
    c.x>=t.x && c.y>=t.y && c.x+c.w<=t.x+t.width && c.y+c.h<=t.y+t.height;
}

// Addresses and coordinates remain private. IDs are random even if the next
// observation happens to return exactly the same controls in the same order.
export function listUiaControls(t:Target,raw:readonly HelperControl[],canAct:boolean):UiaListing {
  const byId=new Map<string,UiaControl>();
  const issue=canAct && acceptsUia(t);
  const visible=raw.filter(c=>/^(button|checkbox|radio|menuitem|tab|combobox|textbox)$/.test(c.role) &&
    c.name.trim() && c.name.length<=80 && eligible(c.name) && (c.role!=='textbox' || (issue && allowed(c,t))));
  const counts=new Map<string,number>();
  for (const c of visible) {
    for (const key of [keyOf(c),c.runtime]) if (key) counts.set(key,(counts.get(key)??0)+1);
  }
  const labels=visible.slice(0,60).map(c=>{
    const label={role:c.role,name:c.name};
    if (!issue || !allowed(c,t) || counts.get(keyOf(c))!==1 || counts.get(c.runtime)!==1) return label;
    const controlId=randomUUID();
    byId.set(controlId,Object.freeze({role:c.role,name:c.name,x:c.x,y:c.y,w:c.w,h:c.h,runtime:c.runtime}));
    return {...label,controlId,action:c.role==='button'?'desktop_click':'desktop_type'};
  });
  return Object.freeze({controls:JSON.stringify(labels),resolve:(id:string)=>byId.get(id)});
}

export function bindUiaAction(list:UiaListing,call:UiaWriteCall):UiaAction|null {
  const control=list.resolve(call.arguments.controlId);
  if (!control) return null;
  if (call.name==='desktop_click')
    return control.role==='button' ? Object.freeze({operation:call.name,control}) : null;
  return control.role==='textbox' && safeLiteral(call.arguments.text)
    ? Object.freeze({operation:call.name,control,text:call.arguments.text}) : null;
}

// The immutable text is displayed separately to the local user only. The
// durable approval summary contains neither input text nor native identifiers.
export function uiaSummary(t:Target,action:UiaAction):string|null {
  const what=action.operation==='desktop_click'?'点击按钮':'填写空白输入框';
  const suffix=action.operation==='desktop_type'?' · '+[...action.text].length+' 个字，不按回车':'';
  const summary=t.program+' · '+what+'「'+action.control.name+'」'+suffix;
  return !unsafe.test(summary) && Buffer.byteLength(summary)<=512 ? summary : null;
}
