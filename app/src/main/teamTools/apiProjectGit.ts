import { copyFileSync, existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, relative } from 'node:path';
import { pinnedRoot, projectPath, requireSafe, safeText } from './apiProjectDisk';
import type { ProjectCommand } from './apiCommandPolicy';

// Read ordinary, primary workspaces only. A .git file may point at an
// unrelated checkout. Never run git (even "config") in the real gitdir.
function regular(file:string, limit:number) {
  const st=lstatSync(file);
  requireSafe(st.isFile() && st.nlink===1 && st.size<=limit &&
    relative(file,realpathSync.native(file))==='');
  return file;
}

function head(dir:string) {
  const value=readFileSync(regular(join(dir,'HEAD'),1024),'utf8').trim();
  const hash=/^[a-f0-9]{40}$/;
  if (hash.test(value)) return value;
  requireSafe(value.startsWith('ref: refs/heads/'));
  const ref=value.slice(5);
  requireSafe(ref.split('/').every(part=>/^[\p{L}\p{N}_-][\p{L}\p{N}_.-]*$/u.test(part) &&
    !part.endsWith('.') && !part.includes('..')));
  const loose=join(dir,ref);
  if (existsSync(loose)) {
    const id=readFileSync(regular(loose,128),'utf8').trim();
    requireSafe(hash.test(id));
    return id;
  }
  const packed=join(dir,'packed-refs');
  if (existsSync(packed)) {
    for (const line of readFileSync(regular(packed,4*1024*1024),'utf8').split(/\r?\n/)) {
      if (line.slice(40)===' '+ref && hash.test(line.slice(0,40))) return line.slice(0,40);
    }
  }
  return 'ref: refs/heads/unborn';
}

// Only copy two validated scalar settings. Do not open includes or run
// Git in the caller's gitdir. Unknown values cannot become flags or paths.
function lineEndings(file:string, original:string) {
  const home=process.env.HOME || homedir();
  const system=process.platform==='win32'
    ? [join(dirname(dirname(file)),'etc','gitconfig')]
    : ['/etc/gitconfig','/usr/local/etc/gitconfig'];
  const paths=[...system,join(process.env.XDG_CONFIG_HOME || join(home,'.config'),'git','config'),
    join(home,'.gitconfig'),join(original,'config')];
  const settings=new Map<string,string>();
  for (const path of paths) {
    if (!isAbsolute(path) || (process.platform==='win32' && !/^[a-z]:\\/i.test(path))) continue;
    try {
      if (!existsSync(path)) continue;
      const lines=readFileSync(regular(path,256*1024),'utf8').split(/\r?\n/);
      let core=false;
      for (const raw of lines) {
        const line=raw.trim().toLowerCase();
        if (line.startsWith('[')) core=/^\[core\]\s*(?:[#;].*)?$/.test(line);
        if (!core) continue;
        const m=/^(autocrlf|eol)\s*=\s*("?)(true|false|input|lf|crlf|native)\2\s*(?:[#;].*)?$/.exec(line);
        if (m && (m[1]==='autocrlf'?['true','false','input']:['lf','crlf','native']).includes(m[3])) {
          settings.set(m[1],m[3]);
        }
      }
    } catch { /* inaccessible optional config: fall back to the previous layer */ }
  }
  return [...settings].flatMap(([key,value])=>['-c','core.'+key+'='+value]);
}

// Do not load repository config, includes, aliases, hooks, filter drivers,
// external diff/textconv, user attributes, fsmonitor or credential helpers.
// Only the object database is shared. The index and HEAD are disposable.
export function prepareGit(root:string, temp:string, cmd:ProjectCommand, env:NodeJS.ProcessEnv, file:string) {
  const original=join(root,'.git');
  pinnedRoot(original);
  const objects=join(original,'objects');
  pinnedRoot(objects);
  for (const name of ['info','pack']) {
    const dir=join(objects,name);
    if (existsSync(dir)) pinnedRoot(dir);
  }
  for (const name of ['commondir','objects/info/alternates','objects/info/http-alternates']) {
    requireSafe(!existsSync(join(original,name)));
  }
  const dir=join(temp,'repo');
  mkdirSync(join(dir,'refs'),{recursive:true});
  mkdirSync(join(dir,'objects'));
  writeFileSync(join(dir,'HEAD'),head(original)+'\n',{flag:'wx'});
  const index=join(original,'index');
  if (cmd[1]!=='log' && existsSync(index)) {
    copyFileSync(regular(index,32*1024*1024),join(dir,'index'));
  }
  const empty=join(temp,'empty');
  writeFileSync(empty,'',{flag:'wx'});
  Object.assign(env,{
    GIT_DIR:dir,GIT_WORK_TREE:root,GIT_OBJECT_DIRECTORY:objects,
    GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:empty,GIT_ATTR_NOSYSTEM:'1',
    GIT_OPTIONAL_LOCKS:'0',GIT_NO_LAZY_FETCH:'1',GIT_TERMINAL_PROMPT:'0',GIT_ALLOW_PROTOCOL:'',
  });
  const args=['--no-pager','--no-replace-objects','-c','core.hooksPath='+join(temp,'no-hooks'),
    '-c','core.quotePath=false','-c','core.untrackedCache=false','-c','core.attributesFile='+empty,
    '-c','color.ui=false','-c','submodule.recurse=false'];
  if (process.platform==='win32') args.push('-c','core.fileMode=false','-c','core.ignoreCase=true');
  args.push(...lineEndings(file,original));
  if (cmd[1]==='status') return [...args,'status','--porcelain=v1','-z','--no-renames','--ignore-submodules=all'];
  if (cmd[1]==='log') return [...args,'log','-10','--format=%h %s','--no-decorate','--no-notes',
    '--no-show-signature','--no-ext-diff','--no-textconv','--'];
  return [...args,'diff','--no-ext-diff','--no-textconv','--no-renames','--ignore-submodules=all',
    ...(cmd[2] ? ['--numstat','-z'] : []),'--'];
}

// S400a also excludes links. A patch can include the bytes behind an
// otherwise harmless-looking tracked path. Deleted paths have no worktree file.
function patchPath(root:string, path:string) {
  const parts=projectPath(path).split('/');
  let abs=root;
  for (const [index,part] of parts.entries()) {
    abs=join(abs,part);
    const stat=lstatSync(abs,{throwIfNoEntry:false});
    if (!stat) return;
    requireSafe(!stat.isSymbolicLink() && relative(abs,realpathSync.native(abs))==='');
    requireSafe(index===parts.length-1 ? stat.isFile() && stat.nlink===1 : stat.isDirectory());
  }
}

// Avoid leaking even names of private files. Parse NUL-delimited records
// where possible. Fail closed on an unfamiliar patch header or binary data.
export function gitText(root:string, cmd:ProjectCommand, raw:string) {
  if (cmd[1]==='log') return {text:raw};
  if (cmd[1]==='diff' && !cmd[2]) {
    const lines=raw.split('\n');
    requireSafe(!raw || raw.startsWith('diff --git '));
    for (const line of lines) {
      if (line.startsWith('diff --git ')) {
        const match=/^diff --git a\/(.+) b\/\1$/.exec(line);
        requireSafe(match);
        patchPath(root,match[1]);
      } else if (line.startsWith('--- ') || line.startsWith('+++ ')) {
        const file=line.slice(4).trimEnd();
        if (file!=='/dev/null') {
          requireSafe(/^[ab]\//.test(file));
          projectPath(file.slice(2));
        }
      } else requireSafe(!/^(?:Binary files |GIT binary patch|(?:index .* |.*mode )120000$)/.test(line));
    }
    return {text:raw};
  }
  let partial=false;
  const rows:string[]=[];
  requireSafe(!raw || raw.endsWith('\0'));
  for (const record of raw.split('\0')) {
    if (!record) continue;
    const status=cmd[1]==='status';
    const match=(status ? /^([ MADRCU?!]{2}) (.+)$/ : /^(\d+\t\d+)\t(.+)$/).exec(record);
    if (!match) { partial=true; continue; }
    const name=match[2];
    try {
      projectPath(name.endsWith('/') ? name.slice(0,-1) : name,name.endsWith('/'));
      safeText(name);
      rows.push(cmd[2]==='--name-only' ? name : match[1]+' '+name);
    } catch { partial=true; /* hidden, sensitive, or unsupported name */ }
  }
  return {text:rows.join('\n'),partial};
}
