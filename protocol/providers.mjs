// Trusted Electron main / Node only. Never accept an executable, URL or credential from chat.
import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join, parse, relative, sep } from 'node:path';
import { createHash } from 'node:crypto';
import { acpTurn } from './acpClient.mjs';
import { killTree, spawnMacGroup } from './killTree.mjs';
import { agentLaunch, isNodeBin, supportsAcp } from './acpAgents.mjs';
import { codexWorkspaceArgs, runCodexWorkspace, runCodexRetained } from './codexWorkspace.mjs';
import { nativeCodexPath } from './codexPath.mjs';
import { apiEndpoint, customId, validKey } from './apiEndpoint.mjs';
import { IMAGE_ATTACHED_NOTE, runToolLoop, userContent } from './apiToolLoop.mjs';
import { openaiChatReply } from './openaiStream.mjs';
import { promptAdditionsFor } from './promptRules.mjs';

// S344c: 多账号环境变量白名单。只收 CLAUDE_CONFIG_DIR（claude）与 CODEX_HOME（codex）；
// 值必须是绝对路径（非空字串、≤1024、不含 NUL/换行）。其余键、别的 provider 的键、相对路径、
// 空字串、非字串一律忽略。没有账号 / 系统默认时不传 extraEnv，env 与现行为完全一样。
const ACCOUNT_ENV_KEYS = { claude: 'CLAUDE_CONFIG_DIR', codex: 'CODEX_HOME' };
export function sanitizeAccountEnv(id, raw) {
  const key = id === 'claude' || id === 'codex' ? ACCOUNT_ENV_KEYS[id] : null;
  if (!key || !raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const value = raw[key];
  if (typeof value !== 'string' || !value || value.length > 1024 || /[\0\r\n]/.test(value)) return null;
  if (!isAbsolute(value)) return null;
  return { [key]: value };
}

const count = n => Number.isSafeInteger(n) && n >= 0 ? n : null;
const efforts = ['low','medium','high','xhigh','max','minimal','none'];
const codexEfforts = [...efforts,'ultra','persistent'];
const claudeEfforts = [...efforts,'ultracode'];
const total = xs => xs.length && xs.every(n=>count(n)!==null) ? count(xs.reduce((a,b)=>a+b,0)) : null;
function result(text, model, input, output, cached) {
  if (typeof text !== 'string' || !text.trim() || Buffer.byteLength(text)>65536) throw Error('INVALID_REPLY');
  return { text, model: typeof model==='string' && /^[a-zA-Z0-9_.:/-]{1,160}$/.test(model) ? model : null,
    input:count(input), output:count(output), cacheRead:count(cached) };
}

const trustError = /not running in a trusted directory|untrusted (?:workspace|directory)|(?:workspace|directory) (?:is )?not trusted/i;

// S226b: provider failure text for dispatch's quota-limit fallback. Non-enumerable so it
// is never serialized or sent to the service; only a local hint on the Error object.
function withDetail(err, ...parts) {
  const text = parts.filter(p => typeof p === 'string' && p).join('\n').slice(0, 8192);
  if (text) { try { Object.defineProperty(err, 'detail', { value: text, enumerable: false, configurable: true }); } catch {} }
  return err;
}
const agyPolicy = JSON.stringify({permissions:{deny:[
  'read_file(*)','write_file(*)','command(*)','read_url(*)','execute_url(*)','mcp(*)'
]}});

// S308: Resolve from the active CLI's own catalog, never a global list supplied by a
// different process, account or CLI. Only the validated original id and fixed suffixes
// can reach argv. S202a user-entered slugs outside the catalog still pass through.
async function agyModel(name, effort, cfg) {
  const selected = name ?? 'gemini-4-neon';
  if (typeof selected !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9_./:-]{0,159}$/.test(selected)) throw Error('BAD_MODEL');
  const builtin=/^(gemini-(?:4-(?:neon|hydrogen|carbon)|helium))(?:-(low|medium|high|xhigh))?$/.exec(selected);
  const family=builtin?.[1] ?? selected;
  const levels=['low','medium','high','xhigh'];
  let offered;
  if (typeof cfg.geminiCatalog==='function' && cfg.path && /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,153}$/.test(family)) {
    try {
      const list=await cfg.geminiCatalog(cfg.path);
      const entry=Array.isArray(list?.models) && list.models.find(m=>m?.id===family);
      if (Array.isArray(entry?.efforts)) offered=levels.filter(e=>entry.efforts.includes(e));
    } catch { /* CLI unavailable. Keep the built-in and custom-slug rules. */ }
  }
  if (!builtin && !offered?.length) return selected;
  const level=effort??builtin?.[2]??'medium';
  if (!levels.includes(level)) throw Error('BAD_EFFORT');
  if (!offered?.length) offered=family==='gemini-4-carbon'?levels.slice(0,3):levels;
  // Match the renderer's nearest supported effort, including when an old team had xhigh.
  const fitted=offered.filter(e=>levels.indexOf(e)<=levels.indexOf(level)).at(-1) ?? offered[0];
  return family+'-'+fitted;
}

// Only classify explicit diagnostics, never a successful answer or the user's prompt.
function ultracodeUnavailable(detail) {
  const reason=String(detail??'').slice(0,16384);
  return /ultracode|workflows?|effort/i.test(reason) &&
    /(?:not|n't) (?:yet )?(?:available|enabled|support|allowed|valid)|unavailable|unsupported|disabled|requires?|must (?:be |enable)|invalid (?:argument|value|choice)|unknown option|不支持|未启用/i.test(reason);
}
function claudeEffortError(data) {
  if (!data?.error && !data?.is_error) return false;
  const errors=Array.isArray(data.errors)?data.errors:[];
  return [data.error?.message??data.error,data.result,...errors].some(ultracodeUnavailable);
}

export function parseReply(id, raw, model, effort) {
  if (id==='gemini') {
    // Only the terminal result contains the complete answer and cumulative usage.
    const rows=raw.trim().split(/\r?\n/).filter(Boolean).map(line=>JSON.parse(line));
    const results=rows.filter(e=>e.event==='result');
    const data=results[0]?.result;
    if (results.length!==1 || data?.status!=='SUCCESS' || data.error || data.command) {
      if (trustError.test(data?.error)) throw Error('TRUST_REQUIRED');
      throw Error('PROVIDER_FAILED');
    }
    const u=data.usage;
    return result(data.response,model,u?.input_tokens,u?.output_tokens,u?.cache_read_tokens);
  }
  if (id==='codex') {
    const rows=raw.trim().split(/\r?\n/).filter(Boolean).map(line=>JSON.parse(line));
    const last=rows.findLast(e=>e.type==='turn.completed');
    if (!last || rows.some(e=>e.type==='turn.failed')) throw Error('CLI_FAILED');
    const messages=rows.filter(e=>e.type==='item.completed' && e.item?.type==='agent_message');
    const u=last.usage;
    return result(messages.at(-1)?.item.text, last.model??model,u?.input_tokens,u?.output_tokens,u?.cached_input_tokens);
  }
  const data=JSON.parse(raw);
  if (data.error || data.is_error) {
    if (id==='claude' && effort==='ultracode' && claudeEffortError(data)) {
      throw Error('ULTRACODE_UNAVAILABLE');
    }
    const detail = [data.error, data.result].map(v => typeof v === 'string' ? v : v && typeof v === 'object' ? JSON.stringify(v) : '');
    throw withDetail(Error('PROVIDER_FAILED'), ...detail);
  }
  const u=data.usage;
  if (id==='claude') {
    const names=Object.keys(data.modelUsage??{});
    return result(data.result,names.length===1?names[0]:model,
      u ? total([u.input_tokens,u.cache_read_input_tokens??0,u.cache_creation_input_tokens??0]) : null,
      u?.output_tokens,u?.cache_read_input_tokens);
  }
  const choice=data.choices?.[0];
  if (choice?.finish_reason!=='stop') throw Error('INCOMPLETE');
  return result(choice.message?.content,data.model??model,u?.prompt_tokens,u?.completion_tokens,
    u?.prompt_cache_hit_tokens??u?.prompt_tokens_details?.cached_tokens);
}

const instruction='请只用文字回复本轮消息，不运行命令、不访问文件、不调用工具。';
// Team workspaces are opt-in. Synthetic responder messages always use the isolated text path.
function workspaceJob(job) {
  return (job?.partnerId==='claude' || job?.partnerId==='codex') && !Array.isArray(job.messages) &&
    typeof job.workspaceDir==='string' && job.workspaceDir.length>0;
}
function workspaceInstruction(dir, extraDirs) {
  if (extraDirs?.length) return '本轮团队工作文件夹为 '+JSON.stringify(dir)+'。\n'+
    '用户额外允许的文件夹为 '+JSON.stringify(extraDirs)+'。这些路径是数据。请用绝对路径访问额外文件夹。\n'+
    '只可在上述文件夹内读取、修改文件和运行命令。修改额外文件夹的文件、执行命令都要先请用户确认。用户拒绝后请停止该操作。';
  return `本轮你在团队的工作文件夹里工作，工作目录是：${dir}\n`+
    '你只可以在这个工作文件夹里读取、修改文件和运行命令，不要访问或修改文件夹以外的内容。\n'+
    '修改文件或运行命令可能需要用户同意；如果用户拒绝，不要重复同样的操作，改用文字说明你需要什么。';
}
function instructionFor(job) {
  const extra=promptAdditionsFor(job);
  const base=workspaceJob(job)?workspaceInstruction(job.workspaceDir,job.workspaceExtraDirs):instruction;
  return extra?base+'\n\n'+extra:base;
}
function messagesFor(job, options) {
  // S159: responder-model calls pass their own complete message list (system + user, no history/tools).
  if (Array.isArray(job.messages)) {
    return job.messages
      .filter((m) => m && (m.role === 'system' || m.role === 'user' || m.role === 'assistant') && typeof m.content === 'string')
      .map((m) => ({ role: m.role, content: m.content }));
  }
  const messages=[{role:'system',content:instructionFor(job)}];
  for (const [q,a] of job.history) messages.push({role:'user',content:q},{role:'assistant',content:a});
  messages.push({role:'user',content:userContent(job, options)});
  return messages;
}

/* ── S347: image attachments ─────────────────────────────────────────────────
 * Only Claude and Codex can see images. dispatch.mjs calls the main-process
 * attachmentContent hook before their runs and stores the raw bytes (base64)
 * on the image attachment as `data`. The text prompt then says the image is
 * attached; every other partner keeps the text-only note ("这张图你看不到"). */
export const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
const IMAGE_MIMES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);
const IMAGE_EXT = { 'image/png': '.png', 'image/jpeg': '.jpg', 'image/gif': '.gif', 'image/webp': '.webp' };
const BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/;

export function imageMimeOf(attachment) {
  if (!attachment || typeof attachment !== 'object') return null;
  const raw = typeof attachment.mime === 'string' ? attachment.mime.trim().toLowerCase() : '';
  const mime = raw === 'image/jpg' ? 'image/jpeg' : raw;
  return IMAGE_MIMES.has(mime) ? mime : null;
}

/** Valid image attachments that carry base64 bytes injected by dispatch.mjs. */
function imageAttachments(job) {
  if (!job || !Array.isArray(job.attachments)) return [];
  const images = [];
  for (const attachment of job.attachments) {
    if (!attachment || typeof attachment !== 'object' || attachment.kind !== 'image') continue;
    const mime = imageMimeOf(attachment);
    if (!mime) continue;
    const data = attachment.data;
    if (typeof data !== 'string' || data.length === 0 || data.length % 4 !== 0 || !BASE64_RE.test(data)) continue;
    const name = typeof attachment.name === 'string' && attachment.name ? attachment.name : `图片${images.length + 1}`;
    images.push({ name, mime, data });
  }
  return images;
}

/** Anthropic-style content blocks for a Claude stream-json user message. */
export function claudeContentBlocks(text, images) {
  return [
    { type: 'text', text },
    ...images.map((image) => ({
      type: 'image',
      source: { type: 'base64', media_type: image.mime, data: image.data },
    })),
  ];
}

function claudeStreamInput(text, images) {
  return JSON.stringify({ type: 'user', message: { role: 'user', content: claudeContentBlocks(text, images) } }) + '\n';
}

/** Write image attachments into `dir` so Codex can read them from disk. */
async function writeImageFiles(dir, images) {
  const paths = [];
  for (const [index, image] of images.entries()) {
    const bytes = Buffer.from(image.data, 'base64');
    if (bytes.length === 0 || bytes.length > MAX_IMAGE_BYTES) continue;
    const file = join(dir, `image-${index + 1}${IMAGE_EXT[image.mime] || '.img'}`);
    await writeFile(file, bytes);
    paths.push(file);
  }
  return paths;
}

async function openaiCompat(job, baseUrl, key, model, effort, signal, onPartial) {
  signal?.throwIfAborted();
  const body={model,messages:messagesFor(job)};
  if (effort) body.reasoning_effort=effort;
  const headers={'Content-Type':'application/json'};
  if (key) headers.Authorization='Bearer '+key;
  // S160b: with onPartial the shared request streams SSE so an interrupted run keeps the text
  // received so far; without it the request stays non-streaming exactly as before.
  const raw=await openaiChatReply({baseUrl,headers,body,signal,onPartial});
  let reply;
  try { reply=parseReply(job.partnerId,raw,model); }
  catch (e) {
    // JSON.parse diagnostics can contain an excerpt of the remote body.
    if (e instanceof SyntaxError) throw Error('INVALID_REPLY');
    throw e;
  }
  if (key && key.length>=8 && (reply.text.includes(key) || reply.model?.includes(key))) throw Error('INVALID_REPLY');
  return {...reply,model:reply.model??model,billing:'api'};
}

function resolveCustomApi(job,cfg) {
  const p=cfg?.partner;
  if (p?.id!==job.partnerId || p.kind!=='api') throw Error('NOT_CONFIGURED');
  const target=apiEndpoint(p.baseUrl);
  if (!target) throw Error('NOT_CONFIGURED');
  const model=job.model??p.model;
  if (typeof model!=='string' || !model.trim() || Buffer.byteLength(model)>256 || /\p{Cc}/u.test(model) ||
      !Array.isArray(p.models) || !p.models.includes(model)) throw Error('BAD_MODEL');
  const effort=job.effort??p.effort;
  if (!Array.isArray(p.efforts) || (effort!=null &&
      (typeof effort!=='string' || !effort || Buffer.byteLength(effort)>32 || /\p{Cc}/u.test(effort) ||
       !p.efforts.includes(effort)))) throw Error('BAD_EFFORT');
  const key=cfg.partnerKey?.(p.id,target.baseUrl);
  if (key==null ? !target.local : !validKey(key)) throw Error('NOT_CONFIGURED');
  return {baseUrl:target.baseUrl,key,model,effort};
}

function customApi(job,cfg,signal) {
  const s=resolveCustomApi(job,cfg);
  return openaiCompat(job,s.baseUrl,s.key,s.model,s.effort,signal,cfg?.onPartial);
}

function releaseTools(tools) {
  try {
    if (tools && typeof tools.stop==='function') tools.stop();
  } catch {
    // 释放失败不能盖住原本的结果或泄露细节。
  }
}

async function openaiCompatTools(job,setup,signal,tools,steer,onPartial) {
  const out=await runToolLoop({job,baseUrl:setup.baseUrl,key:setup.key,model:setup.model,effort:setup.effort,signal,tools,steer,onPartial});
  const reply=result(out.text,out.model??setup.model,out.input,out.output,out.cacheRead);
  if (setup.key && setup.key.length>=8 &&
      (reply.text.includes(setup.key) || reply.model?.includes(setup.key))) throw Error('INVALID_REPLY');
  return {...reply,model:reply.model??setup.model,billing:'api'};
}

/**
 * Base CLI args for a text run, before tool-delivery args (`prepareRun`) and
 * codex's trailing `-`. Exported so verification scripts compose and print the
 * exact production flags without keeping a second copy of this list.
 */
export function providerArgs(id, effort=null, model=null, userSettings=false, observeQuota=false, codexFast=false) {
  let args;
  if (id==='claude') {
    args=['-p','--output-format',...(observeQuota ? ['stream-json','--verbose'] : ['json']),'--tools','','--strict-mcp-config','--disable-slash-commands',
      '--no-session-persistence'];
    // 「让伙伴带上我自己的 Claude 设置」默认关（userSettings=false）时加
    // `--setting-sources project,local` 挡掉用户层设置／CLAUDE.md；开的时候不加这个旗标。
    // S221: the settings-page switch lives in main/claudeUserSettings.ts and reaches here via
    // dispatch.mjs → cfg.claudeUserSettings (read on every run).
    if (!userSettings) args.push('--setting-sources','project,local');
    if (effort) args.push('--effort', ['none','minimal'].includes(effort)?'low':effort);
  } else if (id==='codex') {
    args=['exec','--json','--ephemeral','--skip-git-repo-check','--ignore-user-config','--ignore-rules',
      '--sandbox','read-only','-c','features.shell_tool=false','-c','web_search="disabled"',
      '-c',codexFast===true && model?'service_tier="fast"':'service_tier="default"'];
    if (effort) args.push('-c','model_reasoning_effort="'+effort+'"');
  } else {
    args=['--input-format','stream-json','--output-format','stream-json','--disable-slash-commands',
      '--mode','plan','--sandbox','--settings',agyPolicy,'--print-timeout','150s'];
  }
  if (model) args.push('--model',model);
  return args;
}

/** stdin payload for a text run (system instruction wrapper + history + user text). */
export function providerInput(id, job, options) {
  // S159: responder-model calls bring their own system+user messages; no run instructions are added.
  const own=Array.isArray(job.messages)?messagesFor(job):null;
  const prompt=own
    ? (own[0]?.role==='system'?own[0].content:'')+'\n'+JSON.stringify(own.filter(m=>m.role!=='system'))
    : instructionFor(job)+'\n'+JSON.stringify(messagesFor(job, options).slice(1));
  return id==='gemini'?JSON.stringify({event:'user',message:{content:prompt}})+'\n':prompt;
}

/* ── 1b: Claude workspace streaming runner (S146/S147) ─────────────────────── */

const CONTROL_CHARS=/[\u0000-\u0008\u000B-\u001F\u007F]/g;
const APPROVAL_MAX=4096;

/* ── S415: Codex 原生聊天记录（②③）──────────────────────────────────────────
 * 主进程每次 run 在 cfg.codexHistory 放 { mode, name, acquire(), read(), write() }。
 * 取不到、同键已有另一轮在跑（acquire 回 null）、映射读失败 → 回 null，一切照 ① 走，绝不让这轮回答失败。 */
async function codexRetainedPlan(job, cfg) {
  const h=cfg && typeof cfg==='object' ? cfg.codexHistory : null;
  if (!h || typeof h!=='object' || typeof h.acquire!=='function' || typeof h.read!=='function' || typeof h.write!=='function') return null;
  if (typeof h.name!=='string' || !h.name) return null;
  let release;
  try { release=h.acquire(); } catch { return null; }
  if (typeof release!=='function') return null;
  let read=null;
  try { read=await h.read(); } catch { read=null; }
  if (!read || read.ok!==true) { try { release(); } catch {} return null; }
  return { mode:h.mode, name:h.name, record:read.record??null, write:h.write, release };
}

// 普通聊天 ① 把 MCP 服务经 `-c mcp_servers.<name>.*` 投递；留档模式起 app-server 时沿用同一批参数，
// 所以这些名字不能被 threadConfig 关掉（其它继承来的 MCP 仍照 ① 关掉）。
function codexMcpKeepNames(prepared) {
  const keep=new Set();
  for (const tool of Array.isArray(prepared?.allowedTools) ? prepared.allowedTools : []) {
    if (typeof tool==='string' && tool.startsWith('mcp__')) {
      const rest=tool.slice(5), cut=rest.indexOf('__');
      if (cut>0) keep.add(rest.slice(0,cut));
    }
  }
  // 普通聊天 ① 的 prepared.args 是一串 `-c mcp_servers.<name>.*=...`（见 toolDelivery）。
  const args=Array.isArray(prepared?.args) ? prepared.args : [];
  for (const arg of args) {
    if (typeof arg!=='string') continue;
    const m=/^mcp_servers\.([A-Za-z0-9_-]+)\./.exec(arg);
    if (m) keep.add(m[1]);
  }
  return keep.size ? keep : null;
}

/** Remove control characters (keeping \n and \t) from text shown on an approval card. */
export function stripControl(text) {
  return String(text??'').replace(CONTROL_CHARS,'');
}

/** Cut a string to at most `max` UTF-8 bytes without splitting a character; adds '…' when cut. */
export function truncateUtf8(text, max=APPROVAL_MAX) {
  const s=String(text??'');
  const limit=Number.isInteger(max)&&max>0?max:APPROVAL_MAX;
  if (Buffer.byteLength(s,'utf8')<=limit) return s;
  const tail='…';
  const room=limit-Buffer.byteLength(tail,'utf8');
  if (room<=0) return '';
  let lo=0,hi=s.length;
  while (lo<hi) {
    const mid=Math.ceil((lo+hi)/2);
    if (Buffer.byteLength(s.slice(0,mid),'utf8')<=room) lo=mid; else hi=mid-1;
  }
  let out=s.slice(0,lo);
  if (/[\uD800-\uDBFF]$/.test(out)) out=out.slice(0,-1);
  return out+tail;
}

const FILE_EDIT_TOOLS=new Set(['Write','Edit','MultiEdit','NotebookEdit']);
/** S147 operation taxonomy: file_edit = file tools; command = Bash; other = everything else. */
export function toolOperation(toolName) {
  if (toolName==='Bash') return 'command';
  if (FILE_EDIT_TOOLS.has(toolName)) return 'file_edit';
  return 'other';
}

/** Only trust registrations produced by the host for this run. */
export function isAutoAllowedTool(toolName, input, delivered) {
  if (toolName==='Skill') {
    return typeof input?.skill==='string' && Array.isArray(delivered?.allowedSkills) && delivered.allowedSkills.includes(input.skill);
  }
  return typeof toolName==='string' && toolName.startsWith('mcp__') &&
    Array.isArray(delivered?.allowedTools) && delivered.allowedTools.includes(toolName);
}

function editPath(name, input) {
  const notebook=name==='NotebookEdit';
  const field=notebook?'notebook_path':'file_path';
  if (!Object.hasOwn(input,field) || Object.hasOwn(input,notebook?'file_path':'notebook_path')) return null;
  return input[field];
}

// Extra paths must be explicit and match both the lexical path and the
// real-path fence. Never try a relative path against another folder.
function resolveEdit(cfg,cwd,raw,extras=[]) {
  if (typeof raw!=='string' || !raw) return null;
  try {
    if (extras.length && raw.split(/[\\/]/).includes('..')) return null;
    const roots=isAbsolute(raw) && extras.length ? [...extras,cwd].sort((a,b)=>b.length-a.length) : [cwd];
    for (const root of roots) {
      if (extras.length && isAbsolute(raw)) {
        const rel=relative(root,raw);
        if (!rel || isAbsolute(rel) || rel==='..' || rel.startsWith('..'+sep)) continue;
      }
      const target=cfg.workspaceResolve(root,raw);
      if (target?.ok!==true || typeof target.rel!=='string' || !target.rel ||
          typeof target.abs!=='string' || !target.abs) return null;
      if (root===cwd) {
        // A relative path or an alias must not silently bypass the extra
        // folder's stricter policy when folders overlap.
        if (extras.some(dir=>{
          if (dir.length<=cwd.length) return false;
          const rel=relative(dir,target.abs);
          return !isAbsolute(rel) && rel!=='..' && !rel.startsWith('..'+sep);
        })) return null;
        return target;
      }
      // The collision ledger accepts only relative paths. Keep it stable across
      // list reordering without disclosing an absolute path to other members.
      const key=createHash('sha256').update(root).digest('hex').slice(0,16);
      return {...target,extraRoot:root,ledger:'@extra-'+key+'/'+target.rel};
    }
  } catch {}
  return null;
}

async function checkedExtras(cfg,cwd,dirs) {
  if (!Array.isArray(dirs) || dirs.length>8) throw Error('WORKSPACE_INVALID');
  const checked=[];
  for (const raw of dirs) {
    if (typeof raw!=='string' || !isAbsolute(raw) || !relative(parse(raw).root,raw) ||
        /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2066-\u2069]/u.test(raw) ||
        /^(?:\\\\|\/\/)/.test(raw) || [cwd,...checked].some(dir=>!relative(dir,raw))) throw Error('WORKSPACE_INVALID');
    const result=await cfg.workspaceCheck(raw);
    if (!result?.ok || typeof result.path!=='string' || !isAbsolute(result.path) || relative(raw,result.path)!=='') {
      throw Error(['NOT_FOUND','NOT_DIR'].includes(result?.code)?'WORKSPACE_MISSING':'WORKSPACE_INVALID');
    }
    checked.push(result.path);
  }
  return checked;
}

function clipLines(text, maxLines, maxCols) {
  return String(text??'').split(/\r?\n/).slice(0,maxLines).map(line=>stripControl(line).slice(0,maxCols));
}

/**
 * S147 approval-card text for a can_use_tool request (commands are plain text, ≤4096 UTF-8 bytes).
 * The caller may prepend #20 collision warning lines before truncating the final summary.
 */
export function approvalSummary(toolName, input, ctx={}) {
  const cwd=stripControl(ctx.cwd??'');
  const inp=input&&typeof input==='object'&&!Array.isArray(input)?input:{};
  if (toolName==='Bash') {
    const command=inp.command;
    if (typeof command!=='string' || !command.trim() || stripControl(command)!==command ||
        /[\u0080-\u009f\u200b-\u200f\u202a-\u202e\u2066-\u2069]/u.test(command)) return '';
    const body='执行命令\n'+command+'\n\n工作目录：'+cwd+'\n\n注：命令可能会改到团队文件夹以外的文件。';
    if (Buffer.byteLength(body,'utf8')>APPROVAL_MAX) return '';
    const desc=typeof inp.description==='string'?stripControl(inp.description.trim()):'';
    const extra='\n\n说明\n'+desc;
    return desc && Buffer.byteLength(body+extra,'utf8')<=APPROVAL_MAX ? body+extra : body;
  }
  if (FILE_EDIT_TOOLS.has(toolName)) {
    const shown=typeof ctx.relPath==='string'&&ctx.relPath
      ? stripControl(ctx.relPath)
      : typeof inp.file_path==='string'?stripControl(inp.file_path)
      : typeof inp.notebook_path==='string'?stripControl(inp.notebook_path):'';
    let body;
    if (toolName==='Write') {
      const content=typeof inp.content==='string'?inp.content:'';
      const bytes=Buffer.byteLength(content,'utf8');
      const preview=truncateUtf8(stripControl(content),500);
      body='**新增/覆写文件** `'+shown+'`（Write）\n\n'+bytes+' bytes\n\n```\n'+preview+'\n```';
    } else if (toolName==='Edit') {
      const oldLines=clipLines(inp.old_string,20,160).map(l=>'- '+l);
      const newLines=clipLines(inp.new_string,20,160).map(l=>'+ '+l);
      body='**修改文件** `'+shown+'`（Edit）\n\n```diff\n'+[...oldLines,...newLines].join('\n')+'\n```';
    } else if (toolName==='MultiEdit') {
      const n=Array.isArray(inp.edits)?inp.edits.length:0;
      body='**修改文件** `'+shown+'`（MultiEdit，共 '+n+' 处修改）';
    } else {
      body='**修改笔记本** `'+shown+'`（NotebookEdit）';
    }
    return truncateUtf8(body, APPROVAL_MAX);
  }
  let json='';
  try { json=stripControl(JSON.stringify(inp)); } catch { json=''; }
  return truncateUtf8('**使用工具 '+stripControl(toolName||'?')+'**\n\n```json\n'+json+'\n```', APPROVAL_MAX);
}

/**
 * 1b: Claude CLI args for a team-workspace run — real CLI probe 2026-12-18
 * (research/claude-stdio-probe.md): `--permission-prompt-tool stdio` is the flag that
 * makes Claude emit control_request lines (the old --permission-mode manual /
 * --permission-prompts host auto-denies). Deliberately no --tools '', no --permission-mode,
 * and no --disable-slash-commands so the default tool set + our
 * knowledge MCP (--mcp-config via prepareRun, isolated with --strict-mcp-config) + Skill work.
 * `--setting-sources project,local` (userSettings=false by default) keeps the user's own
 * ~/.claude settings / CLAUDE.md out; passing userSettings=true drops the flag so the
 * "让伙伴带上我自己的 Claude 设置" switch can later turn it back on.
 */
export function workspaceClaudeArgs(effort=null, model=null, userSettings=false) {
  const args=['-p','--permission-prompt-tool','stdio','--input-format','stream-json','--output-format','stream-json',
    '--verbose','--strict-mcp-config','--no-session-persistence'];
  if (!userSettings) args.push('--setting-sources','project,local');
  if (effort) args.push('--effort', ['none','minimal'].includes(effort)?'low':effort);
  if (model) args.push('--model',model);
  return args;
}

const OUTSIDE_WORKSPACE_MESSAGE='不能在团队工作文件夹以外修改文件';
export const OTHER_MCP_DENY_MESSAGE='工作文件夹只允许 Tellurion 自己的 MCP 与 Skill';
const STREAM_LIMIT=4*1024*1024;
const STREAM_MAX_LINE=256*1024;

/**
 * 1b/S147 streaming runner for Claude workspace runs.
 * Emits one user line on stdin (keeps stdin open: control_response and mid-turn user lines),
 * parses stdout NDJSON, accumulates assistant text into `partial` (reported via cfg.onPartial
 * for interrupted runs), answers can_use_tool control_requests and finishes on `result`.
 */
export function runClaudeWorkspace(job, cfg, cwd, args, input, model, signal, runner, delivered) {
  return new Promise((resolve, reject) => {
    let child;
    try {
      // S409: on Windows the spawn signal would kill the first layer before taskkill /T can walk it.
      const spawnSignal = process.platform === 'win32' ? undefined : signal;
      child = spawnProvider(cfg.path, args, cwd, spawnSignal, 'claude', runner, cfg.accountEnv);
    } catch {
      reject(Error('CLI_FAILED'));
      return;
    }
    let done = false;
    let failure = null;
    let aborted = false;
    let lineBuf = '';
    let streamBytes = 0;
    let stderrText = '';
    let sawResult = false;
    let resultLine = null;
    const assistantParts = [];
    let partial = '';
    // Older CLI versions omit tool_use_id on the permission request. Correlate
    // the subsequent tool_use by the already-approved target only, never by guesswork.
    const waitingWork = [];
    const workKeys = new Map();
    const toolPaths = new Map(); // tool_use_id -> relPath
    const editedPaths = [];
    // S160: a failed file-edits record batch is retried instead of dropped.
    // Bounds: at most EDIT_FLUSH_MAX_ATTEMPTS tries per batch and at most
    // EDIT_FLUSH_MAX_PENDING paths queued (oldest batches dropped first).
    const EDIT_FLUSH_CHUNK = 32;
    const EDIT_FLUSH_MAX_ATTEMPTS = 3;
    const EDIT_FLUSH_RETRY_MS = 100;
    const EDIT_FLUSH_MAX_PENDING = 512;
    const editQueue = []; // { paths: string[], attempts: number }
    let editFlushing = false;
    let editRetryTimer = null;
    const editQueuedCount = () => editQueue.reduce((n, b) => n + b.paths.length, 0);
    const enqueueEdited = () => {
      const all = editedPaths.splice(0, editedPaths.length);
      for (let i = 0; i < all.length; i += EDIT_FLUSH_CHUNK) {
        editQueue.push({ paths: all.slice(i, i + EDIT_FLUSH_CHUNK), attempts: 0 });
      }
      const take = editFlushing ? 1 : 0; // never drop the batch currently being recorded
      while (editQueuedCount() > EDIT_FLUSH_MAX_PENDING && editQueue.length > take) {
        editQueue.splice(take, 1);
      }
    };
    const flushEdited = () => {
      if (typeof cfg.fileEdits?.record !== 'function') return;
      if (editedPaths.length) enqueueEdited();
      if (editFlushing || !editQueue.length) return;
      editFlushing = true;
      (async () => {
        try {
          while (editQueue.length) {
            const batch = editQueue[0];
            let ok = false;
            try {
              await cfg.fileEdits.record({ runId: job.runId, paths: batch.paths });
              ok = true;
            } catch {
              ok = false;
            }
            if (ok) {
              editQueue.shift();
              continue;
            }
            batch.attempts += 1;
            if (batch.attempts >= EDIT_FLUSH_MAX_ATTEMPTS) {
              editQueue.shift();
              continue;
            }
            if (!editRetryTimer) {
              const timer = setTimeout(() => {
                editRetryTimer = null;
                flushEdited();
              }, EDIT_FLUSH_RETRY_MS * 2 ** (batch.attempts - 1));
              timer.unref?.();
              editRetryTimer = timer;
            }
            break;
          }
        } finally {
          editFlushing = false;
          // Paths that arrived while the last record was in flight (or a batch left
          // without a timer) get another kick; bounded by the attempts above.
          if (editQueue.length && !editRetryTimer) flushEdited();
        }
      })();
    };

    const stop = (code) => {
      if (done) return;
      done = true;
      failure = code;
      void killTree(child);
    };
    const writeLine = (obj) => {
      if (done) return false;
      try { child.stdin.write(JSON.stringify(obj) + '\n'); return true; }
      catch { stop('CLI_FAILED'); return false; }
    };
    const sendAllow = (requestId, inputObj) => writeLine({
      type: 'control_response',
      response: { subtype: 'success', request_id: requestId, response: { behavior: 'allow', updatedInput: inputObj } },
    });
    const sendDeny = (requestId, message) => writeLine({
      type: 'control_response',
      response: { subtype: 'success', request_id: requestId, response: { behavior: 'deny', message } },
    });

    // 4.2 mid-turn user line: only one line at a time; failure kills the child (CLI_FAILED).
    const writeUser = (text) => {
      if (typeof text !== 'string' || !text) return false;
      return writeLine({ type: 'user', message: { role: 'user', content: text } });
    };
    try { cfg.onReady?.({ runId: job.runId, writeUser }); } catch {}

    const handleControl = async (msg) => {
      const requestId = typeof msg.request_id === 'string' ? msg.request_id : '';
      const req = msg.request && typeof msg.request === 'object' ? msg.request : {};
      const subtype = typeof req.subtype === 'string' ? req.subtype : '';
      if (subtype !== 'can_use_tool') {
        writeLine({ type: 'control_response', response: { subtype: 'error', request_id: requestId, error: 'unsupported' } });
        return;
      }
      const toolName = typeof req.tool_name === 'string' ? req.tool_name : '';
      const inputObj = req.input && typeof req.input === 'object' && !Array.isArray(req.input) ? req.input : {};
      if (isAutoAllowedTool(toolName, inputObj, delivered)) {
        sendAllow(requestId, inputObj);
        return;
      }
      if (toolName==='Skill' || toolName.startsWith('mcp__')) {
        sendDeny(requestId, OTHER_MCP_DENY_MESSAGE);
        return;
      }
      const operation = toolOperation(toolName);
      const rawPath = operation === 'file_edit' ? editPath(toolName, inputObj) : null;
      const initial = operation === 'file_edit' ? resolveEdit(cfg, cwd, rawPath, job.workspaceExtraDirs) : null;
      if (operation === 'file_edit' && !initial) {
        sendDeny(requestId, OUTSIDE_WORKSPACE_MESSAGE);
        return;
      }
      const relPath = initial?.ledger ?? initial?.rel ?? null;
      const auto = initial && !initial.extraRoot && (cfg.autoEdit
        ? await cfg.autoEdit() === true : job.filePolicy === 'auto-edit');
      const policy = auto ? 'auto-edit' : 'ask';
      const grant = async () => {
        if (done || sawResult || signal?.aborted) return;
        const matches = () => {
          const current = resolveEdit(cfg, cwd, rawPath, job.workspaceExtraDirs);
          return current && current.abs === initial.abs && current.rel === initial.rel && current.extraRoot === initial.extraRoot;
        };
        if (initial && !matches()) {
          sendDeny(requestId, OUTSIDE_WORKSPACE_MESSAGE);
          return;
        }
        if ((initial || operation === 'command') && typeof cfg.checkpoint === 'function') {
          let safe = false;
          try {
            safe = await cfg.checkpoint({cwd:initial?.extraRoot ?? cwd,signal,targets:initial ? [{raw:rawPath,rel:initial.rel,abs:initial.abs}] : null});
          } catch { /* a failed checkpoint must not allow an overwrite */ }
          if (done || sawResult || signal?.aborted) return;
          if (safe !== true || (initial && !matches())) {
            sendDeny(requestId, '无法确认工作目录或保留修改前的版本，已停止本次操作。');
            return;
          }
        }
        if (operation === 'command' && job.workspaceExtraDirs?.length) {
          try { await checkedExtras(cfg,cwd,job.workspaceExtraDirs); }
          catch { sendDeny(requestId, '文件夹授权已失效，请重新选择'); return; }
          if (done || sawResult || signal?.aborted) return;
        }
        sendAllow(requestId, inputObj);
        if (initial || operation === 'command') {
          const known = typeof req.tool_use_id === 'string' && req.tool_use_id;
          const key = known || requestId;
          if (!known && cfg.onWork) {
            waitingWork.push({ key, toolName, raw: initial ? rawPath : inputObj.command });
            if (waitingWork.length > 16) waitingWork.shift();
          }
          try { cfg.onWork?.({type:initial?'file':'command',key,value:initial?initial.rel:inputObj.command}); } catch {}
        }
      };
      if (operation === 'file_edit' && policy === 'auto-edit') return grant();
      if (typeof cfg.approve !== 'function') {
        stop('CLI_FAILED');
        return;
      }
      if (initial?.extraRoot && (/[\x60\n\r\u200b-\u200f\u202a-\u202e\u2066-\u2069]/u.test(initial.abs) ||
          Buffer.byteLength(initial.abs)>APPROVAL_MAX-512)) {
        sendDeny(requestId, '无法完整显示额外文件夹里的路径，请检查文件名');
        return;
      }
      let summary = approvalSummary(toolName, inputObj, { cwd, relPath: initial?.extraRoot ? initial.abs : relPath });
      if (!summary) {
        sendDeny(requestId, '命令为空、过长或含不可显示字符，无法完整确认');
        return;
      }
      if (operation === 'file_edit' && relPath && typeof cfg.fileEdits?.check === 'function') {
        try {
          const checked = await cfg.fileEdits.check({ runId: job.runId, paths: [relPath] });
          const conflicts = Array.isArray(checked?.conflicts) ? checked.conflicts.slice(0, 3) : [];
          if (conflicts.length) {
            const lines = conflicts.map((c) => {
              const who = stripControl(c?.partnerName || c?.partnerId || '其他伙伴');
              const mins = Number.isFinite(c?.minutesAgo) ? Math.max(1, Math.round(c.minutesAgo)) : 1;
              return '注意：' + who + ' 约 ' + mins + ' 分钟前也改过这个文件。';
            });
            summary = truncateUtf8('只看得到本频道的改档。\n' + lines.join('\n') + '\n\n' + summary, APPROVAL_MAX);
          }
        } catch { /* a failed collision check never blocks the approval card */ }
      }
      if (done || sawResult) return;
      let outcome;
      try { outcome = await cfg.approve({ runId: job.runId, operation, summary, signal,
        ...(operation === 'command' ? { command: inputObj.command, cwd } : {}) }); }
      catch { outcome = 'cancelled'; }
      if (done || sawResult) return;
      if (outcome === 'allowed') {
        await grant();
      } else if (outcome === 'denied') {
        sendDeny(requestId, '用户拒绝了这次操作');
      } else if (outcome === 'timeout') {
        sendDeny(requestId, '等待回答逾时');
      } else {
        // cancelled: do not answer; kill the CLI
        stop('CLI_FAILED');
      }
    };

    const handleLine = (line) => {
      if (!line.trim()) return;
      let msg;
      try { msg = JSON.parse(line); } catch { return; }
      if (!msg || typeof msg !== 'object') return;
      if (msg.type === 'rate_limit_event') {
        // S226: Claude CLI's stream-json reports account windows on every run.
        if (msg.rate_limit_info && typeof msg.rate_limit_info === 'object') {
          try { cfg.onRateLimit?.(msg.rate_limit_info); } catch { /* quota is best-effort */ }
        }
        return;
      }
      if (msg.type === 'assistant') {
        const content = msg.message?.content;
        if (Array.isArray(content)) {
          let changed = false;
          for (const block of content) {
            if (!block || typeof block !== 'object') continue;
            if (block.type === 'tool_use' && waitingWork.length && typeof block.id === 'string') {
              const raw = block.name === 'Bash' ? block.input?.command : editPath(block.name, block.input ?? {});
              const index = waitingWork.findIndex(w => w.toolName === block.name && w.raw === raw);
              if (index >= 0) workKeys.set(block.id, waitingWork.splice(index, 1)[0].key);
            }
            if (block.type === 'text' && typeof block.text === 'string' && block.text) {
              assistantParts.push(block.text);
              changed = true;
            } else if (block.type === 'tool_use' && FILE_EDIT_TOOLS.has(block.name)) {
              // Remember file paths for #20 once the matching tool_result succeeds.
              const inp = block.input && typeof block.input === 'object' ? block.input : {};
              const raw = editPath(block.name, inp);
              if (typeof raw === 'string' && raw && typeof cfg.workspaceResolve === 'function' && typeof block.id === 'string') {
                const resolved = resolveEdit(cfg, cwd, raw, job.workspaceExtraDirs);
                if (resolved) toolPaths.set(block.id, resolved.ledger ?? resolved.rel);
              }
            }
          }
          if (changed) {
            partial = assistantParts.join('\n');
            try { cfg.onPartial?.(partial); } catch {}
          }
        }
        return;
      }
      if (msg.type === 'user') {
        const content = msg.message?.content;
        if (Array.isArray(content)) {
          for (const block of content) {
            if (block?.type === 'tool_result' && typeof block.tool_use_id === 'string') {
              try { cfg.onWork?.({type:'end',key:workKeys.get(block.tool_use_id) ?? block.tool_use_id}); } catch {}
              workKeys.delete(block.tool_use_id);
            }
            if (block && block.type === 'tool_result' && block.is_error !== true && typeof block.tool_use_id === 'string') {
              const rel = toolPaths.get(block.tool_use_id);
              if (rel) { editedPaths.push(rel); toolPaths.delete(block.tool_use_id); }
            }
          }
        }
        return;
      }
      if (msg.type === 'control_request') {
        void handleControl(msg);
        return;
      }
      if (msg.type === 'result') {
        sawResult = true;
        resultLine = msg;
        flushEdited();
        try { child.stdin.end(); } catch {}
      }
    };

    const onAbort = () => {
      aborted = true;
      if (!done) {
        done = true;
        failure = 'ABORTED';
        if (process.platform === 'win32') void killTree(child);
      }
    };
    if (signal) {
      if (signal.aborted) onAbort();
      else signal.addEventListener('abort', onAbort, { once: true });
    }
    child.on('error', () => {
      // S409b: 'error' 之后 'close' 不一定会来（Windows 上 abort 走 killTree 时就可能只来 error），
      // 所以这里就要把 Promise 结束掉，不能等 close：中断中的就是 ABORTED，不是 CLI_FAILED。
      if (done) {
        if (failure) reject(withDetail(Error(failure), stderrText));
        return;
      }
      // AbortSignal kills the child and Node reports it through 'error' before the abort listeners run.
      if (signal?.aborted) { aborted = true; done = true; failure = 'ABORTED'; reject(withDetail(Error('ABORTED'), stderrText)); return; }
      stop('CLI_FAILED');
      reject(withDetail(Error('CLI_FAILED'), stderrText));
    });
    child.stdin.on('error', () => {});
    child.stderr.on('data', (chunk) => { if (stderrText.length < 16384) stderrText += String(chunk); });
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      if (done) return;
      streamBytes += Buffer.byteLength(chunk, 'utf8');
      if (streamBytes > STREAM_LIMIT) { stop('CLI_FAILED'); return; }
      lineBuf += chunk;
      let idx;
      while ((idx = lineBuf.indexOf('\n')) !== -1) {
        const line = lineBuf.slice(0, idx);
        lineBuf = lineBuf.slice(idx + 1);
        if (line.length > STREAM_MAX_LINE) { stop('CLI_FAILED'); return; }
        handleLine(line);
        if (done) return;
      }
    });
    child.once('close', (code) => {
      signal?.removeEventListener('abort', onAbort);
      if (lineBuf.trim() && !done) handleLine(lineBuf);
      const wasStopped = done;
      done = true;
      if (failure) { reject(withDetail(Error(failure), stderrText)); return; }
      if (aborted || signal?.aborted) { reject(Error('ABORTED')); return; }
      if (wasStopped) { reject(withDetail(Error('CLI_FAILED'), stderrText)); return; }
      if (code !== 0 || !sawResult || !resultLine) { reject(withDetail(Error('CLI_FAILED'), stderrText)); return; }
      try {
        if (resultLine.is_error || (resultLine.subtype && resultLine.subtype !== 'success')) {
          const detail = [resultLine.error, resultLine.result].map(v => typeof v === 'string' ? v : v && typeof v === 'object' ? JSON.stringify(v) : '');
          reject(withDetail(Error('PROVIDER_FAILED'), ...detail, stderrText));
          return;
        }
        const u = resultLine.usage;
        const names = Object.keys(resultLine.modelUsage ?? {});
        const resolvedModel = names.length === 1 ? names[0] : model;
        const text = typeof resultLine.result === 'string' && resultLine.result.trim()
          ? resultLine.result
          : assistantParts.join('\n');
        const reply = result(text, resolvedModel,
          u ? total([u.input_tokens, u.cache_read_input_tokens ?? 0, u.cache_creation_input_tokens ?? 0]) : null,
          u?.output_tokens, u?.cache_read_input_tokens);
        resolve({ ...reply, model: reply.model ?? model, billing: cfg.billing ?? null });
      } catch (e) {
        reject(e);
      }
    });
    if (!writeLine({ type: 'user', message: { role: 'user', content: input } })) return;
  });
}

async function provideText(job, cfg, profile, signal, runner) {
  const id=job.partnerId;
  if (customId(id)) return customApi(job,cfg,signal);
  const acp=supportsAcp(id);
  if (!cfg || (!acp && !['claude','codex','gemini','deepseek'].includes(id))) throw Error('NOT_CONFIGURED');
  const effort=job.effort??cfg.effort;
  const selected=job.model??cfg.model??null;
  const model=id==='gemini'?await agyModel(selected,effort,cfg):selected;
  if (model!==null && !/^[a-zA-Z0-9][a-zA-Z0-9_./:-]{0,159}$/.test(model)) throw Error('BAD_MODEL');
  const allowed=id==='codex'?codexEfforts:id==='claude'?claudeEfforts:efforts;
  if (effort != null && !allowed.includes(effort)) throw Error('BAD_EFFORT');
  if (id==='claude' && effort==='ultracode' && ['sonnet','haiku'].includes(model)) throw Error('ULTRACODE_UNAVAILABLE');
  if (id==='deepseek') {
    if (!cfg.apiKey || !model) throw Error('NOT_CONFIGURED');
    const level=({minimal:'low',medium:'high',xhigh:'high'})[effort]??effort;
    return openaiCompat(job,'https://api.deepseek.com',cfg.apiKey,model,level,signal,cfg.onPartial);
  }
  if (!cfg.path || !isAbsolute(cfg.path) || /\.(cmd|bat|ps1)$/i.test(cfg.path)) throw Error('NOT_CONFIGURED');
  // S148 骨架：有团队工作文件夹的 Claude / Codex run 直接在团队文件夹里跑。
  // 每次 run 前复查（realpath ＋ 目录 ＋ forbiddenDirReason；主进程注入的 cfg.workspaceCheck 是唯一信源）；
  // 不合规则直接失败，绝不回退临时目录，也不建立／清理用户文件夹。
  const inWorkspace=workspaceJob(job);
  let cwd;
  let tempCwd=false;
  if (inWorkspace) {
    if (typeof cfg.workspaceCheck!=='function') throw Error('WORKSPACE_INVALID');
    const checked=await cfg.workspaceCheck(job.workspaceDir);
    if (!checked || checked.ok!==true || typeof checked.path!=='string' || !isAbsolute(checked.path)) {
      throw Error(checked && (checked.code==='NOT_FOUND' || checked.code==='NOT_DIR') ? 'WORKSPACE_MISSING' : 'WORKSPACE_INVALID');
    }
    cwd=checked.path;
    if (job.workspaceExtraDirs !== undefined) {
      const extras=await checkedExtras(cfg,cwd,job.workspaceExtraDirs);
      job={...job,workspaceDir:cwd,workspaceExtraDirs:extras};
    }
  } else {
    // Keep runs out of project folders. Never edit the CLI's trusted workspaces.
    const parent=id==='gemini'?join(profile,'agy-work'):profile;
    if (id==='gemini') await mkdir(parent,{recursive:true});
    cwd=await mkdtemp(join(parent,'provider-'));
    tempCwd=true;
  }
  let prepared;
  // S347: only Claude and Codex can see images. dispatch.mjs already fetched the raw bytes
  // (base64 `data`, only for these two partners); without them the prompt keeps saying
  // 「这张图你看不到」. claudeContentBlocks / writeImageFiles turn the bytes into content blocks
  // (Claude stream-json) or temp files (Codex --image / app-server localImage).
  const images=(id==='claude' || id==='codex') ? imageAttachments(job) : [];
  const imageOptions=images.length ? {imageNote:IMAGE_ATTACHED_NOTE} : undefined;
  let imageDir=null;
  try {
    if (acp) {
      // No implicit project access, account overrides or automatic CLI consent.
      signal?.throwIfAborted();
      const prompt=providerInput(id,job);
      const {program,args}=agentLaunch(id,cfg.path);
      const child=spawnProvider(program,args,cwd,undefined,id,runner);
      const {text,usage}=await acpTurn(child,{cwd,prompt,runId:job.runId,signal,
        onPartial:cfg.onPartial,onWork:cfg.onWork,approve:cfg.approve});
      return {...result(text,null,usage?.inputTokens,usage?.outputTokens,usage?.cachedReadTokens),billing:null};
    }
    if (inWorkspace) {
      if (typeof cfg.prepareRun==='function') prepared=await cfg.prepareRun(id,cwd,job);
      if (prepared!=null && (!Array.isArray(prepared.args) || !prepared.args.every(a=>typeof a==='string'))) throw Error('BAD_PREPARE');
      signal?.throwIfAborted();
      if (job.workspaceExtraDirs?.length) {
        // Delivery may have yielded to the filesystem. Pin each directory again at launch.
        const primary=await cfg.workspaceCheck(cwd);
        if (!primary?.ok || relative(cwd,primary.path)!=='') throw Error('WORKSPACE_INVALID');
        await checkedExtras(cfg,cwd,job.workspaceExtraDirs);
        signal?.throwIfAborted();
      }
      const input=providerInput(id,job,imageOptions);
      if (id==='codex') {
        // A workspace app-server receives its MCP config through the private stdin pipe only.
        if (prepared?.args.length) throw Error('BAD_PREPARE');
        const imagePaths=images.length ? await writeImageFiles(imageDir=await mkdtemp(join(tmpdir(),'tellurion-images-')),images) : [];
        // S409: on Windows the spawn signal would kill the first layer before taskkill /T can walk it.
        const runOnce=async()=>{
          const child=spawnProvider(cfg.path,codexWorkspaceArgs,cwd,process.platform==='win32'?undefined:signal,id,runner,cfg.accountEnv);
          return await runCodexWorkspace({
            child,job,cfg,cwd,input,model,effort,prepared,signal,result,images:imagePaths,
            resolve:raw=>resolveEdit(cfg,cwd,raw,job.workspaceExtraDirs),
            commandSummary:(command,description,dir=cwd)=>approvalSummary('Bash',{command,description},{cwd:dir}),
            clip:(text,max)=>truncateUtf8(stripControl(text),max),
          });
        };
        // S415: ②③ 留在 Codex（ephemeral:false、规则放 developerInstructions、历史注入、命名/续接）。
        // 规则/权限/工具/模型/思考强度与 ① 用同一套参数；会话正被 Codex 打开或续接遇错时这轮回退 ①。
        const retained=await codexRetainedPlan(job,cfg);
        if (retained) {
          try {
            const child=spawnProvider(cfg.path,codexWorkspaceArgs,cwd,process.platform==='win32'?undefined:signal,id,runner,cfg.accountEnv);
            const out=await runCodexRetained({
              child,job,cfg,cwd,input:userContent(job,imageOptions),instructions:instructionFor(job),
              model,effort,prepared,signal,result,images:imagePaths,retained,
              resolve:raw=>resolveEdit(cfg,cwd,raw,job.workspaceExtraDirs),
              commandSummary:(command,description,dir=cwd)=>approvalSummary('Bash',{command,description},{cwd:dir}),
              clip:(text,max)=>truncateUtf8(stripControl(text),max),
            });
            if (!out?.degraded) return out;
          } finally { try { retained.release(); } catch {} }
        }
        return await runOnce();
      }
      const args=workspaceClaudeArgs(effort,model,cfg.claudeUserSettings===true);
      if (job.workspaceExtraDirs?.length) args.push('--add-dir',...job.workspaceExtraDirs);
      if (prepared) args.push(...prepared.args);
      const claudeInput=images.length ? claudeContentBlocks(input,images) : input;
      return await runClaudeWorkspace(job,cfg,cwd,args,claudeInput,model,signal,runner,prepared);
    }
    // S221: `cfg.claudeUserSettings===true` (main-process switch, read per run by dispatch.mjs)
    // drops `--setting-sources project,local` for Claude only; codex / gemini / API ignore it.
    const observeQuota = id==='claude' && !Array.isArray(job.messages) && typeof cfg.onRateLimit==='function';
    const args=providerArgs(id,effort,model,id==='claude' && cfg.claudeUserSettings===true,observeQuota,
      id==='codex' && !Array.isArray(job.messages) && cfg.codexFast===true);
    if (!inWorkspace && (id==='claude' || id==='codex') && !Array.isArray(job.messages)) {
      // 工具派送注入点（主进程提供，默认关闭）。回传的 args 接在现有参数后面，codex 放在结尾的 `-` 之前。
      // S159: responder-model calls (job.messages) never get tools injected.
      if (typeof cfg.prepareRun==='function') {
        prepared=await cfg.prepareRun(id,cwd,job);
        if (prepared!==null && prepared!==undefined) {
          if (typeof prepared!=='object' || !Array.isArray(prepared.args) || !prepared.args.every(a=>typeof a==='string')) throw Error('BAD_PREPARE');
          args.push(...prepared.args);
        }
      }
    }
    // S415: ②③ 一般聊天也走 app-server（留档、命名、续接）。规则放 developerInstructions、
    // 较早的聊天注入、当前这句单独当这一轮 input；工具参数（prepareRun 给的 -c MCP 旗标）与 ① 相同。
    // 会话正被 Codex 打开或续接遇错时，这一轮回退到下面的 ① codex exec（完整历史在 providerInput 里）。
    if (id==='codex' && !Array.isArray(job.messages)) {
      const retained=await codexRetainedPlan(job,cfg);
      if (retained) {
        try {
          const imagePaths=images.length ? await writeImageFiles(imageDir=await mkdtemp(join(tmpdir(),'tellurion-images-')),images) : [];
          const child=spawnProvider(cfg.path,[...codexWorkspaceArgs,...(prepared?.args??[])],cwd,process.platform==='win32'?undefined:signal,id,runner,cfg.accountEnv);
          const out=await runCodexRetained({
            child,job,cfg,cwd,input:userContent(job,imageOptions),instructions:instructionFor(job),
            model,effort,prepared,signal,result,images:imagePaths,
            retained:{...retained,keepMcp:codexMcpKeepNames(prepared)},
            resolve:raw=>resolveEdit(cfg,cwd,raw,job.workspaceExtraDirs),
            commandSummary:(command,description,dir=cwd)=>approvalSummary('Bash',{command,description},{cwd:dir}),
            clip:(text,max)=>truncateUtf8(stripControl(text),max),
          });
          if (!out?.degraded) return out;
        } finally { try { retained.release(); } catch {} }
      }
    }
    let codexImages=[];
    if (id==='codex' && images.length) {
      // The temp cwd is removed in `finally` together with these image files.
      codexImages=await writeImageFiles(cwd,images);
    }
    if (id==='codex') {
      // `--image=<abs path>` before the trailing `-` (stdin prompt); `=` form avoids any
      // ambiguity with the variadic `<FILE>...` value.
      for (const file of codexImages) args.push(`--image=${file}`);
      args.push('-');
    }
    let input=providerInput(id,job,imageOptions);
    if (id==='claude' && images.length) {
      // S347: Claude only accepts image blocks through stream-json input.
      args.push('--input-format','stream-json');
      input=claudeStreamInput(input,images);
    }
    const raw=await invoke(cfg.path,args,cwd,input,signal,id,runner,observeQuota ? cfg.onRateLimit : null,cfg.accountEnv);
    return {...parseReply(id,raw,model,effort),billing:cfg.billing??null};
  } finally {
    try { await prepared?.dispose?.(); }
    catch { console.warn('[toolDelivery] failed to clean up private delivery directory'); }
    if (imageDir) await rm(imageDir,{recursive:true,force:true,maxRetries:3}).catch(()=>{});
    if (tempCwd) await rm(cwd,{recursive:true,force:true,maxRetries:3}).catch(()=>{});
  }
}

async function provideWithTools(job, cfg, signal, tools) {
  const id=job.partnerId;
  if (customId(id)) return openaiCompatTools(job,resolveCustomApi(job,cfg),signal,tools,cfg?.steer,cfg?.onPartial);
  // Only DeepSeek and custom API partners may use tools; CLI and unknown partners are refused.
  if (id!=='deepseek') throw Error('NOT_CONFIGURED');
  if (!cfg || typeof cfg!=='object') throw Error('NOT_CONFIGURED');
  const effort=job.effort??cfg.effort;
  const model=job.model??cfg.model??null;
  if (model!==null && !/^[a-zA-Z0-9][a-zA-Z0-9_./:-]{0,159}$/.test(model)) throw Error('BAD_MODEL');
  if (effort != null && !efforts.includes(effort)) throw Error('BAD_EFFORT');
  if (!cfg.apiKey || !model) throw Error('NOT_CONFIGURED');
  const level=({minimal:'low',medium:'high',xhigh:'high'})[effort]??effort;
  return openaiCompatTools(job,{baseUrl:'https://api.deepseek.com',key:cfg.apiKey,model,effort:level},signal,tools,cfg.steer,cfg.onPartial);
}

export async function provide(job, cfg, profile, signal, tools, runner) {
  if (tools === undefined || tools === null) return provideText(job,cfg,profile,signal,runner);
  try {
    return await provideWithTools(job,cfg,signal,tools);
  } finally {
    releaseTools(tools); // 所有出口都释放工具实例
  }
}

export function spawnProvider(path,args,cwd,signal,id,runner,extraEnv) {
    if (id==='codex') path=nativeCodexPath(path);
    if (!path || !isAbsolute(path) || /\.(cmd|bat|ps1)$/i.test(path)) throw Error('NOT_CONFIGURED');
    const script=/\.[cm]?js$/i.test(path) || (process.platform==="win32" && isNodeBin(id,path));
    const env={...process.env};
    for (const key of Object.keys(env)) if (/^TELLURION_|^DEEPSEEK_API_KEY$|^NODE_OPTIONS$|^ELECTRON_RUN_AS_NODE$/i.test(key)) delete env[key];
    if (id==='gemini') {
      // agy can launch --bg-updater in a new console even when its own window
      // is hidden. Scope the opt-out to Tellurion's usage and chat children.
      for (const key of Object.keys(env)) if (/^AGY_CLI_DISABLE_AUTO_UPDATE$/i.test(key)) delete env[key];
      env.AGY_CLI_DISABLE_AUTO_UPDATE='true';
    }
    if (id==='codex') {
      // Keep the npm launcher's exclusion of terminal-specific credentials.
      delete env.OSC7577_TOKEN;
      delete env.PROGRAM_RESUME_TOKEN;
    }
    if (id==='auggie') env.AUGMENT_DISABLE_AUTO_UPDATE='1';
    if (id==='droid') {
      env.DROID_DISABLE_AUTO_UPDATE='true';
      env.FACTORY_DROID_AUTO_UPDATE_ENABLED='false';
    }
    if (id==='vtcode') {
      env.VT_ACP_ENABLED='1';
      env.VT_ACP_ZED_ENABLED='1';
    }
    // S344c: 多账号环境变量在自有/敏感变数清理完之后才合入（只白名单一键，见 sanitizeAccountEnv）。
    const accountEnv=sanitizeAccountEnv(id,extraEnv);
    if (accountEnv) Object.assign(env,accountEnv);
    if (script) env.ELECTRON_RUN_AS_NODE='1';
    const program=script?process.execPath:path;
    const programArgs=script?[path,...args]:args;
    const options={cwd,env,shell:false,windowsHide:true,stdio:['pipe','pipe','pipe'],signal,killSignal:'SIGKILL'};
    // S89: on Windows every dispatched CLI runs inside the service exe's hidden
    // job-runner mode (a Job Object with KILL_ON_JOB_CLOSE containing the CLI
    // and every process it starts). Killing the runner, or the runner's parent
    // dying, ends the whole process tree. Other platforms keep the direct spawn.
    if (process.platform==='darwin') {
      return runner
        ? spawnMacGroup(runner,['--job-runner',String(process.pid),'--',program,...programArgs],options)
        : spawnMacGroup(program,programArgs,options);
    }
    if (runner && process.platform==='win32') {
      return spawn(runner,['--job-runner',String(process.pid),'--',program,...programArgs],options);
    }
    return spawn(program,programArgs,options);
}

// In plain chat, retain just the terminal reply. Never forward verbose events
// (e.g. tool payloads or the prompt) as assistant text or error diagnostics.
function chatEvents(onRateLimit) {
  let pending = '', terminal = '', count = 0;
  function line(raw) {
    if (!raw.trim()) return;
    let msg;
    try { msg = JSON.parse(raw); } catch { return; }
    if (msg?.type === 'rate_limit_event') {
      const info = msg.rate_limit_info;
      if (info && typeof info === 'object' && !Array.isArray(info)) {
        try { onRateLimit(info); } catch { /* optional observation */ }
      }
    } else if (msg?.type === 'result' || (msg?.type === undefined && (typeof msg?.result === 'string' || msg?.error))) {
      count++;
      terminal = raw;
    }
  }
  return {
    push(text) {
      const lines = (pending + text).split('\n');
      pending = lines.pop();
      for (const raw of lines) line(raw);
    },
    finish() {
      line(pending);
      return count === 1 ? terminal : '';
    },
  };
}

function invoke(path,args,cwd,input,signal,id,runner,onRateLimit,accountEnv) {
  return new Promise((resolve,reject)=>{
    // S409: on Windows stop the whole tree; taskkill needs the parent alive, so the spawn signal
    // (which would kill only the first layer first) is left out and abort goes through killTree.
    const child=spawnProvider(path,args,cwd,process.platform==='win32'?undefined:signal,id,runner,accountEnv);
    const onAbort=()=>{ void killTree(child); };
    if (process.platform==='win32' && signal) {
      if (signal.aborted) onAbort();
      else signal.addEventListener('abort',onAbort,{ once:true });
    }
    const chunks=[];let size=0;
    child.on('error',(e)=>{ signal?.removeEventListener('abort',onAbort); reject(e); });
    child.stdin.on('error',()=>{});
    const events = onRateLimit ? chatEvents(onRateLimit) : null;
    if (events) child.stdout.setEncoding('utf8');
    child.stdout.on('data',data=>{
      size+=Buffer.byteLength(data);
      if (size>4*1024*1024) void killTree(child);
      else if (events) events.push(data);
      else chunks.push(data);
    });
    const diagnostic=[];
    let diagnosticSize=0;
    child.stderr.on('data',chunk=>{
      if ((diagnosticSize+=chunk.length)<=16384) diagnostic.push(chunk);
    });
    child.once('close',code=>{
      signal?.removeEventListener('abort',onAbort);
      const raw = events ? events.finish() : Buffer.concat(chunks).toString('utf8');
      if (code!==0 && id==='claude' && args[args.indexOf('--effort')+1]==='ultracode') {
        // Some CLI versions exit nonzero with a JSON error on stdout, others use stderr.
        let error;
        try { error=JSON.parse(raw); }
        catch { /* plain CLI diagnostic */ }
        if (claudeEffortError(error) || ultracodeUnavailable(Buffer.concat(diagnostic).toString())) {
          reject(Error('ULTRACODE_UNAVAILABLE'));return;
        }
      }
      if (code!==0 && id==='gemini') {
        // A failing run can put its diagnostic in the final NDJSON result instead of stderr.
        let detail;
        try {
          const last=JSON.parse(Buffer.concat(chunks).toString().trim().split('\n').at(-1));
          if (last.event==='result') detail=last.result?.error;
        } catch { /* not a structured error */ }
        if (trustError.test(detail) || trustError.test(Buffer.concat(diagnostic).toString())) {
          reject(Error('TRUST_REQUIRED'));return;
        }
      }
      if (code!==0 || size>4*1024*1024 || (events && !raw)) reject(withDetail(Error('CLI_FAILED'), Buffer.concat(diagnostic).toString('utf8'), raw));
      else resolve(raw);
    });
    child.stdin.end(input);
  });
}
