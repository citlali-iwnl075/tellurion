// Static allowlist. Detection never executes a CLI, a shell, npm or an installer.
import { closeSync, openSync, readSync, accessSync, constants, readFileSync, realpathSync, statSync } from 'node:fs';
import { basename, dirname, delimiter, isAbsolute, join, relative, resolve, sep } from 'node:path';

const catalog = [
  ['qwen','Qwen Code','qwen',['--acp'],'qwen','https://github.com/QwenLM/qwen-code#installation','@qwen-code/qwen-code'],
  ['kimi','Kimi Code','kimi',['acp'],'moonshot','https://github.com/MoonshotAI/kimi-code#installation','@moonshot-ai/kimi-code'],
  ['copilot','GitHub Copilot CLI','copilot',['--acp','--stdio'],'github','https://github.com/github/copilot-cli#installation','@github/copilot'],
  ['cursor','Cursor CLI','cursor-agent',['acp'],'cursor','https://cursor.com/docs/cli/installation'],
  ['opencode','OpenCode','opencode',['acp'],'opencode','https://opencode.ai/docs/','@opencode/cli','opencode-ai'],
  ['gemini-cli','Gemini CLI','gemini',['--acp'],'google','https://geminicli.com','@google/gemini-cli'],
  ['codebuddy','CodeBuddy','codebuddy',['--acp'],'codebuddy','https://www.codebuddy.cn/cli/','@tencent-ai/codebuddy-code'],
  ['droid','Droid','droid',['exec', '--output-format', 'acp-daemon'],'droid','https://factory.ai/product/cli','droid'],
  ['goose','Goose','goose',['acp'],'goose','https://block.github.io/goose/'],
  ['auggie','Auggie','auggie',['--acp'],'auggie','https://www.augmentcode.com/','@augmentcode/auggie'],
  ['qoder','Qoder','qoder',['--acp'],'qoder','https://qoder.com','@qoder-ai/qodercli'],
  ['vibe','Mistral Vibe','vibe-acp',[],'vibe','https://mistral.ai/products/vibe'],
  ['kiro','Kiro','kiro-cli',['acp'],'kiro','https://kiro.dev/docs/cli/acp/'],
  ['hermes','Hermes','hermes',['acp'],'hermes','https://github.com/NousResearch/hermes-agent'],
  ['snow','Snow CLI','snow',['--acp'],'snow','https://github.com/mayday-wpf/snow-cli','snow-ai'],
  ['aion-cli','Aion CLI','',[],'aion-cli','https://github.com/iOfficeAI/AionUi'],
  ['openclaw','OpenClaw','openclaw',['acp'],'openclaw','https://github.com/openclaw/openclaw','openclaw'],
  ['pi','Pi','pi-acp',[],'pi','https://github.com/svkozak/pi-acp','pi-acp'],
  ['autohand','Autohand Code','autohand',['--acp'],'autohand','https://github.com/autohandai/code-cli/blob/main/docs/guides/ACP.md'],
  ['deepagents','DeepAgents','deepagents-acp',[],'deepagents','https://docs.langchain.com/oss/javascript/deepagents/overview','deepagents-acp'],
  ['dimcode','DimCode','dimcode',['acp'],'dimcode','https://dimagent.cn/','dimcode'],
  ['dirac','Dirac','dirac',['--acp'],'dirac','https://dirac.run','dirac-cli'],
  ['glm-agent','GLM Agent','glm-acp-agent',[],'zhipu','https://github.com/stefandevo/glm-acp-agent','glm-acp-agent'],
  ['grok-build','Grok Build','grok',['agent', 'stdio'],'grok-build','https://x.ai/cli','@xai-official/grok'],
  ['kilo','Kilo Code','kilo',['acp'],'kilo','https://kilo.ai/','@kilocode/cli'],
  ['nova','Nova','nova',['acp'],'nova','https://www.compassap.ai/portfolio/nova.html','@compass-ai/nova'],
  ['sigit','siGit Code','sigit',[],'sigit','https://github.com/getsigit/sigit','@getsigit/sigit','@smbcloud/sigit'],
  ['amp','Amp','amp-acp',[],'amp','https://github.com/tao12345666333/amp-acp'],
  ['cortex-code','Cortex Code','cortex',['acp', 'serve'],'cortex-code','https://docs.snowflake.com/en/user-guide/cortex-code/cortex-code'],
  ['corust-agent','Corust Agent','corust-agent-acp',[],'corust-agent','https://corust.ai/'],
  ['devin','Devin','devin',['acp'],'devin','https://docs.devin.ai/cli'],
  ['harn','Harn','harn',['serve', 'acp'],'harn','https://harnlang.com'],
  ['junie','Junie','junie',['--acp=true'],'junie','https://junie.jetbrains.com'],
  ['poolside','Poolside','pool',['acp'],'poolside','https://poolside.ai'],
  ['stakpak','Stakpak','stakpak',['acp'],'stakpak','https://stakpak.dev'],
  ['vtcode','VT Code','vtcode',['acp'],'vtcode','https://github.com/vinhnx/VTCode/blob/main/docs/guides/zed-acp.md'],
  ['mimo-code','MiMo Code','mimo',['acp'],'mimo-code','https://github.com/XiaomiMiMo/MiMo-Code','@mimo-ai/cli'],
  ['omp','omp','omp',['acp'],'omp','https://github.com/can1357/oh-my-pi'],
  ['cline','Cline','cline',['--acp'],'cline','https://cline.bot/cli','cline'],
  ['gitlab-duo','GitLab Duo','duo',['acp'],'gitlab-duo','https://docs.gitlab.com/user/gitlab_duo_cli/use/#use-the-gitlab-duo-cli-in-an-acp-client'],
  ['minimax-code','MiniMax Code','mcode',['acp'],'minimax','https://agent.minimax.io','@minimax-ai/code'],
  ['kimchi','Kimchi','kimchi',['--mode', 'acp'],'kimchi','https://kimchi.dev'],
  ['crow-cli','Crow CLI','crow-cli',['acp'],'crow-cli','https://crow-ai.dev'],
  ['fast-agent','fast-agent','fast-agent-acp',[],'fast-agent','https://fast-agent.ai'],
  ['minion-code','Minion Code','minion-code',['acp'],'minion-code','https://github.com/femto/minion-code'],
].map(([id,name,command,args,icon,installUrl,npm,npmOld])=>Object.freeze({
  // npmOld: the name an older installation still has.
  id,name,command,args:Object.freeze(args),icon,installUrl,npm,npmOld,enabled:command!=='',
  detection:npm?'path-or-npm-bin':'path',
}));

function executable(path,script=false) {
  if (!statSync(path,{throwIfNoEntry:false})?.isFile()) return null;
  accessSync(path,script?constants.R_OK:constants.X_OK);
  const real=realpathSync(path);
  if (/\.(bat|cmd|ps1)$/i.test(real)) return null;
  return real;
}

// Windows npm shims are batch files. Resolve the declared bin inside the
// known package instead, never interpret shim text or guess shell quoting.
const nodeBins=new Set(['codebuddy','droid','grok','kilo','cline']);
export function isNodeBin(id,path) {
  return nodeBins.has(id) && basename(path)===catalog.find(a=>a.id===id).command;
}

function nodeHeader(path) {
  const fd=openSync(path,'r');
  try {
    const buf=Buffer.alloc(80);
    return /^#!\/usr\/bin\/env node\r?\n/.test(buf.toString('utf8',0,readSync(fd,buf)));
  } finally { closeSync(fd); }
}

function npmBin(dir,entry,name=entry.npm) {
  if (!statSync(join(dir,'node_modules',name),{throwIfNoEntry:false})?.isDirectory()) return null;
  const root=realpathSync(join(dir,'node_modules',name));
  const file=join(root,'package.json');
  if (statSync(file).size>262144) return null;
  const pkg=JSON.parse(readFileSync(file,'utf8'));
  if (pkg.name!==name) return null;
  const bin=typeof pkg.bin==='string'?pkg.bin:pkg.bin?.[entry.command];
  if (typeof bin!=='string' || isAbsolute(bin)) return null;
  const native=process.platform==='win32' && entry.id==='opencode' && /^(?:\.[\\/])?bin[\\/]opencode\.exe$/i.test(bin);
  const nodeBin=nodeBins.has(entry.id) && bin==='bin/'+entry.command;
  if (!native && !nodeBin && !/\.[cm]?js$/i.test(bin)) return null;
  const path=executable(resolve(root,bin),!native);
  if (!path) return null;
  const rel=relative(root,path);
  if (native) return rel===join('bin','opencode.exe') ? path : null;
  if (nodeBin) return rel===join('bin',entry.command) && nodeHeader(path) ? path : null;
  if (!/\.[cm]?js$/i.test(path)) return null;
  return !isAbsolute(rel) && !rel.startsWith('..'+sep) ? path : null;
}

// Cursor's Windows launcher is a batch file. Accept only an unambiguous
// version under the official installation or the unpacked registry bundle.
function cursorBundle(dir) {
  const root=realpathSync(dir);
  const launcher=join(root,'cursor-agent.cmd');
  const info=statSync(launcher);
  if (!info.isFile() || info.size>65536 || relative(root,realpathSync(launcher))!=='cursor-agent.cmd') return null;
  let folder=root;
  if (basename(root).toLowerCase()!=='dist-package') {
    if (!process.env.LOCALAPPDATA || relative(join(process.env.LOCALAPPDATA,'cursor-agent'),root)) return null;
    const versions=new Set(readFileSync(launcher,'utf8').match(/\b\d{4}\.\d{2}\.\d{2}-[a-f0-9]{6,40}\b/gi));
    if (versions.size!==1) return null;
    folder=join(root,'versions',[...versions][0]);
  }
  const script=join(folder,'index.js'), node=join(folder,'node.exe');
  return executable(script,true)===script && executable(node)===node ? script : null;
}

export function agentLaunch(id,path) {
  const args=agentArgs(id);
  if (process.platform==='win32' && id==='cursor' && basename(path)==='index.js') {
    return {program:join(dirname(path),'node.exe'),args:[path,...args]};
  }
  return {program:path,args};
}

export function findAgent(id,search=process.env.PATH??'') {
  const entry=catalog.find(a=>a.id===id);
  if (!entry?.enabled) return null;
  for (const piece of search.split(delimiter)) {
    const dir=piece.trim().replace(/^"(.+)"$/,'$1');
    if (!isAbsolute(dir) || (process.platform==='win32' && !/^[a-z]:[\\/]/i.test(dir))) continue;
    const names=[entry.command];
    if (process.platform==='win32') {
      if (id==='gitlab-duo') names.push(process.arch==='arm64'?'duo-windows-arm64':'duo-windows-x64-baseline');
      if (id==='poolside') names.push(process.arch==='arm64'?'pool-windows-arm64':'pool-windows-amd64');
    }
    for (const name of names) {
      try {
        const path=executable(join(dir,name+(process.platform==='win32'?'.exe':'')));
        if (path) return path;
      } catch { /* next candidate */ }
    }
    if (process.platform==='win32' && id==='cursor') {
      try { const path=cursorBundle(dir); if (path) return path; } catch { /* absent */ }
    }
    for (const name of [entry.npm,entry.npmOld]) if (name) {
      try { const path=npmBin(dir,entry,name); if (path) return path; } catch { /* absent */ }
    }
  }
  return null;
}

export function agentCatalog(search) {
  return catalog.map(entry=>({...entry,installed:!!findAgent(entry.id,search)}));
}

export function supportsAcp(id) {
  return catalog.some(entry=>entry.id===id && entry.enabled);
}

export function agentArgs(id) {
  const agent=catalog.find(a=>a.id===id && a.enabled);
  if (!agent) throw Error('NOT_CONFIGURED');
  return [...agent.args];
}
