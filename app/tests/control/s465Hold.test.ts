// @vitest-environment node
import { test,expect } from 'vitest';
import { spawnSync } from 'node:child_process';
import { HOLD_SCRIPT } from '../../src/main/control/voiceHold';
import { HELPER_BOOTSTRAP,helperScriptLine,WINDOWS_POWERSHELL } from '../../src/main/control/windowsHelper';
import { SHORTCUTS } from '../../src/shared/control/settings';

// Exercise the actual pipe framing and edge detection without touching real input.
test.skipIf(process.platform!=='win32')('only the configured three keys, release on any one',()=>{
  const dll='[DllImport("user32.dll")] static extern short GetAsyncKeyState(int key);';
  for (const [i,key] of SHORTCUTS.entries()) {
    const pair=[[17,18],[17,16],[18,16]][i];
    const source=HOLD_SCRIPT.replace(dll, 'static int n; static short GetAsyncKeyState(int key){'+
      'int[] keys={32,'+pair.join(',')+'}; if (key!=keys[n%3]) throw new System.Exception();'+
      'return (short)(n++==3+'+i+' ? 0 : -32768);}');
    expect(source).not.toContain('DllImport');
    const child=spawnSync(WINDOWS_POWERSHELL,['-NoProfile','-NonInteractive','-WindowStyle','Hidden','-Command',HELPER_BOOTSTRAP],
      {shell:false,windowsHide:true,timeout:8000,encoding:'utf8',input:helperScriptLine(source)+key+'\n'});
    expect(child.status,child.stderr).toBe(0);
    expect(child.stdout.trim().split(/\r?\n/)).toEqual(['held','released']);
  }
},30000);
