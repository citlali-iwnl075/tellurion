// One app-server per workspace run. Only speak JSONL over the inherited pipes.
// The CLI decides which actions require approval. We never grant session-wide permissions.
import { createHash } from 'node:crypto';
import { isAbsolute, relative } from 'node:path';
import { killTree } from './killTree.mjs';

export const codexWorkspaceArgs = [
  'app-server', '--listen', 'stdio://',
  '-c', 'skills.bundled.enabled=false', '-c', 'web_search="disabled"', '-c', 'features.hooks=false',
  '-c', 'features.apps=false', '-c', 'features.plugins=false',
  '-c', 'features.multi_agent=false', '-c', 'features.shell_snapshot=false',
  '-c', 'features.skill_mcp_dependency_install=false', '-c', 'features.skip_host_skill_discovery=true',
];

const FILE = 'item/fileChange/requestApproval';
const COMMAND = 'item/commandExecution/requestApproval';
const validId = id => typeof id === 'string' && id.length > 0 && id.length <= 256;
const sameDir = (cwd, other) => typeof other === 'string' && isAbsolute(other) && relative(cwd, other) === '';
const unsafeText = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2066-\u2069]/u;

function threadConfig(existing, prepared, effort, keep) {
  // app-server lacks exec's --ignore-user-config. Disable inherited MCP entries before
  // starting a thread. A name collision must not merge project settings with broker env.
  // S415: plain-chat retained runs deliver MCP servers through app-server `-c` flags, so
  // their own names (from prepared.allowedTools) stay enabled; everything else is disabled.
  const config = { 'skills.include_instructions': false };
  if (effort) config.model_reasoning_effort = effort;
  for (const name of Object.keys(existing ?? {})) {
    if (!/^[a-zA-Z0-9_-]+$/.test(name)) throw Error('CLI_FAILED');
    if (keep instanceof Set && keep.has(name)) continue;
    config['mcp_servers.' + name + '.enabled'] = false;
  }
  for (const [name, server] of Object.entries(prepared?.codexServers ?? {})) {
    if (!/^tellurion_[a-z_]+$/.test(name) || Object.hasOwn(existing ?? {}, name)) throw Error('BAD_PREPARE');
    const prefix = 'mcp__' + name + '__';
    const enabled = (prepared.allowedTools ?? []).filter(t => t.startsWith(prefix)).map(t => t.slice(prefix.length));
    if (!enabled.length) throw Error('BAD_PREPARE');
    config['mcp_servers.' + name] = { ...server, enabled: true, enabled_tools: enabled };
  }
  return config;
}

// Include both sides of a rename. Do not shorten a path to fit the card.
function targets(changes, resolve) {
  if (!Array.isArray(changes) || !changes.length || changes.length > 32) return null;
  const entries = [];
  for (const change of changes) {
    const kind = change?.kind;
    if (!['add','delete','update'].includes(kind?.type) || typeof change.diff !== 'string') return null;
    if (Object.keys(kind).some(k => k !== 'type' && k !== 'move_path')) return null;
    const paths = [change.path];
    if (kind.move_path != null) {
      if (kind.type !== 'update') return null;
      paths.push(kind.move_path);
    }
    for (const [index, raw] of paths.entries()) {
      if (typeof raw !== 'string' || !raw || unsafeText.test(raw) || /[\n\t]/.test(raw)) return null;
      const target = resolve(raw);
      if (!target || unsafeText.test(target.rel) || /[\n\t]/.test(target.rel)) return null;
      entries.push({ raw, rel: target.rel, abs: target.abs, action: index === 0 ? kind.type : 'move',
        ...(target.extraRoot ? {extraRoot:target.extraRoot,ledger:target.ledger} : {}) });
    }
  }
  return entries.length <= 32 ? entries : null;
}

async function editSummary(entries, changes, job, cfg, clip) {
  const labels = { add: '新增', delete: '删除', update: '修改', move: '移至' };
  // Escape Markdown in the paths, and keep the diff in a separate fenced block.
  const paths = entries.map(e => labels[e.action] + ' ' + (e.extraRoot ? e.abs : e.rel).replace(/[\\`*_{}\[\]()#+.!<>|~-]/g, '\\$&'));
  let body = '**改动文件**\n\n' + paths.join('  \n');
  if (Buffer.byteLength(body) > 4096) return '';
  try {
    const checked = await cfg.fileEdits?.check?.({ runId: job.runId, paths: entries.map(e => e.ledger ?? e.rel) });
    if (checked?.conflicts?.length) body = '只看得到本频道的改档。\n注意：其他伙伴最近也改过这些文件。\n\n' + body;
  } catch { /* the ledger is advisory */ }
  const room = 4096 - Buffer.byteLength(body);
  if (room < 0) return '';
  if (room > 48) {
    const diff = changes.map(c => c.diff).join('\n').replace(/`/g, 'ˋ');
    body += '\n\n```diff\n' + clip(diff, room - 20) + '\n```';
  }
  return body;
}

/* ── S415: Codex 原生聊天记录（②③）───────────────────────────────────────────
 * 映射里只存消息指纹（角色 + 内容的 sha256），不存原文。
 *  - fingerprint（主锚点）：上一轮真正跑过的 user 消息指纹；下一轮从后往前找到它，
 *    连同紧邻的 assistant 回答一起跳过（两者都已由 Codex 记在会话里），只注入之后的新消息。
 *  - boundary（备用锚点）：上一轮历史里最后一条已确认在会话里的消息指纹；主锚点找不到
 *    （比如非 owner 触发、回答只剩区块被服务端跳过）时退到它，注入它之后的消息。
 *  两个都找不到 → 把给到的历史全部注入，不猜。 */
export function codexHistoryFingerprint(role, text) {
  return createHash('sha256').update(String(role) + '\u0000' + String(text)).digest('hex');
}

/** job.history 的 [问, 答] 成对摊成 user / assistant 消息。不成形的对跳过。 */
export function codexHistoryMessages(history) {
  const out = [];
  if (!Array.isArray(history)) return out;
  for (const pair of history) {
    if (!Array.isArray(pair) || pair.length < 2) continue;
    const [q, a] = pair;
    if (typeof q === 'string' && typeof a === 'string') out.push({ role: 'user', text: q }, { role: 'assistant', text: a });
  }
  return out;
}

/** 本轮要补注入的消息：找到锚点就只要它后面的（user 锚点连它的回答一起跳过）；找不到全部注入。 */
export function codexHistoryInjections(messages, fingerprint, boundary, answer) {
  if (!Array.isArray(messages) || !messages.length) return [];
  const find = value => {
    if (typeof value !== 'string' || !value) return -1;
    for (let i = messages.length - 1; i >= 0; i--) {
      if (codexHistoryFingerprint(messages[i].role, messages[i].text) === value) return i;
    }
    return -1;
  };
  // The same prompt may recur in a temporary or parallel conversation.
  // Prefer the exact pair. Old records lack a reply fingerprint.
  let index = -1;
  if (answer) {
    for (let i = messages.length - 2; i >= 0; i -= 2) {
      if (codexHistoryFingerprint('user', messages[i].text) === fingerprint &&
          codexHistoryFingerprint('assistant', messages[i+1].text) === answer) {
        index = i; break;
      }
    }
  }
  if (index < 0) index = find(fingerprint);
  if (index < 0) index = find(boundary);
  if (index < 0) return messages.slice();
  // 指纹含角色：只有 user 锚点会落在 user 消息上，那时它后面的 assistant 回答也在会话里。
  return messages.slice(messages[index].role === 'user' ? index + 2 : index + 1);
}

/** ① 仅临时（默认）：每次新开临时会话，行为和参数不变。 */
export function runCodexWorkspace(args) {
  return runCodexSession({ ...args, retained: null });
}

/**
 * ②③ 留在 Codex：ephemeral:false 的持久会话。新建时把规则放 developerInstructions、
 * 较早的聊天用 inject_items 放入、当前这句单独当 turn/start 的 input，跑完一轮命名；
 * 续接 thread/resume 同一条，只补上次之后的新消息。权限/工具/模型/思考强度用与 ①
 * 相同的参数并在续接时重新带上。返回 { degraded: true } 表示会话正被 Codex 打开
 * （active writer）或续接遇错：调用方改走 ① 的临时方式，映射不动。
 */
export function runCodexRetained({ child, job, cfg, cwd, input, instructions, images, model, effort, prepared, signal,
  resolve, commandSummary, clip, result, retained }) {
  return runCodexSession({ child, job, cfg, cwd, input, instructions, images, model, effort, prepared, signal,
    resolve, commandSummary, clip, result, retained });
}

function runCodexSession({ child, job, cfg, cwd, input, instructions, images, model, effort, prepared, signal,
  resolve, commandSummary, clip, result, retained }) {
  return new Promise((succeed, reject) => {
    // Override inherited project/user tiers, including for a standard-speed turn.
    const serviceTier = cfg.codexFast === true && model ? 'fast' : 'default';
    let threadId, turnId, resolvedModel, usage;
    let expected = 1, bytes = 0, buffer = '', last = '', final = '', partial = '';
    let finished = false, failure, reply;
    let degraded = false, finishTimer = null;
    const patches = new Map(), completed = new Set(), requests = new Set(), pending = new Set();
    // The service accepts file records only while the run is active. Finish any
    // in-flight writes before dispatch posts its terminal update, with a bounded wait.
    const records = new Set(), announced = new Set();
    let recordingClosed = false;
    async function record(paths) {
      for (let attempt = 0; attempt < 3 && !recordingClosed; attempt++) {
        try {
          await cfg.fileEdits.record({ runId: job.runId, paths });
          return;
        } catch {
          if (attempt < 2) await new Promise(resolve => setTimeout(resolve, 100 * (attempt + 1)));
        }
      }
    }
    const life = new AbortController();
    const timer = setTimeout(() => stop('CLI_FAILED'), 30000);
    function stop(code) {
      if (finished) return;
      finished = true;
      failure = code;
      life.abort();
      clearTimeout(timer);
      if (finishTimer) clearTimeout(finishTimer);
      void killTree(child);
    }
    const abort = () => stop('ABORTED');
    const fail = () => stop(signal?.aborted ? 'ABORTED' : 'CLI_FAILED');
    const send = msg => {
      if (finished) return;
      try { child.stdin.write(JSON.stringify(msg) + '\n'); } catch { fail(); }
    };
    const call = (id, method, params) => {
      expected = id;
      send({ id, method, params });
    };
    const bound = p => !!turnId && p?.threadId === threadId && p.turnId === turnId;
    // S415: ②③ 留在 Codex 的会话状态。retained 为 null 时下面这段完全不参与（① 不变）。
    const rs = retained ? {
      history: codexHistoryMessages(job.history),
      record: retained.record && validId(retained.record.threadId) ? retained.record : null,
      nextId: 3,
      expect: 'init',
      config: null,
      threadName: null,
      newThread: false,
      nameDone: false,
      pendingFp: null,
      named: false,
    } : null;
    const devInstructions = rs ? [
      typeof instructions === 'string' ? instructions : '',
      prepared?.skillRoot
        ? '仅可额外读取以下目录内本轮投递的技能说明，不可修改该目录。' + prepared.skillRoot +
          '\n可用技能名 ' + JSON.stringify(prepared.allowedSkills)
        : '',
    ].filter(Boolean).join('\n\n') : '';
    const writeRecord = async record => {
      try { await retained.write(record); } catch { /* 映射写失败只影响下一轮续接，绝不能让这轮回答失败 */ }
    };
    const msgItems = messages => messages.map(m => ({
      type: 'message', role: m.role,
      content: [m.role === 'assistant' ? { type: 'output_text', text: m.text } : { type: 'input_text', text: m.text }],
    }));
    const permParams = config => ({
      serviceTier, cwd, model, sandbox: 'read-only', approvalPolicy: 'untrusted', approvalsReviewer: 'user', config,
      ...(devInstructions ? { developerInstructions: devInstructions } : {}),
    });
    function rcall(expect, method, params) {
      rs.expect = expect;
      call(rs.nextId++, method, params);
    }
    function startNewThread() {
      rcall('start', 'thread/start', { ...permParams(rs.config), ephemeral: false });
    }
    function startTurn() {
      const inputItems = [{ type: 'text', text: input, text_elements: [] }];
      for (const path of Array.isArray(images) ? images : []) {
        if (typeof path === 'string' && isAbsolute(path)) inputItems.push({ type: 'localImage', path });
      }
      rcall('turn', 'turn/start', { threadId, serviceTier, model: resolvedModel, ...(effort ? { effort } : {}), input: inputItems });
    }
    function degrade() {
      if (finished) return;
      degraded = true;
      stop(null);
    }
    async function commitRetained() {
      if (finished) return;
      const last = rs.history.length ? rs.history[rs.history.length - 1] : null;
      const boundary = last ? codexHistoryFingerprint(last.role, last.text)
        : (typeof rs.record?.boundary === 'string' ? rs.record.boundary : null) ?? rs.pendingFp ?? null;
      const anchor = job.kind === 'reply' && typeof job.text === 'string' && job.text !== ''
        ? codexHistoryFingerprint('user', job.text) : boundary;
      const userNamed = typeof rs.threadName === 'string' && rs.threadName.trim() !== '';
      const answer = job.kind === 'reply' && reply?.text ? codexHistoryFingerprint('assistant', reply.text) : undefined;
      await writeRecord({ threadId, fingerprint: anchor, boundary, named: rs.named || rs.nameDone || userNamed,
        ...(answer ? { answer } : {}) });
      stop(null);
    }
    async function afterRetainedTurn() {
      const userNamed = typeof rs.threadName === 'string' && rs.threadName.trim() !== '';
      if (!rs.nameDone && !userNamed && typeof retained.name === 'string' && retained.name) {
        // 只在新建（或上次新建没来得及命名、且用户没改过名）时命名一次
        finishTimer = setTimeout(() => { if (!finished) void commitRetained().catch(() => stop(null)); }, 5000);
        rcall('name', 'thread/name/set', { threadId, name: retained.name });
        return;
      }
      await commitRetained();
    }
    async function retainedResponse(r) {
      const step = rs.expect;
      if (step === 'init') {
        send({ method: 'initialized', params: {} });
        rs.expect = 'config';
        call(2, 'config/read', { cwd });
        return;
      }
      if (step === 'config') {
        if (!r.config || typeof r.config !== 'object') return fail();
        rs.config = threadConfig(r.config.mcp_servers, prepared, effort, retained.keepMcp);
        if (rs.record) rcall('resume', 'thread/resume', { threadId: rs.record.threadId, ...permParams(rs.config) });
        else startNewThread();
        return;
      }
      if (step === 'resume' || step === 'start') {
        if (!validId(r.thread?.id) || !sameDir(cwd, r.cwd) || r.approvalPolicy !== 'untrusted' ||
            r.approvalsReviewer !== 'user' || r.sandbox?.type !== 'readOnly' || r.sandbox.networkAccess !== false ||
            (model && model !== r.model) || (step === 'resume' && r.thread.id !== rs.record.threadId)) return degrade();
        threadId = r.thread.id;
        resolvedModel = r.model;
        rs.newThread = step === 'start';
        rs.threadName = typeof r.thread.name === 'string' ? r.thread.name : null;
        rs.nameDone = step === 'resume' && rs.record?.named === true;
        // 续接只补上次之后的新消息；新建把较早的聊天全部注入。找不到锚点就全部注入，不猜。
        const messages = step === 'resume'
          ? codexHistoryInjections(rs.history, rs.record.fingerprint, rs.record.boundary ?? null, rs.record.answer)
          : codexHistoryInjections(rs.history, null, null);
        if (messages.length) {
          rs.pendingFp = codexHistoryFingerprint(messages[messages.length - 1].role, messages[messages.length - 1].text);
          rcall('inject', 'thread/inject_items', { threadId, items: msgItems(messages) });
        } else {
          if (!finished) startTurn();
        }
        return;
      }
      if (step === 'inject') {
        if (!r || typeof r !== 'object') return degrade();
        if (finished) return;
        await writeRecord({ threadId, fingerprint: rs.pendingFp, boundary: rs.pendingFp, named: rs.nameDone === true });
        if (!finished) startTurn();
        return;
      }
      if (step === 'turn') {
        if (!validId(r.turn?.id)) return fail(); // turn/start may already have executed
        expected = null;
        turnId = r.turn.id;
        clearTimeout(timer);
        // turn/start 成功 = 这一句已经进了会话：立刻记下本轮 user 消息作下一次的主锚点。
        // 之后按停 / 超时 / 进程被杀，下一轮都能从这里续；只在 turn/start 失败（降级 ①）时不写。
        const last = rs.history.length ? rs.history[rs.history.length - 1] : null;
        const boundary = last ? codexHistoryFingerprint(last.role, last.text)
          : (typeof rs.record?.boundary === 'string' ? rs.record.boundary : null) ?? rs.pendingFp ?? null;
        const anchor = job.kind === 'reply' && typeof job.text === 'string' && job.text !== ''
          ? codexHistoryFingerprint('user', job.text) : boundary;
        const userNamed = typeof rs.threadName === 'string' && rs.threadName.trim() !== '';
        await writeRecord({ threadId, fingerprint: anchor, boundary, named: rs.named || rs.nameDone || userNamed });
        return;
      }
      if (step === 'name') {
        rs.expect = 'after';
        rs.named = true;
        if (finishTimer) clearTimeout(finishTimer);
        await commitRetained();
        return;
      }
      return fail();
    }
    function retainedError(error) {
      const message = typeof error?.message === 'string' ? error.message : '';
      const step = rs?.expect;
      if (!rs) return fail();
      if (step === 'turn') return fail(); // do not replay an uncertain submission
      if (step === 'resume') {
        // 会话正被 Codex 打开：这一轮改走 ① 的临时方式（不开新会话、不报错、映射不动）。
        if (/already has an active writer/i.test(message)) return degrade();
        // 会话没了（删除、归档、换账号、rollout 不见、thread not loaded…）→ 开新的；不改归档状态。
        rs.record = null;
        return startNewThread();
      }
      if (step === 'name') {
        rs.expect = 'after';
        if (finishTimer) clearTimeout(finishTimer);
        void commitRetained().catch(() => stop(null));
        return;
      }
      return degrade();
    }
    function response(id, r) {
      if (id !== expected || !r || typeof r !== 'object') return fail();
      if (rs) { retainedResponse(r).catch(() => fail()); return; }
      if (id === 1) {
        send({ method: 'initialized', params: {} });
        call(2, 'config/read', { cwd });
      } else if (id === 2) {
        if (!r.config || typeof r.config !== 'object') return fail();
        const config = threadConfig(r.config.mcp_servers, prepared, effort);
        call(3, 'thread/start', {
          serviceTier,
          cwd, model, ephemeral: true, sandbox: 'read-only', approvalPolicy: 'untrusted',
          approvalsReviewer: 'user', config,
          ...(prepared?.skillRoot ? { developerInstructions:
            '仅可额外读取以下目录内本轮投递的技能说明，不可修改该目录。' + prepared.skillRoot +
            '\n可用技能名 ' + JSON.stringify(prepared.allowedSkills) } : {}),
        });
      } else if (id === 3) {
        if (!validId(r.thread?.id) || !sameDir(cwd, r.cwd) || r.approvalPolicy !== 'untrusted' ||
            r.approvalsReviewer !== 'user' || r.sandbox?.type !== 'readOnly' || r.sandbox.networkAccess !== false ||
            (model && model !== r.model)) return fail();
        threadId = r.thread.id;
        resolvedModel = r.model;
        // S347: image attachments become `localImage` input items (absolute temp paths written by providers.mjs).
        const inputItems = [{ type: 'text', text: input, text_elements: [] }];
        for (const path of Array.isArray(images) ? images : []) {
          if (typeof path === 'string' && isAbsolute(path)) inputItems.push({ type: 'localImage', path });
        }
        call(4, 'turn/start', { threadId, serviceTier, model: resolvedModel, ...(effort ? { effort } : {}),
          input: inputItems });
      } else if (id === 4) {
        if (!validId(r.turn?.id)) return fail();
        expected = null;
        turnId = r.turn.id;
        clearTimeout(timer);
      } else fail();
    }

    async function approve(method, p) {
      if (!bound(p) || !validId(p.itemId) || completed.has(p.itemId) || pending.has(p.itemId)) return 'decline';
      pending.add(p.itemId);
      try {
        const file = method === FILE;
        let summary, initial, changes;
        let mustAsk = true;
        if (file) {
          if (p.grantRoot != null || (p.environmentId ?? 'local') !== 'local') return 'decline';
          changes = patches.get(p.itemId);
          initial = targets(changes, resolve);
          if (!initial) return 'decline';
          // Never turn on session-wide writable roots. A single approval
          // covers only the listed changes, including both ends of a move.
          mustAsk = initial.some(entry => entry.extraRoot) ||
            (cfg.autoEdit ? await cfg.autoEdit() !== true : job.filePolicy !== 'auto-edit');
          if (mustAsk) summary = await editSummary(initial, changes, job, cfg, clip);
        } else {
          if ((p.kind ?? 'command') !== 'command' || p.networkApprovalContext != null ||
              ![cwd, ...(job.workspaceExtraDirs ?? [])].some(dir => sameDir(dir, p.cwd)) || (p.environmentId ?? 'local') !== 'local' ||
              (p.availableDecisions != null && (!Array.isArray(p.availableDecisions) || !p.availableDecisions.includes('accept')))) return 'decline';
          summary = commandSummary(p.command, p.reason, p.cwd);
        }
        const unchanged = () => !finished && !life.signal.aborted && !completed.has(p.itemId) &&
          (!file || (patches.get(p.itemId) === changes && JSON.stringify(initial) === JSON.stringify(targets(changes, resolve))));
        if (mustAsk) {
          if (!summary || finished || completed.has(p.itemId) || typeof cfg.approve !== 'function') return 'decline';
          if (file && patches.get(p.itemId) !== changes) return 'decline';
          const decision = await cfg.approve({ runId: job.runId, operation: file ? 'file_edit' : 'command',
            summary, signal: life.signal, ...(!file ? {command:p.command, cwd:p.cwd} : {}) });
          if (decision === 'cancelled') return 'cancel';
          if (decision !== 'allowed' || !unchanged()) return 'decline';
          if (!file) {
            const check = await cfg.workspaceCheck(p.cwd);
            if (!check?.ok || !sameDir(p.cwd, check.path) || !unchanged()) return 'decline';
          }
        }
        if (typeof cfg.checkpoint === 'function') {
          const roots = file ? new Set(initial.map(entry => entry.extraRoot ?? cwd)) : [p.cwd];
          for (const root of roots) {
            const scoped = file ? initial.filter(entry => (entry.extraRoot ?? cwd) === root) : null;
            const safe = await cfg.checkpoint({cwd:root,targets:scoped,signal:life.signal});
            if (safe !== true || !unchanged()) return 'decline';
          }
          if (!file && !sameDir(cwd,p.cwd)) {
            const live = await cfg.workspaceCheck(p.cwd);
            if (!live?.ok || !sameDir(p.cwd,live.path) || !unchanged()) return 'decline';
          }
        }
        if (cfg.onWork) announced.add(p.itemId);
        try { cfg.onWork?.({type:file?'file':'command',key:p.itemId,value:file?initial[0].rel:p.command}); } catch {}
        return 'accept';
      } catch { return 'decline'; }
      finally { pending.delete(p.itemId); }
    }
    function request(id, method, p) {
      if ((!Number.isSafeInteger(id) && !validId(id)) || requests.has(id)) return fail();
      requests.add(id);
      if (method === FILE || method === COMMAND) {
        void approve(method, p).then(decision => send({ id, result: { decision } }), fail);
      } else if (method === 'item/permissions/requestApproval') {
        send({ id, result: { permissions: {}, scope: 'turn' } });
      } else if (method === 'mcpServer/elicitation/request') {
        send({ id, result: { action: 'decline', content: null } });
      } else {
        send({ id, error: { code: -32601, message: 'Unsupported request' } });
      }
    }
    function progress(text) {
      if (Buffer.byteLength(text) > 65536) return stop('INVALID_REPLY');
      partial = text;
      try { cfg.onPartial?.(partial); } catch {}
    }
    function notification(method, p) {
      if (method === 'turn/completed') {
        if (!turnId || p?.threadId !== threadId || p.turn?.id !== turnId) return;
        if (pending.size || p.turn.status !== 'completed') return fail();
        reply = result(final || last, resolvedModel, usage?.inputTokens, usage?.outputTokens, usage?.cachedInputTokens);
        if (rs) { void afterRetainedTurn().catch(() => stop(null)); return; }
        stop(null);
        return;
      }
      if (!bound(p)) return;
      const item = p.item;
      if (method === 'thread/tokenUsage/updated') usage = p.tokenUsage?.total;
      if (method === 'item/agentMessage/delta' && typeof p.delta === 'string') progress(partial + p.delta);
      if (method === 'item/started' && item?.type === 'fileChange' && validId(item.id)) {
        patches.set(item.id, item.changes);
      }
      if (method === 'item/fileChange/patchUpdated' && patches.has(p.itemId)) patches.set(p.itemId, p.changes);
      if (method !== 'item/completed' || !validId(item?.id) || completed.has(item.id)) return;
      if (announced.delete(item.id)) {
        try { cfg.onWork?.({type:'end',key:item.id}); } catch {}
      }
      completed.add(item.id);
      patches.delete(item.id);
      if (item.type === 'agentMessage' && typeof item.text === 'string') {
        last = item.text;
        if (item.phase === 'final_answer') final = last;
        progress(last);
      }
      if (item.type === 'fileChange' && item.status === 'completed') {
        const entries = targets(item.changes, resolve);
        if (entries && typeof cfg.fileEdits?.record === 'function') {
          const paths = [...new Set(entries.map(e => e.ledger ?? e.rel))];
          const write = record(paths);
          records.add(write);
          void write.finally(() => records.delete(write));
        }
      }
    }
    function line(raw) {
      if (!raw.trim()) return;
      const msg = JSON.parse(raw);
      if (typeof msg.method === 'string') {
        if (Object.hasOwn(msg, 'id')) request(msg.id, msg.method, msg.params);
        else notification(msg.method, msg.params);
      } else if (msg.error || !Object.hasOwn(msg, 'id')) {
        if (rs && msg.error && Object.hasOwn(msg, 'id') && msg.id === expected) retainedError(msg.error);
        else fail();
      } else response(msg.id, msg.result);
    }
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', chunk => {
      if (finished) return;
      bytes += Buffer.byteLength(chunk);
      if (bytes > 16 * 1024 * 1024) return fail();
      buffer += chunk;
      try {
        let i;
        while (!finished && (i = buffer.indexOf('\n')) !== -1) {
          if (i > 2 * 1024 * 1024) return fail();
          const raw = buffer.slice(0, i);
          buffer = buffer.slice(i + 1);
          line(raw);
        }
        if (buffer.length > 2 * 1024 * 1024) fail();
      } catch { fail(); }
    });
    child.stderr.resume(); // May contain configuration, paths or tool output. Never relay it.
    for (const stream of [child, child.stdin, child.stdout, child.stderr]) stream.on('error', fail);
    child.once('close', async () => {
      if (!finished) fail();
      if (records.size && !signal?.aborted) {
        let deadline;
        await Promise.race([Promise.allSettled(records), new Promise(done => { deadline = setTimeout(done, 2000); })]);
        clearTimeout(deadline);
      }
      recordingClosed = true;
      signal?.removeEventListener('abort', abort);
      if (signal?.aborted || failure === 'ABORTED') reject(Error('ABORTED'));
      else if (degraded) succeed({ degraded: true });
      else if (failure || !reply) reject(Error(failure || 'CLI_FAILED'));
      else succeed({ ...reply, billing: cfg.billing ?? null });
    });
    signal?.addEventListener('abort', abort, { once: true });
    if (signal?.aborted) return abort();
    call(1, 'initialize', { clientInfo: { name: 'tellurion', version: '1.0.0' } });
  });
}
