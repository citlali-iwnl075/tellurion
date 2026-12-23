import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { dialog, globalShortcut, type BrowserWindow } from 'electron';
import type { DesktopIO, Target } from './desktopRun';
import { createHelperClient } from './helperClient';
import { guardDesktopInput } from './inputGuard';
import { readIdentity } from './windowIdentity';
import { readScene, type Scene } from './observation';
import { WINDOW_SCENE } from './windowsScene';
import { UIA_WORKER } from './uiaWorker';
import { acceptsUia, listUiaControls, safeLiteral, type UiaAction } from './uiaControls';
import { HELPER_BOOTSTRAP, helperScriptLine, isSensitiveWindow, WINDOWS_POWERSHELL } from './windowsHelper';

// No shell interpolation. The child reads only a local snapshot, never model arguments.
// A second handshake makes slow startup or an expired approval fail closed.
const SCRIPT=String.raw`
param($rd,$wr)
$ErrorActionPreference='Stop'
$req=[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($rd.ReadLine()))|ConvertFrom-Json
Add-Type -TypeDefinition @'
${WINDOW_SCENE}
'@
if (![ScreenTarget]::Init()) {return}
function Read-Snapshot($p) {
  try {
    $p.Refresh()
    $h=$p.MainWindowHandle
    if ($h -eq [IntPtr]::Zero -or ![ScreenTarget]::IsWindowVisible($h) -or [ScreenTarget]::IsIconic($h)) {return}
    $rect=New-Object ScreenTarget+Rect
    if (![ScreenTarget]::GetWindowRect($h,[ref]$rect)) {return}
    $stamp=$p.StartTime.ToUniversalTime().Ticks.ToString()
    if (![ControlIdentity]::Matches($h,$p.Id,$stamp)) {return}
    [pscustomobject]@{hwnd=$h.ToInt64().ToString();pid=$p.Id;stamp=$stamp;
      title=$p.MainWindowTitle;program=$p.ProcessName+'.exe';minimized=$false;
      x=$rect.left;y=$rect.top;width=($rect.right-$rect.left);height=($rect.bottom-$rect.top);dpi=[ScreenTarget]::GetDpiForWindow($h)}
  } catch {return}
}
if (!$req.target) {
  $items=@(Get-Process | ForEach-Object { Read-Snapshot $_ })
  $wr.WriteLine((ConvertTo-Json -InputObject $items -Compress))
  return
}
$t=$req.target
$selected=[IntPtr]([long]$t.hwnd)
$main=[IntPtr]([long]$req.main)
function Matches-Target {
  $current=Read-Snapshot (Get-Process -Id $t.pid)
  if (!$current) {return $false}
  foreach ($key in $current.PSObject.Properties.Name) {
    if (![object]::Equals([string]$current.$key,[string]$t.$key)) {return $false}
  }
  return $true
}
if (!(Matches-Target)) {return}
$scene=[ScreenTarget]::Capture($selected,$main,$req.mainPid)
if (!$scene) {return}
if (!$req.focus) {
  $wr.WriteLine((ConvertTo-Json -InputObject $scene -Compress))
  return
}
# Compare the approved snapshot before the handshake. Commit reads the OS again
# after CONFIRM, with no IPC round trip between that check and the actual switch.
foreach ($key in $scene.PSObject.Properties.Name) {
  if (![object]::Equals([string]$scene.$key,[string]$req.expected.$key)) {return}
}
if ([DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds() -ge $req.until) {return}
$wr.WriteLine('READY')
if ($rd.ReadLine() -cne 'CONFIRM' -or !(Matches-Target)) {return}
if ([ScreenTarget]::Commit($selected,$t.pid,$t.stamp,$main,$req.mainPid,$scene,$req.until)) {
  $wr.WriteLine('true')
}
`;
const snapshotLine=helperScriptLine(SCRIPT);
const uiaLine=helperScriptLine(UIA_WORKER);

function inspect(signal:AbortSignal, target?:Target, main?:string,
  op?:{expected:Scene;until:number;ready?:()=>boolean;action?:UiaAction}):Promise<unknown> {
  const scriptLine=op?.action ? uiaLine : snapshotLine;
  if (!scriptLine) throw Error('UNAVAILABLE');
  signal.throwIfAborted();
  return new Promise((resolve)=>{
    const child=spawn(WINDOWS_POWERSHELL,['-NoProfile','-NonInteractive','-WindowStyle','Hidden','-Command',HELPER_BOOTSTRAP],
      {shell:false,windowsHide:true,stdio:'pipe'});
    let output=Buffer.alloc(0), ended=false, confirmed=false, closed=false;
    const finish=(v:unknown)=>{
      if (ended) return;
      ended=true;
      clearTimeout(timeout);
      signal.removeEventListener('abort',cancel);
      // Once CONFIRM is on the pipe, killing the worker is asynchronous. Keep
      // the input lease until its process and streams are actually closed.
      const lost=confirmed && op?.action ? 'unknown' : null;
      if (confirmed && !closed) child.once('close',()=>resolve(lost));
      else resolve(v??lost);
      if (!closed && child.exitCode===null) child.kill();
    };
    const cancel=()=>finish(null);
    const timeout=setTimeout(cancel,4000);
    signal.addEventListener('abort',cancel,{once:true});
    child.on('error',cancel);
    child.stdin.on('error',cancel);
    child.stderr.on('error',cancel).resume();
    child.stdout.on('error',cancel).on('data',(chunk:Buffer)=>{
      if (ended || output.length+chunk.length>128*1024) return cancel();
      output=Buffer.concat([output,chunk]);
      if (op?.ready && !confirmed && output.includes(10)) {
        if (!/^READY\r?\n$/.test(output.toString()) || signal.aborted || Date.now()>=op.until || !op.ready()) return cancel();
        confirmed=true;
        output=Buffer.alloc(0);
        // Only an approved, claimed and still-current action receives the text.
        // Base64 preserves Unicode without treating it as shell or JSON syntax.
        const suffix=op.action?.operation==='desktop_type' ? ' '+Buffer.from(op.action.text,'utf8').toString('base64') : '';
        child.stdin.end('CONFIRM'+suffix+'\n');
      }
    });
    child.on('close',(code)=>{
      closed=true;
      if (ended) return;
      if (code!==0 || signal.aborted || (op?.ready && !confirmed)) return cancel();
      try {finish(JSON.parse(output.toString()));} catch {cancel();}
    });
    const base={target,main,mainPid:process.pid,expected:op?.expected,until:op?.until};
    const request=op?.action ? {...base,operation:op.action.operation,control:op.action.control,commit:!!op.ready}
      : {...base,focus:!!op};
    child.stdin.write(scriptLine+Buffer.from(JSON.stringify(request)).toString('base64')+'\n');
    if (!op?.ready) child.stdin.end();
  });
}

const unsafe=/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/;
function selectable(t:Target) {
  return t && t.pid!==process.pid && !!readIdentity({hwnd:t.hwnd,pid:t.pid,stamp:t.stamp}) && !t.minimized &&
    t.title?.trim() && t.title.length<=512 && t.program?.length<=128 && !unsafe.test(t.title+t.program) &&
    t.dpi>0 && t.width>0 && t.height>0 && !isSensitiveWindow(t);
}

export function nativeDesktop(main:()=>BrowserWindow|null):DesktopIO {
  let handingOff=false;
  const runUia=async(t:Target,action:UiaAction,until:number,signal:AbortSignal,expected:Scene,ready?:()=>boolean)=>{
    const win=main();
    if (!win || win.isDestroyed() || !win.isFocused() || !selectable(t) || !acceptsUia(t) ||
        signal.aborted || Date.now()>=until || expected.cover!=='clear' || expected.main!==expected.foreground ||
        (action.operation==='desktop_type' && !safeLiteral(action.text))) return null;
    const handle=win.getNativeWindowHandle().readBigUInt64LE().toString();
    if (handle!==expected.main || (ready && !ready())) return null;
    const wanted=()=>!win.isDestroyed() && main()===win && win.isFocused() && !signal.aborted && Date.now()<until;
    const result=await inspect(signal,t,handle,{action,expected,until,ready:ready ? ()=>wanted() && ready() : undefined});
    // A null result means no CONFIRM was sent. After CONFIRM a broken
    // pipe is already classified as unknown by inspect().
    if (result===null || result==='stale') return result;
    return wanted() ? result : ready ? 'unknown' : null;
  };
  return {
    uia:{
      async probe(t,action,until,signal,expected){
        return await runUia(t,action,until,signal,expected)===true;
      },
      async execute(t,action,until,signal,expected,ready){
        const result=await runUia(t,action,until,signal,expected,ready);
        return result==='done' || result==='stale' ? result : result===null ? 'stale' : 'unknown';
      },
    },
    async arm(interrupt,signal,awaitingApproval,settings,target,rejectVoice) {
      const win=main();
      if (!win || process.platform!=='win32' || (settings.commandBarEnabled && !globalShortcut.isRegistered(settings.shortcut)))
        throw Error('UNAVAILABLE');
      const close=await guardDesktopInput({win,signal,target,interrupt,awaitingApproval,rejectVoice,handingOff:()=>handingOff});
      return ()=>{handingOff=false;close();};
    },
    async confirm(partner,text,signal,settings) {
      const win=main();
      if (!win?.isFocused() || process.platform!=='win32') return null;
      const ask=async(message:string,detail:string,choices:string[])=>{
        if (signal.aborted || win.isDestroyed() || main()!==win) return 0;
        const result=await dialog.showMessageBox(win,{type:'question',message,detail,buttons:['取消',...choices],
          defaultId:0,cancelId:0,noLink:true,signal});
        return signal.aborted || win.isDestroyed() || main()!==win ? 0 : result.response;
      };
      const endpoint=partner.id==='deepseek'?'https://api.deepseek.com':partner.baseUrl!;
      if (unsafe.test(endpoint+partner.name)) return null;
      if (!await ask('选择一个窗口用于本次电脑任务','如需点击或填写，请先将两个窗口并排放好，避免遮挡。窗口列表仅供本机选择，确认前不会发送任务或控件摘要。',['选择窗口'])) return null;
      const list=await inspect(signal);
      if (!Array.isArray(list)) return null;
      const targets:Target[]=list.filter(selectable);
      for (let i=0;i<targets.length;i+=4) {
        const page=targets.slice(i,i+4);
        const choices=page.map((_,j)=>'窗口 '+(j+1));
        if (i+4<targets.length) choices.push('下一页');
        const choice=await ask('只授权一个窗口',page.map((t,j)=>(j+1)+' · '+t.program+' · '+t.title).join('\n\n'),choices);
        if (!choice) return null;
        const t=page[choice-1];
        if (!t) continue;
        const detail=['接收地址 · '+endpoint,'伙伴 · '+partner.name,'窗口 · '+t.program+' · '+t.title,
          '最多 3 分钟，1 秒内连按两次 Esc'+(settings.commandBarEnabled?' 或按 '+settings.shortcut:'')+' 可急停。操作中移动鼠标或打字就由你接管，继续需重新授权。',
          '伙伴可以读取程序名和控件标签，可能包含私人资料。切换窗口、点击按钮、填写空白输入框都要你逐次允许。不会截图或按回车。',
          '如需点击或填写，请先把目标窗口和 Tellurion 并排放好，两个窗口不能相互遮挡。',
          '任务 · '+text.slice(0,300)+(text.length>300?'…':'')].join('\n\n');
        return await ask('允许这次电脑任务？',detail,['允许一次'])===1 ? t : null;
      }
      return null;
    },
    async check(t,signal) {
      const win=main();
      if (!win || win.isDestroyed() || !selectable(t)) return null;
      const handle=win.getNativeWindowHandle().readBigUInt64LE().toString();
      const raw=await inspect(signal,t,handle);
      return signal.aborted || win.isDestroyed() || main()!==win ? null : readScene(raw,t,handle);
    },
    async focus(t,until,signal,expected,ready) {
      const win=main();
      if (!win || win.isDestroyed() || !win.isFocused() || !selectable(t) || Date.now()>=until || !ready()) return false;
      const handle=win.getNativeWindowHandle().readBigUInt64LE().toString();
      if (expected.main!==handle || expected.foreground!==handle || expected.cover==='blocked') return false;
      try {
        return await inspect(signal,t,handle,{expected,until,ready:()=>{
          if (win.isDestroyed() || main()!==win || !win.isFocused() || !ready()) return false;
          handingOff=true;
          return true;
        }})===true;
      } finally {
        if (!signal.aborted) handingOff=false;
      }
    },
    async look(t,signal,allowActions) {
      const client=createHelperClient({
        spawn:(file,args,opts)=>spawn(file,[...args],{...opts,stdio:'pipe'}),
        stillWanted:()=>!signal.aborted,
      });
      const stop=()=>client.stop();
      signal.addEventListener('abort',stop,{once:true});
      try {
        const target={hwnd:t.hwnd,pid:t.pid,stamp:t.stamp};
        const r=await client.request({op:'look',requestId:randomUUID(),deadline:Date.now()+3000,target,allowed:[target]});
        if (!r.ok || r.op!=='look' || r.window.title!==t.title || r.window.program!==t.program || r.window.minimized) return null;
        return listUiaControls(t,r.controls,allowActions);
      } finally {
        signal.removeEventListener('abort',stop);
        stop();
      }
    },
  };
}
