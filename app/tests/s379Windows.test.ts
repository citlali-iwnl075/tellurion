// @vitest-environment node
import { mkdtempSync, writeFileSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { it, expect } from 'vitest';
import { windowsPrograms } from '../src/main/programRuntime';

it.runIf(process.platform === 'win32')('matches the actual selected vendor exe, npm prefix and native locations with fake files only',async () => {
  const dir = mkdtempSync(join(tmpdir(),'s379-'));
  const env = {USERPROFILE:dir,LOCALAPPDATA:dir,APPDATA:dir,ProgramFiles:dir,SystemRoot:dir};
  function file(name: string, text = '') {
    const path = join(dir,name);
    mkdirSync(dirname(path),{recursive:true});
    writeFileSync(path,text);
    return path;
  }
  try {
    const signal = AbortSignal.timeout(5000);
    const calls: string[][] = [];
    let policy = 'ok', help = '  update   Update Codex', prefix = join(dir,'npm');
    const fake = windowsPrograms(dir,async (_exe,args) => {
      calls.push(args);
      if (args[0] === '-NoProfile') return policy;
      if (args[0] === '--help') return help;
      if (args[1] === 'prefix') return prefix;
      if (args[1] === 'view') return '"1.3.5"';
      return '';
    },env);
    const claude = file('.local/bin/claude.exe');
    expect(await fake.source('claude',claude,signal)).toBe('native');
    expect(await fake.source('gemini',file('agy/bin/agy.exe'),signal)).toBe('native');
    expect(await fake.source('claude',file('other/claude.exe'),signal)).toBeNull();
    expect(await fake.source('claude',file('WinGet/Links/claude.exe'),signal)).toBeNull();
    policy = 'denied';
    expect(await fake.source('claude',claude,signal)).toBeNull();
    policy = 'ok';
    const codex = file('.local/bin/codex.exe');
    expect(await fake.source('codex',codex,signal)).toBe('native');
    help = 'other';
    expect(await fake.source('codex',codex,signal)).toBeNull();
    file('npm/node_modules/@openai/codex/package.json','{"name":"@openai/codex"}');
    const exe = file('npm/node_modules/@openai/codex/vendor/'+(process.arch === 'arm64' ? 'aarch64':'x86_64')+'-pc-windows-msvc/bin/codex.exe');
    expect(await fake.source('codex',exe,signal)).toBe('npm');
    await fake.install(exe,await fake.latest(signal,'codex',exe),signal,'codex');
    expect(calls.at(-1)?.slice(1)).toEqual(['install','-g','@openai/codex@1.3.5']);
    prefix = join(dir,'wrong');
    expect(await fake.source('codex',exe,signal)).toBeNull();
    await expect(fake.install(exe,'1.3.5',signal,'codex')).rejects.toThrow();
  } finally {
    rmSync(dir,{recursive:true,force:true});
  }
});

// Real read-only process query: whatever claude.exe / codex.exe other apps have open, an unused copy is free.
it.runIf(process.platform === 'win32')('does not count same-named programs from other installations as busy',async () => {
  const dir = mkdtempSync(join(tmpdir(),"s379-it's-"));
  try {
    // Named one by one: a spread copy of process.env loses Windows' case-insensitive lookup.
    const env = {USERPROFILE:dir,APPDATA:dir,LOCALAPPDATA:dir,ProgramFiles:dir,SystemRoot:process.env.SystemRoot};
    const real = windowsPrograms(dir,undefined,env);
    for (const id of ['claude','gemini'] as const) {
      const exe = join(dir,id === 'gemini' ? 'agy.exe' : id+'.exe');
      writeFileSync(exe,'');
      expect(await real.busy(id,exe,AbortSignal.timeout(20000))).toBe(false);
    }
    const versions = join(dir,'.local','share','claude','versions');
    mkdirSync(versions,{recursive:true});
    const scripts: string[] = [];
    const spy = windowsPrograms(dir,async (_exe,args) => { scripts.push(args.at(-1)!); return 'busy'; },env);
    expect(await spy.busy('claude',join(dir,'claude.exe'),AbortSignal.timeout(1000))).toBe(true);
    expect(scripts[0]).toContain(versions.replace("'","''"));
  } finally {
    rmSync(dir,{recursive:true,force:true});
  }
},30000);
