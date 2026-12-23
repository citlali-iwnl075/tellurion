import { spawn } from 'node:child_process';
import { SHORTCUTS } from '../../shared/control/settings';
import { HELPER_BOOTSTRAP, helperScriptLine, WINDOWS_POWERSHELL } from './windowsHelper';

// Only after Electron recognizes the configured accelerator. No key enumeration.
export const HOLD_SCRIPT=String.raw`
param($rd,$wr)
$ErrorActionPreference='Stop'
$pair=$rd.ReadLine()
Add-Type -TypeDefinition @"
using System.Runtime.InteropServices;
public static class TellurionHold {
  [DllImport("user32.dll")] static extern short GetAsyncKeyState(int key);
  public static bool Held(int a,int b) {
    return GetAsyncKeyState(32)<0 && GetAsyncKeyState(a)<0 && GetAsyncKeyState(b)<0;
  }
}
"@
switch ($pair) {
  'Ctrl+Alt+Space' {$a=17;$b=18}
  'Ctrl+Shift+Space' {$a=17;$b=16}
  'Alt+Shift+Space' {$a=18;$b=16}
  default {return}
}
if (![TellurionHold]::Held($a,$b)) {return}
$wr.WriteLine('held')
$t=[Diagnostics.Stopwatch]::StartNew()
while ([TellurionHold]::Held($a,$b)) {
  if ($t.ElapsedMilliseconds -gt 30000) {return}
  Start-Sleep -Milliseconds 16
}
$wr.WriteLine('released')
`;

export function watchHold(shortcut:string, edge:(event:'held'|'released'|'failed')=>void) {
  const line=helperScriptLine(HOLD_SCRIPT);
  if (!line || process.platform!=='win32' || !SHORTCUTS.some(s=>s===shortcut)) return ()=>{};
  const child=spawn(WINDOWS_POWERSHELL,['-NoProfile','-NonInteractive','-WindowStyle','Hidden','-Command',HELPER_BOOTSTRAP],
    {shell:false,windowsHide:true,stdio:'pipe'});
  let closed=false, held=false, buffer='';
  const close=()=>{
    if (closed) return;
    closed=true;
    clearTimeout(timeout);
    if (child.exitCode===null) child.kill();
  };
  const fail=()=>{if(!closed){close();edge('failed');}};
  const timeout=setTimeout(fail,33000);
  child.on('error',fail);
  child.stdin.on('error',fail);
  child.stderr.on('error',fail).resume();
  child.stdout.on('error',fail).setEncoding('utf8').on('data',(chunk:string)=>{
    buffer+=chunk;
    if (buffer.length>32) return fail();
    while (!closed && buffer.includes('\n')) {
      const i=buffer.indexOf('\n'), event=buffer.slice(0,i).trim();
      buffer=buffer.slice(i+1);
      if (!held && event==='held') {held=true;edge('held');}
      else if (held && event==='released') {close();edge('released');}
      else fail();
    }
  });
  child.on('close',()=>held?fail():close());
  child.stdin.end(line+shortcut+'\n');
  return close;
}
