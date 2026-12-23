import { spawn } from 'node:child_process';
import { constants } from 'node:fs';
import { access, readFile, realpath } from 'node:fs/promises';
import { dirname, join, normalize } from 'node:path';
import { nativeCodexPath } from '../../../protocol/codexPath.mjs';
import { killTree } from '../../../protocol/killTree.mjs';
import { parseClaudeModels } from './claudeCatalog';
import { parseAgyModels } from './geminiCatalog';
import { exact, type Runtime } from './programFlow';
import type { Program } from '../shared/programUpdates';

type Exchange = { first: object; accept(frame: any, send: (v: object) => void): boolean };
export function execute(exe: string, args: string[], signal: AbortSignal, cwd: string, exchange?: Exchange) {
  signal.throwIfAborted();
  return new Promise<string>((resolve, reject) => {
    const env: NodeJS.ProcessEnv = {};
    for (const [k,v] of Object.entries(process.env))
      if (/^(SystemRoot|windir|PATH|PATHEXT|ComSpec|TEMP|TMP|LOCALAPPDATA|APPDATA|USERPROFILE|HOME|ProgramFiles|ProgramData|HOMEDRIVE|HOMEPATH|HTTPS?_PROXY|NO_PROXY)$/i.test(k)) env[k] = v;
    if (args[0] !== 'update' && args[0] !== 'upgrade') Object.assign(env,{ DISABLE_AUTOUPDATER:'1', AGY_CLI_DISABLE_AUTO_UPDATE:'true' });
    const child = spawn(exe, args, { cwd, env, windowsHide:true, shell:false, stdio:['pipe','pipe','ignore'] });
    let data = '', bytes = 0, done = false;
    function finish(ok: boolean) {
      if (done) return;
      done = true;
      signal.removeEventListener('abort', cancel);
      if (child.pid && child.exitCode === null && !child.killed) {
        if (exchange) void killTree(child); // an agent may have started helpers of its own
        else child.kill(); // only our own disposable probe or timed-out installer
      }
      if (ok) resolve(data.trim());
      else reject(Error());
    }
    function cancel() { finish(false); }
    signal.addEventListener('abort', cancel, { once:true });
    child.once('error', cancel);
    child.stdin.on('error', cancel);
    child.stdout.on('error', cancel);
    child.once('close', code => finish(!exchange && code === 0));
    const send = (v: object) => child.stdin.write(JSON.stringify(v)+'\n');
    child.stdout.setEncoding('utf8').on('data', (text: string) => {
      bytes += text.length;
      if (bytes > 2000000) return cancel();
      data += text;
      if (!exchange) return;
      while (!done && data.includes('\n')) {
        const end = data.indexOf('\n'), line = data.slice(0,end);
        data = data.slice(end+1);
        if (!line.trim()) continue;
        try { if (exchange.accept(JSON.parse(line),send)) finish(true); } catch { cancel(); }
      }
    });
    if (exchange) send(exchange.first);
    else child.stdin.end();
  });
}

export function handshake(id: Program): Exchange {
  if (id === 'claude') return {
    first: { type:'control_request', request_id:'models', request:{ subtype:'initialize' } },
    accept: v => v.type === 'control_response' && !!parseClaudeModels(v.response?.response?.models),
  };
  let initialized = false;
  return {
    first:{ method:'initialize', id:1, params:{ clientInfo:{ name:'tellurion', version:'1' } } },
    accept(v,send) {
      if (v.error) throw Error();
      if (!initialized && v.id === 1 && v.result) {
        initialized = true;
        send({ method:'initialized' });
        send({ method:'model/list', id:2, params:{} });
      }
      return initialized && v.id === 2 && Array.isArray(v.result?.data) && v.result.data.length > 0;
    },
  };
}

/** Prints ok unless this session is elevated or WinGet owns the product (a regex of our own, never user text). */
export const ownerPolicy = (product: string) =>
  "$ErrorActionPreference='Stop'; $p=[Security.Principal.WindowsPrincipal]::new([Security.Principal.WindowsIdentity]::GetCurrent()); "+
  "if($p.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)){exit 1}; "+
  "foreach($h in 'HKCU:','HKLM:'){ $k=$h+'\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall'; "+
  "if(Test-Path $k){ if(Get-ChildItem $k | Where-Object { $_.PSChildName -match 'WinGet' -and $_.PSChildName -match '"+
  product+"' }){exit 1} } }; 'ok'";

export const same = (a: string,b: string) => normalize(a).toLowerCase() === normalize(b).toLowerCase();
export function windowsPrograms(cwd: string, run = execute, env = process.env):
    Pick<Runtime,'source'|'busy'|'version'|'latest'|'install'|'verify'> {
  const bin = join(env.USERPROFILE!,'.local','bin');
  const prefix = join(env.APPDATA!,'npm');
  const pkg = join(prefix,'node_modules','@openai','codex');
  const node = join(env.ProgramFiles!,'nodejs');
  const ps = join(env.SystemRoot!,'System32','WindowsPowerShell','v1.0','powershell.exe');
  const probe = (signal: AbortSignal) => AbortSignal.any([signal,AbortSignal.timeout(20000)]);
  const npm = (args: string[], signal: AbortSignal) => run(join(node,'node.exe'),
    [join(node,'node_modules','npm','bin','npm-cli.js'), ...args],signal,cwd);
  async function matchPrefix(signal: AbortSignal) {
    return same(await npm(['prefix','-g'],probe(signal)),prefix) && same(await realpath(prefix),prefix);
  }
  return {
    async source(id,exe,signal) {
      try {
        const real = await realpath(exe);
        if (/\\(winget|windowsapps|scoop|chocolatey)\\/i.test(real)) return null;
        // Reject elevated sessions and known package-manager ownership, even for aliases.
        const product = {claude:'Claude Code|ClaudeCode',codex:'Codex',gemini:'Antigravity CLI|AntigravityCLI'}[id];
        if (!product || await run(ps,['-NoProfile','-NonInteractive','-Command',ownerPolicy(product)],probe(signal),cwd) !== 'ok') return null;
        await access(dirname(real),constants.W_OK);
        await access(real,constants.W_OK);
        const native = id === 'gemini' ? join(env.LOCALAPPDATA!,'agy','bin','agy.exe') : join(bin,id+'.exe');
        if (same(native,exe)) {
          const versions = join(env.USERPROFILE!,'.local','share','claude','versions');
          if (!same(real,native) && !(id === 'claude' && same(dirname(real),versions))) return null;
          if (id === 'codex' && !/^\s+update\s/m.test(await run(exe,['--help'],probe(signal),cwd))) return null;
          return 'native';
        }
        if (id !== 'codex' || !same(exe,real) || !same(nativeCodexPath(join(pkg,'bin','codex.js')) ?? '',exe)) return null;
        if (JSON.parse(await readFile(join(pkg,'package.json'),'utf8')).name !== '@openai/codex') return null;
        if (await matchPrefix(signal)) return 'npm';
      } catch { /* not a confirmed user-writable installation */ }
      return null;
    },
    // Only this installation counts: the Claude and Codex desktop apps ship their own claude.exe / codex.exe
    // and are often open all day. A process whose path is hidden counts as busy.
    async busy(id,exe,signal) {
      const name = {gemini:'agy',claude:'claude',codex:'codex'}[id];
      if (!name) return true;
      const text = (v: string) => "'"+normalize(v).replace(/['\u2018-\u201b]/g,'$&$&')+"'";
      const dirs = [dirname(exe),dirname(await realpath(exe))].map(text).join(',');
      // Claude's own builds run from this folder under a version number instead of claude.exe.
      const versions = id === 'claude' ? text(join(env.USERPROFILE!,'.local','share','claude','versions')) : "''";
      const wrapper = id === 'codex' ? " -or ($_.Name -eq 'node.exe' -and $_.CommandLine -match '@openai[\\\\/]codex[\\\\/]')" : '';
      const script = "$ErrorActionPreference='Stop'; $d=@("+dirs+"); $p=Get-CimInstance Win32_Process | Where-Object { "+
        "$at=if($_.ExecutablePath){[IO.Path]::GetDirectoryName($_.ExecutablePath)}else{$null}; "+
        "($_.Name -eq '"+name+".exe' -and (-not $at -or $d -contains $at)) -or ($at -and $at -eq "+versions+")"+wrapper+
        " }; if ($p) { 'busy' } else { 'free' }";
      return await run(ps,['-NoProfile','-NonInteractive','-Command',script],probe(signal),cwd) !== 'free';
    },
    async version(exe,signal) {
      const output = await run(exe,['--version'],probe(signal),cwd);
      return exact(/(?:^|\s)v?(\d+\.\d+\.\d+)(?=\s|$)/.exec(output)?.[1]);
    },
    async latest(signal) {
      return exact(JSON.parse(await npm(['view','@openai/codex','version','--json'],probe(signal))));
    },
    async install(exe,target,signal) {
      if (target === null) await run(exe,['update'],signal,cwd);
      else {
        if (!await matchPrefix(signal)) throw Error();
        await npm(['install','-g','@openai/codex@'+exact(target)],signal);
      }
    },
    async verify(id,exe,signal) {
      if (id === 'gemini') {
        if (!parseAgyModels(await run(exe,['models'],probe(signal),cwd))) throw Error();
      } else await run(exe,id === 'codex' ? ['app-server'] :
        ['-p','--input-format','stream-json','--output-format','stream-json','--verbose',
         '--strict-mcp-config','--no-session-persistence','--setting-sources','project,local'],probe(signal),cwd,handshake(id));
    },
  };
}
