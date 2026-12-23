import { spawn } from 'node:child_process';
import { existsSync, lstatSync, mkdtempSync, realpathSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { delimiter, dirname, isAbsolute, join, relative, sep } from 'node:path';
import { killTree } from '../../../../protocol/killTree.mjs';
import { FILE_BYTES, pinnedRoot, requireSafe, safeText } from './apiProjectDisk';
import { gitText, prepareGit } from './apiProjectGit';
import { projectCommand, type ProjectCommand } from './apiCommandPolicy';

const windows=process.platform==='win32';
const env=process.env;
const localPath=(path:string)=>isAbsolute(path) && (!windows || /^[a-z]:[\\/]/i.test(path));
const outside=(root:string, file:string)=>{
  const sub=relative(root,file);
  return isAbsolute(sub) || sub==='..' || sub.startsWith('..'+sep);
};
function stamp(file:string) {
  const st=lstatSync(file,{bigint:true});
  requireSafe(st.isFile() && !st.isSymbolicLink() && relative(file,realpathSync.native(file))==='');
  return [file,st.dev,st.ino,st.size,st.mtimeNs,st.ctimeNs].join('/');
}

// Search absolute, local installations only. Never let PATH, PATHEXT or cwd
// pick a project wrapper, .cmd, .bat, .ps1, shell alias or downloaded shim.
function findProgram(root:string, name:string) {
  const system=windows ? [env.ProgramW6432,env.ProgramFiles].filter((s):s is string=>!!s) : [];
  const standard=windows ? system.map(base=>join(base,name==='git'?'Git/cmd':'nodejs')) :
    ['/usr/bin','/usr/local/bin','/opt/homebrew/bin'];
  // The executable eligible for unattended git grants must be system installed.
  const dirs=name==='git' ? standard : [...standard,...(env.PATH??'').split(delimiter)];
  if (name==='cargo') dirs.push(join(env.CARGO_HOME||join(homedir(),'.cargo'),'bin'));
  for (const dir of dirs) {
    if (!localPath(dir) || !outside(root,dir)) continue;
    try {
      const file=realpathSync.native(join(dir,name+(windows?'.exe':'')));
      if (!outside(root,file) || windows && (!/^[a-z]:\\/i.test(file) || !/\.exe$/i.test(file))) continue;
      stamp(file);
      return file;
    } catch { /* not a usable installation */ }
  }
  throw Error('PROJECT_NOT_INSTALLED');
}

function npmEntry(node:string,root:string) {
  const candidates=windows ? [join(dirname(node),'node_modules/npm/bin/npm-cli.js')] :
    [join(dirname(node),'../lib/node_modules/npm/bin/npm-cli.js'),'/usr/share/nodejs/npm/bin/npm-cli.js'];
  for (const entry of candidates) {
    if (outside(root,entry) && existsSync(entry)) { stamp(entry); return entry; }
  }
  throw Error('PROJECT_NOT_INSTALLED');
}

export function planCommand(root:string, cmd:ProjectCommand, runner?:string) {
  requireSafe(projectCommand({program:cmd[0],args:cmd.slice(1)}));
  const name=cmd[0];
  const file=findProgram(root,name==='npm'?'node':name);
  const inputs=[file];
  let args:string[]=cmd.slice(1);
  if (windows) {
    // This is the already-running service, selected by main. A portable
    // install may itself be in dist/ under the selected project.
    requireSafe(runner && localPath(runner) && /\.exe$/i.test(runner));
    inputs.push(runner);
  }
  if (name==='npm') {
    const entry=npmEntry(file,root);
    inputs.push(entry,join(root,'package.json'));
    args=[entry,'test'];
  } else if (name==='cargo') {
    inputs.push(join(root,'Cargo.toml'));
    args=['test','--offline'];
  } else if (name==='pytest') {
    args=['--rootdir=.','--confcutdir=.'];
  }
  const identity=inputs.map(stamp);
  return {file,args,cmd,root,runner,verify(){
    requireSafe(inputs.every((path,i)=>stamp(path)===identity[i]));
  }};
}
type Plan = ReturnType<typeof planCommand>;

// Resolve only installed toolchain directories. Never copy the parent's
// environment, account settings, PATH, NODE_OPTIONS, tokens or proxy values.
function environment({file,cmd,root}:Plan, temp:string):NodeJS.ProcessEnv {
  const sys=env.SystemRoot || 'C:\\Windows';
  const system32=join(sys,'System32');
  const child:NodeJS.ProcessEnv={
    PATH:[dirname(file),...(windows ? [system32,sys] : ['/usr/bin','/bin'])].join(delimiter),
    ...(windows ? {SystemRoot:sys,WINDIR:sys,USERPROFILE:temp,APPDATA:temp,LOCALAPPDATA:temp} : {LANG:'C.UTF-8'}),
    HOME:temp,TEMP:temp,TMP:temp,TMPDIR:temp,CI:'1',NO_COLOR:'1',TERM:'dumb',
  };
  if (cmd[0]==='npm') Object.assign(child,{
    ...(windows ? {ComSpec:join(system32,'cmd.exe'),PATHEXT:'.COM;.EXE;.BAT;.CMD'} : {}),
    npm_config_offline:'true',npm_config_update_notifier:'false',npm_config_audit:'false',
    npm_config_userconfig:join(temp,'npmrc'),npm_config_globalconfig:join(temp,'global-npmrc'),
    npm_config_cache:join(temp,'cache'),
  });
  if (cmd[0]==='pytest') Object.assign(child,{
    PYTHONNOUSERSITE:'1',PYTEST_DISABLE_PLUGIN_AUTOLOAD:'1',PYTHONDONTWRITEBYTECODE:'1',
  });
  if (cmd[0]==='cargo') {
    Object.assign(child,{CARGO_NET_OFFLINE:'true',CARGO_TERM_COLOR:'never',RUSTUP_AUTO_INSTALL:'0'});
    const installed=(path:string)=>{
      if (!localPath(path) || !outside(root,path) || !existsSync(path)) return false;
      pinnedRoot(path);
      return true;
    };
    const rustup=env.RUSTUP_HOME||join(homedir(),'.rustup');
    if (installed(rustup) && installed(join(rustup,'toolchains'))) child.RUSTUP_HOME=rustup;
    const cache=env.CARGO_HOME||join(homedir(),'.cargo');
    if (installed(cache) && installed(join(cache,'registry')) &&
        !['credentials','credentials.toml','config','config.toml'].some(n=>existsSync(join(cache,n)))) {
      child.CARGO_HOME=cache;
    }
    if (windows) {
      // A portable MSVC installation needs its linker and import libraries.
      const linker=(env.PATH??'').split(delimiter).find(d=>/[/\\]MSVC[/\\]/i.test(d) &&
        installed(d) && existsSync(join(d,'link.exe')));
      if (linker) {
        child.PATH+=delimiter+linker;
        const libs=(env.LIB??'').split(delimiter).filter(d=>/[/\\](?:MSVC|Windows Kits)[/\\]/i.test(d) && installed(d));
        if (libs.length) child.LIB=libs.join(delimiter);
      }
    }
  }
  return child;
}

// Bound both pipes together, independently of the much smaller API reply.
const OUTPUT_LIMIT=8*1024*1024;
function capture(plan:Plan, temp:string, signal:AbortSignal, budget:number, timeout:number) {
  const {file,root,cmd,runner}=plan;
  const environmentVars=environment(plan,temp);
  const args=cmd[0]==='git'?prepareGit(root,temp,cmd,environmentVars,file):plan.args;
  plan.verify();
  requireSafe(!signal.aborted && budget>0);
  return new Promise<{exitCode:number;stdout:Buffer;stderr:Buffer}>((resolve,reject)=>{
    // Job Object also reaps descendants if the process or the app dies.
    const child=spawn(windows ? runner! : file,
      windows ? ['--job-runner',String(process.pid),'--',file,...args] : args,
      {cwd:root,env:environmentVars,shell:false,windowsHide:true,detached:!windows,stdio:['ignore','pipe','pipe']});
    const pipe=()=>({blocks:[] as Buffer[],used:0});
    const stdout=pipe(),stderr=pipe();
    let size=0;
    let stopped:string|undefined;
    const stop=(reason:string)=>{
      if (stopped) return;
      stopped=reason;
      if (!windows && child.pid) {
        try { process.kill(-child.pid,'SIGKILL'); } catch { /* may already have exited */ }
      }
      void killTree(child).catch(()=>{ /* wait for close */ });
    };
    const abort=()=>stop('PROJECT_CANCELLED');
    const timer=setTimeout(()=>stop('PROJECT_TIMEOUT'),timeout);
    signal.addEventListener('abort',abort,{once:true});
    if (signal.aborted) abort();
    const add=(dest:ReturnType<typeof pipe>)=>(data:Buffer)=>{
      if (stopped) return;
      size+=data.length;
      if (size>OUTPUT_LIMIT) return stop('PROJECT_LIMIT');
      // Fixed blocks keep a stream of tiny writes linear in the byte limit.
      for (let pos=0;pos<data.length;) {
        const offset=dest.used%65536;
        if (!offset) dest.blocks.push(Buffer.alloc(65536));
        const count=data.copy(dest.blocks[dest.blocks.length-1],offset,pos);
        dest.used+=count;
        pos+=count;
      }
    };
    child.stdout.on('data',add(stdout));
    child.stderr.on('data',add(stderr));
    child.once('error',()=>stop('PROJECT_UNAVAILABLE'));
    child.stdout.once('error',()=>stop('PROJECT_UNAVAILABLE'));
    child.stderr.once('error',()=>stop('PROJECT_UNAVAILABLE'));
    child.once('close',code=>{
      clearTimeout(timer);
      signal.removeEventListener('abort',abort);
      if (stopped || code===null) reject(Error(stopped??'PROJECT_UNAVAILABLE'));
      else resolve({exitCode:code,stdout:Buffer.concat(stdout.blocks,stdout.used),stderr:Buffer.concat(stderr.blocks,stderr.used)});
    });
  });
}

function filtered(text:string, root:string, temp:string) {
  requireSafe(!/(?:^|[\\/\s])\.(?:env|ssh|aws|npmrc|netrc)(?:\b|$)/im.test(text));
  for (const dir of [root,temp,homedir()]) {
    text=text.replaceAll(dir,'<local>').replaceAll(dir.replaceAll('\\','/'),'<local>');
  }
  // Preserve stack line numbers and the diagnostic after a path.
  return text.replace(/(?:[A-Za-z]:[\\/]|\\\\|(?<![\w./:>])\/)(?:[^\r\n\\/:<>|"'()]+[\\/])*[^\s\\/:<>"'()|]*/g,'<local>');
}

function fitOutput(exitCode:number, stdout:string, stderr:string, git:boolean, budget:number,
  partial:boolean, clipped:boolean) {
  const result={exitCode,stdout,stderr,...(partial?{partial:true}:{})};
  const fits=(data:typeof result)=>Buffer.byteLength(JSON.stringify(JSON.stringify({ok:true,data})))<=budget;
  if (!clipped && fits(result)) return result;
  // Keep Unicode scalars intact. Budget includes both levels of JSON escaping.
  const out=Array.from(stdout),err=Array.from(stderr);
  const take=(chars:string[],n:number)=>(git?chars.slice(0,n):chars.slice(chars.length-n)).join('');
  const cut=(n:number)=>{
    const a=Math.min(out.length,Math.max(Math.floor(n/2),n-err.length));
    return {exitCode,stdout:take(out,a),stderr:take(err,n-a),partial:true,truncated:git?'tail':'head'};
  };
  let lo=0,hi=out.length+err.length;
  while (lo<hi) {
    const mid=Math.ceil((lo+hi)/2);
    if (fits(cut(mid))) lo=mid;
    else hi=mid-1;
  }
  return cut(lo);
}

export async function runProjectCommand(plan:Plan, signal:AbortSignal, remaining:number,
  spend:(n:number)=>void, timeout=plan.cmd[0]==='git'?15_000:600_000) {
  const base=realpathSync.native(tmpdir());
  requireSafe(outside(plan.root,base));
  const temp=mkdtempSync(join(base,'tellurion-command-'));
  const id=pinnedRoot(temp);
  const budget=Math.min(remaining,FILE_BYTES);
  try {
    const result=await capture(plan,temp,signal,budget,timeout).catch(err=>{
      if (err?.message==='PROJECT_LIMIT') spend(budget);
      throw err;
    });
    spend(Math.min(budget,result.stdout.length+result.stderr.length));
    requireSafe(!signal.aborted);
    const git=plan.cmd[0]==='git';
    // Git errors can contain private paths or config. Return no diagnostic text.
    if (git && result.exitCode!==0) throw Error('PROJECT_UNAVAILABLE');
    try {
      let raw=result.stdout.toString('utf8');
      const err=git?'':result.stderr.toString('utf8');
      const list=git && (plan.cmd[1]==='status' || (plan.cmd[1]==='diff' && !!plan.cmd[2]));
      // Scan before clipping or masking, including any discarded prefix.
      safeText(list?raw.replaceAll('\0','\n'):raw,OUTPUT_LIMIT);
      safeText(err,OUTPUT_LIMIT);
      const cap=2*FILE_BYTES;
      const clipped=raw.length>cap || err.length>cap;
      if (git && raw.length>cap) {
        const end=raw.lastIndexOf(list?'\0':'\n',cap-1);
        raw=raw.slice(0,end+1);
      }
      const parsed:{text:string;partial?:boolean}=git ? gitText(plan.root,plan.cmd,raw) : {text:raw};
      const clean=(text:string)=>{
        // Never start in the middle of an absolute path in a cut line.
        if (!git && text.length>cap) {
          const start=text.length-cap;
          const prefix=text.slice(text.lastIndexOf('\n',start-1)+1,start);
          const end=text.indexOf('\n',start);
          text=/[\\/:]/.test(prefix)?(end<0?'':text.slice(end+1)):text.slice(start);
          if (/^[\udc00-\udfff]/.test(text)) text=text.slice(1);
        }
        return filtered(text,plan.root,temp);
      };
      return fitOutput(result.exitCode,clean(parsed.text),clean(err),git,budget,!!parsed.partial,clipped);
    } catch { throw Error('PROJECT_OUTPUT_BLOCKED'); }
  } finally {
    // Only remove this invocation's private directory if it still has its
    // original identity. A project script may have replaced it.
    try {
      if (dirname(temp)===base && pinnedRoot(temp)===id) await rm(temp,{recursive:true,force:true,maxRetries:2});
    } catch { /* never follow a replacement or expose cleanup details */ }
  }
}
