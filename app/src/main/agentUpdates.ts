// S492: updates for the ACP agents other companies make (protocol/acpAgents.mjs).
//   npm    - a global npm install in the default folder: pinned version, checked, rolled back on failure.
//   native - the maker documents an update command that never asks a question, and the program found
//            really is that agent: it answers the ACP greeting. A file name proves nothing (goose.exe is
//            also a database migration tool).
//   self   - the program updates itself in the background; two updaters at once would only collide.
// Everything else (MSI, uv, WinGet, zip files, commands that ask) stays manual and links to the maker's page.
import { constants } from 'node:fs';
import { access, readFile, realpath } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, normalize, relative } from 'node:path';
import { agentCatalog, agentLaunch, isNodeBin, supportsAcp } from '../../../protocol/acpAgents.mjs';
import { exact, type Runtime } from './programFlow';
import { execute, ownerPolicy, same } from './programRuntime';
import { programs } from '../shared/programUpdates';

type Io = Pick<Runtime,'source'|'busy'|'version'|'latest'|'install'|'verify'>;

const commands: Record<string,string[]> = {
  goose: ['update'], autohand: ['update'], harn: ['upgrade'], poolside: ['update'], vtcode: ['update'],
};
const selfUpdating = new Set(['cursor','kiro','cortex-code','devin','junie','stakpak','omp','kimchi']);
const versionArgs: Record<string,string[]> = { devin: ['version'], stakpak: ['version'], kimchi: ['version'] };

export const isAgent = (id: string) => supportsAcp(id) && !(programs as readonly string[]).includes(id);

/** Send each program to the code that knows it. */
export function withAgents(own: Io, agents: Io): Io {
  const pick = (id: string) => isAgent(id) ? agents : own;
  return {
    source: (id,exe,signal) => pick(id).source(id,exe,signal),
    busy: (id,exe,signal) => pick(id).busy(id,exe,signal),
    version: (exe,signal,id) => pick(id).version(exe,signal,id),
    latest: (signal,id,exe) => pick(id).latest(signal,id,exe),
    install: (exe,target,signal,id) => pick(id).install(exe,target,signal,id),
    verify: (id,exe,signal) => pick(id).verify(id,exe,signal),
  };
}

const hello = {
  first: { jsonrpc:'2.0', id:1, method:'initialize', params:{
    protocolVersion:1, clientCapabilities:{}, clientInfo:{ name:'Tellurion', version:'0.1.0' } } },
  accept: (v: any) => {
    if (v?.id === 1 && v.error) throw Error();
    return v?.id === 1 && Number.isSafeInteger(v.result?.protocolVersion);
  },
};

export function windowsAgents(cwd: string, run = execute, env = process.env): Io {
  const prefix = join(env.APPDATA!,'npm');
  const node = join(env.ProgramFiles!,'nodejs');
  const ps = join(env.SystemRoot!,'System32','WindowsPowerShell','v1.0','powershell.exe');
  const probe = (signal: AbortSignal) => AbortSignal.any([signal,AbortSignal.timeout(20000)]);
  const npm = (args: string[], signal: AbortSignal) => run(join(node,'node.exe'),
    [join(node,'node_modules','npm','bin','npm-cli.js'), ...args],signal,cwd);
  const power = (script: string, signal: AbortSignal) =>
    run(ps,['-NoProfile','-NonInteractive','-Command',script],probe(signal),cwd);
  const entry = (id: string) => agentCatalog('').find(a => a.id === id);
  // Whether the agent answered before the update. One that never did (it wants a login first, say) cannot
  // be used to judge the new version.
  const answered = new Map<string,boolean>();

  /** The npm package this exact program belongs to, or null. */
  async function packageOf(id: string, exe: string) {
    const agent = entry(id);
    for (const name of [agent?.npm,agent?.npmOld]) {
      if (!name) continue;
      const root = join(prefix,'node_modules',...name.split('/'));
      const inside = relative(root,exe);
      if (!inside || inside.startsWith('..') || isAbsolute(inside)) continue;
      if (!same(await realpath(root),root)) return null; // npm link or a moved folder
      const pkg = JSON.parse(await readFile(join(root,'package.json'),'utf8'));
      return pkg.name === name ? { name, root, version: pkg.version as unknown } : null;
    }
    return null;
  }
  async function ownPrefix(signal: AbortSignal) {
    return same(await npm(['prefix','-g'],probe(signal)),prefix) && same(await realpath(prefix),prefix);
  }
  async function greet(id: string, exe: string, signal: AbortSignal) {
    const { program, args } = agentLaunch(id,exe);
    const script = /\.[cm]?js$/i.test(program) || isNodeBin(id,program);
    await run(script ? join(node,'node.exe') : program,script ? [program,...args] : args,probe(signal),cwd,hello);
  }
  return {
    async source(id,exe,signal) {
      try {
        const real = await realpath(exe);
        const pkg = await packageOf(id,real);
        if (pkg) {
          await access(pkg.root,constants.W_OK);
          if (await power(ownerPolicy('(?!)'),signal) !== 'ok') return null; // never as administrator
          return await ownPrefix(signal) ? 'npm' : null;
        }
        if (/\\(winget|windowsapps|scoop|chocolatey|node_modules)\\/i.test(real)) return null;
        if (selfUpdating.has(id)) return 'self';
        const agent = entry(id);
        if (!commands[id] || !agent || !/\.exe$/i.test(real)) return null;
        await access(dirname(real),constants.W_OK);
        await access(real,constants.W_OK);
        const product = agent.name.replace(/[^A-Za-z0-9 ]/g,'')+'|'+agent.command;
        if (await power(ownerPolicy(product),signal) !== 'ok') return null;
        await greet(id,exe,signal);
        return 'native';
      } catch { return null; /* not a confirmed user-writable installation */ }
    },
    // Any process started from this installation counts, including node running its script.
    async busy(id,exe,signal) {
      const real = await realpath(exe);
      const pkg = await packageOf(id,real).catch(() => null);
      const text = (v: string) => "'"+normalize(v).toLowerCase().replace(/['\u2018-\u201b]/g,'$&$&')+"'";
      const script = "$ErrorActionPreference='Stop'; $d="+text((pkg?.root ?? real)+(pkg ? '\\' : ''))+"; "+
        "$p=Get-CimInstance Win32_Process | Where-Object { $_.ProcessId -ne $PID -and "+
        "((($_.ExecutablePath+'').ToLower().StartsWith($d)) -or (($_.CommandLine+'').ToLower().Replace('/','\\').Contains($d))"+
        // Another user's or an elevated process hides its path; the same name is reason enough to wait.
        // npm agents are scripts, so there the name to look for is node.exe.
        " -or (-not $_.ExecutablePath -and @("+[text(basename(real)),...(pkg ? ["'node.exe'"] : [])].join(',')+") -contains $_.Name)) }; if ($p) { 'busy' } else { 'free' }";
      return await power(script,signal) !== 'free';
    },
    async version(exe,signal,id) {
      const pkg = await packageOf(id,await realpath(exe));
      if (pkg) return exact(pkg.version);
      const { program, args } = agentLaunch(id,exe);
      const own = same(program,exe) ? [] : args.slice(0,1); // Cursor: its bundled node plus the script
      const output = await run(program,[...own,...(versionArgs[id] ?? ['--version'])],probe(signal),cwd);
      const found = /(?:^|[\sv/])(\d{1,9}(?:\.\d{1,9}){2,3})(?![\d.])/.exec(output)?.[1];
      if (!found) throw Error();
      return found;
    },
    async latest(signal,id,exe) {
      answered.delete(id);
      const pkg = await packageOf(id,await realpath(exe)); // old and new package names can both be installed
      if (!pkg) throw Error();
      return exact(JSON.parse(await npm(['view',pkg.name,'version','--json'],probe(signal))));
    },
    async install(exe,target,signal,id) {
      if (target === null) {
        if (!commands[id]) throw Error();
        answered.set(id,true); // source() insists on an answer from these
        await run(exe,commands[id],signal,cwd);
        return;
      }
      if (!answered.has(id)) answered.set(id,await greet(id,exe,signal).then(() => true,() => false));
      signal.throwIfAborted();
      const pkg = await packageOf(id,await realpath(exe).catch(() => exe));
      if (!pkg || !await ownPrefix(signal)) throw Error();
      await npm(['install','-g',pkg.name+'@'+exact(target)],signal);
    },
    async verify(id,exe,signal) {
      if (answered.get(id)) await greet(id,exe,signal);
    },
  };
}
