// @vitest-environment node
/**
 * S415: Codex 会话续接集成测试。
 *
 * 真 codex.exe（app-server JSONL）＋ 假 Responses 服务（127.0.0.1 本机）＋ 隔离 CODEX_HOME（临时目录）。
 * 不碰 用户的 .codex，不登入，不连真模型。
 *
 * 用一层 node 代理包住 codex.exe，把协议层发给 codex 的每一行 JSONL 与服务启动参数记到日志，
 * 用来逐项断言权限/工具/模型/思考强度、命名、续接、注入、降级 ① 等行为。
 *
 * 覆盖 lead 的决定 1~10：
 *  1. ① 临时方式行为和参数一个字不变（ephemeral:true、无 inject、无 name/set、无映射写入）。
 *  2. ② 团队 / ③ 团队 · 任务 / 私聊伙伴显示名；只新建时命名一次；用户改名/团队改名不改旧标题；名称清洗 ≤80。
 *  3. 只补上次之后的新消息（指纹从后往前找；找不到全注入）。
 *  4. 会话删除 / 归档 / 换账号 → 开新的；归档不替用户取消归档。
 *  5. 会话正被 Codex 打开（active writer）→ 这轮走 ① 带完整历史照常回答，不开新会话不报错；
 *     映射不动，下一轮续接把漏的一起补。
 *  6. 名称清洗。
 *  7. 映射按账号分开存 threads.json；读写失败降级 ①。
 *  8. 同键并发第二轮走 ①。
 *  9. 权限/工具/沙盒/审批/MCP/额外目录/模型/思考强度与 ① 相同；续接时重新带上（不沿用旧会话）。
 * 10. 按停 / 超时 / 进程被杀后会话留着，下轮能续。
 */
import http from 'node:http';
import { spawn, type ChildProcess } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { provide } from '../../protocol/providers.mjs';
import { codexWorkspaceArgs, codexHistoryFingerprint } from '../../protocol/codexWorkspace.mjs';
import {
  CODEX_HISTORY_DIR_NAME,
  CODEX_HISTORY_THREADS_FILE,
  codexHistoryName,
  codexThreadKey,
  createCodexHistoryContext,
  createCodexHistoryService,
  createCodexHistorySettingsStore,
  createCodexHistoryThreadsStore,
  type CodexHistoryMode,
  type CodexHistoryRecord,
} from '../src/main/codexHistory';

const CODEX_EXE = join(process.env.APPDATA ?? '', 'npm/node_modules/@openai/codex/node_modules/@openai/codex-win32-x64/vendor/x86_64-pc-windows-msvc/bin/codex.exe');
const HAS_CODEX = existsSync(CODEX_EXE);

/* ----------------------------- 假 Responses 服务 ----------------------------- */

interface FakeRequest {
  n: number;
  url: string;
  body: any;
  reply: string;
  at: number;
}
type ReplyFn = (body: any, n: number) => string | { text: string; delayMs?: number };

function sseEvents(text: string, model: string | undefined, id: string) {
  const msg = {
    id: 'msg_' + id,
    type: 'message',
    status: 'completed',
    role: 'assistant',
    content: [{ type: 'output_text', text, annotations: [] }],
  };
  const response = {
    id,
    object: 'response',
    created_at: Math.floor(Date.now() / 1000),
    status: 'completed',
    model: model || 'fake-model',
    output: [msg],
    usage: {
      input_tokens: 10,
      input_tokens_details: { cached_tokens: 0 },
      output_tokens: 5,
      output_tokens_details: { reasoning_tokens: 0 },
      total_tokens: 15,
    },
  };
  const progress = { ...response, status: 'in_progress', output: [] };
  const events: Array<[string, unknown]> = [
    ['response.created', { type: 'response.created', response: progress }],
    [
      'response.output_item.added',
      {
        type: 'response.output_item.added',
        output_index: 0,
        item: { id: msg.id, type: 'message', status: 'in_progress', role: 'assistant', content: [] },
      },
    ],
    [
      'response.content_part.added',
      {
        type: 'response.content_part.added',
        item_id: msg.id,
        output_index: 0,
        content_index: 0,
        part: { type: 'output_text', text: '', annotations: [] },
      },
    ],
    [
      'response.output_text.delta',
      { type: 'response.output_text.delta', item_id: msg.id, output_index: 0, content_index: 0, delta: text },
    ],
    [
      'response.output_text.done',
      { type: 'response.output_text.done', item_id: msg.id, output_index: 0, content_index: 0, text },
    ],
    [
      'response.content_part.done',
      { type: 'response.content_part.done', item_id: msg.id, output_index: 0, content_index: 0, part: msg.content[0] },
    ],
    ['response.output_item.done', { type: 'response.output_item.done', output_index: 0, item: msg }],
    ['response.completed', { type: 'response.completed', response }],
  ];
  return events.map(([ev, data]) => `event: ${ev}\ndata: ${JSON.stringify(data)}\n\n`).join('');
}

let fake: { port: number; requests: FakeRequest[]; close: () => Promise<void> };
let replyFn: ReplyFn = (_body, n) => `假回复${n}`;

async function startFakeResponses() {
  const requests: FakeRequest[] = [];
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => {
      raw += c;
    });
    req.on('end', () => {
      let body: any = null;
      try {
        body = JSON.parse(raw);
      } catch {
        body = null;
      }
      const n = requests.length + 1;
      const rep = replyFn(body, n);
      const text = String(rep && typeof rep === 'object' ? rep.text : rep);
      const delayMs = rep && typeof rep === 'object' ? rep.delayMs || 0 : 0;
      requests.push({ n, url: req.url || '', body: body ?? raw, reply: text, at: Date.now() });
      const id = 'resp_' + n;
      if (body && body.stream === false) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            id,
            object: 'response',
            created_at: Math.floor(Date.now() / 1000),
            status: 'completed',
            model: body?.model || 'fake-model',
            output: [
              {
                id: 'msg_' + id,
                type: 'message',
                status: 'completed',
                role: 'assistant',
                content: [{ type: 'output_text', text, annotations: [] }],
              },
            ],
            usage: {
              input_tokens: 10,
              input_tokens_details: { cached_tokens: 0 },
              output_tokens: 5,
              output_tokens_details: { reasoning_tokens: 0 },
              total_tokens: 15,
            },
          })
        );
        return;
      }
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
      const bodyEvents = sseEvents(text, body?.model, id);
      if (delayMs > 0) {
        const cut = bodyEvents.indexOf('event: response.output_text.delta');
        res.write(bodyEvents.slice(0, cut));
        setTimeout(() => {
          try {
            res.end(bodyEvents.slice(cut));
          } catch {
            // ignore
          }
        }, delayMs);
      } else res.end(bodyEvents);
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  const port = (server.address() as { port: number }).port;
  return {
    port,
    requests,
    close: () =>
      new Promise<void>((r) => {
        (server as never as { closeAllConnections?: () => void }).closeAllConnections?.();
        server.close(() => r());
      }),
  };
}

/* ------------------------- 隔离 CODEX_HOME 配置与代理 ------------------------- */

function writeIsolatedConfig(home: string, port: number) {
  mkdirSync(home, { recursive: true });
  const lines = [
    'model = "fake-model"',
    'model_provider = "fake"',
    'approval_policy = "never"',
    'sandbox_mode = "read-only"',
    '',
    '[model_providers.fake]',
    'name = "Fake local Responses"',
    `base_url = "http://127.0.0.1:${port}/v1"`,
    'wire_api = "responses"',
    'request_max_retries = 0',
    'stream_max_retries = 0',
    '',
    '# 用户自己配置的 MCP（应被 thread/start 的 config 关掉；① 也一样）',
    '[mcp_servers.user_tool]',
    `command = ${JSON.stringify(process.execPath.replace(/\\/g, '/'))}`,
    'args = ["-e", "process.stdin.resume()"]',
    '',
  ];
  writeFileSync(join(home, 'config.toml'), lines.join('\n'), 'utf8');
}

/** 最小 MCP stdio 服务器（新行 JSON-RPC），给工具/权限测试里被启用的 tellurion_test / loop 用。 */
function writeTinyMcp(file: string) {
  const src = `let buf = '';
process.stdin.on('data', (c) => {
  buf += c;
  let i;
  while ((i = buf.indexOf('\\n')) >= 0) {
    const line = buf.slice(0, i).trim();
    buf = buf.slice(i + 1);
    if (!line) continue;
    let m;
    try { m = JSON.parse(line); } catch { continue; }
    if (m && m.id !== undefined) {
      let result = {};
      if (m.method === 'initialize') result = { protocolVersion: (m.params && m.params.protocolVersion) || '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'tellurion-test', version: '1.0.0' } };
      else if (m.method === 'tools/list') result = { tools: [{ name: 'read', description: 'read', inputSchema: { type: 'object', properties: {} } }] };
      else if (m.method === 'tools/call') result = { content: [{ type: 'text', text: 'ok' }] };
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: m.id, result }) + '\\n');
    }
  }
});
process.stdin.resume();
`;
  writeFileSync(file, src, 'utf8');
}

/** 代理脚本：把 codex.exe 原样转发，同时把 argv 与 stdin（协议层发出的 JSONL）记到 logFile。 */
function proxySource(logFile: string): string {
  return `import { spawn } from 'node:child_process';
import { appendFileSync } from 'node:fs';
const EXE = ${JSON.stringify(CODEX_EXE)};
const LOG = ${JSON.stringify(logFile)};
const args = process.argv.slice(2);
appendFileSync(LOG, JSON.stringify({ __argv: args }) + '\\n');
const child = spawn(EXE, args, { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
process.stdin.on('data', (chunk) => {
  try { appendFileSync(LOG, chunk); } catch {}
  try { child.stdin.write(chunk); } catch {}
});
process.stdin.on('end', () => { try { child.stdin.end(); } catch {} });
process.stdin.on('error', () => {});
child.stdout.on('data', (chunk) => { try { process.stdout.write(chunk); } catch {} });
child.stderr.on('data', (chunk) => { try { process.stderr.write(chunk); } catch {} });
child.on('error', (err) => {
  try { appendFileSync(LOG, JSON.stringify({ __error: String(err && err.message || err) }) + '\\n'); } catch {}
  process.exit(1);
});
child.on('exit', (code) => process.exit(code === null ? 1 : code));
`;
}

/* --------------------------------- 环境 --------------------------------- */

interface Env {
  root: string;
  home: string;
  workspace: string;
  extra: string;
  profile: string;
  userData: string;
  mcp: string;
  seq: number;
}

const roots: string[] = [];
function makeEnv(): Env {
  const root = mkdtempSync(join(tmpdir(), 's415-int-'));
  roots.push(root);
  const home = join(root, 'codex-home');
  writeIsolatedConfig(home, fake.port);
  const workspace = join(root, 'workspace');
  const extra = join(workspace, 'extra');
  mkdirSync(extra, { recursive: true });
  const profile = join(root, 'profile');
  mkdirSync(profile, { recursive: true });
  const userData = join(root, 'userData');
  mkdirSync(userData, { recursive: true });
  const mcp = join(root, 'mcp.mjs');
  writeTinyMcp(mcp);
  return { root, home, workspace, extra, profile, userData, mcp, seq: 0 };
}
afterEach(() => {
  while (roots.length) {
    const dir = roots.pop()!;
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // 文件句柄还没放掉就留着，下次系统清
    }
  }
});

/* ------------------------------ 主进程留档服务 ------------------------------ */

interface ContextOverrides {
  activeId?: string | null;
  channelName?: string;
  taskTitle?: string;
  taskId?: string;
  partnerName?: string;
  channelsFail?: boolean;
  goalsFail?: boolean;
}

async function buildService(env: Env, mode: CodexHistoryMode, over: ContextOverrides = {}) {
  const settings = createCodexHistorySettingsStore({ userDataPath: env.userData });
  await settings.set('codex', mode);
  const threads = createCodexHistoryThreadsStore({ userDataPath: env.userData });
  const activeId = over.activeId === undefined ? 'acc-main' : over.activeId;
  const context = createCodexHistoryContext({
    accounts: {
      read: async () => ({ ok: true as const, data: { providers: { codex: { activeId } } } }),
    },
    request: async (path) => {
      if (path === '/v1/channels') {
        if (over.channelsFail) throw new Error('offline');
        return { items: [{ id: 'team-1', kind: 'team', name: over.channelName ?? '研发一队' }] };
      }
      if (path === '/v1/channels/team-1/goal') {
        if (over.goalsFail) throw new Error('offline');
        return {
          tasks: [
            {
              id: over.taskId ?? 'task-1',
              title: over.taskTitle ?? '做登录页',
              assignRunId: 'run-1',
              reviewRunId: 'review-1',
            },
          ],
        };
      }
      if (path === '/v1/partners') {
        return { items: [{ id: 'codex', name: over.partnerName ?? '小克' }] };
      }
      throw new Error('404 ' + path);
    },
    partnerName: (id) => (id === 'codex' ? over.partnerName ?? '小克' : null),
  });
  return {
    settings,
    threads,
    service: createCodexHistoryService({ settings, threads, context }),
  };
}

function readThreadsFile(env: Env): any {
  try {
    return JSON.parse(readFileSync(join(env.userData, CODEX_HISTORY_DIR_NAME, CODEX_HISTORY_THREADS_FILE), 'utf8'));
  } catch {
    return null;
  }
}
function threadsRecord(
  env: Env,
  account: string,
  parts: { channelId: string; partnerId?: string; taskId?: string }
): CodexHistoryRecord | null {
  const data = readThreadsFile(env);
  if (!data) return null;
  const key = codexThreadKey({ partnerId: 'codex', ...parts });
  return data.accounts?.[account]?.[key] ?? null;
}

/* ------------------------------ 线协议日志 ------------------------------ */

interface WireEntry {
  __argv?: string[];
  __error?: string;
  id?: number;
  method?: string;
  params?: any;
  result?: any;
  error?: { code?: number; message?: string };
}

function readWire(logFile: string): WireEntry[] {
  let raw = '';
  try {
    raw = readFileSync(logFile, 'utf8');
  } catch {
    return [];
  }
  const out: WireEntry[] = [];
  for (const line of raw.split('\n')) {
    const t = line.trim();
    if (!t) continue;
    try {
      out.push(JSON.parse(t));
    } catch {
      // 代理可能刚好写到一半；忽略不完整行
    }
  }
  return out;
}

const requestsOf = (wire: WireEntry[], method: string) => wire.filter((e) => e.method === method && e.id !== undefined);
const argvOf = (wire: WireEntry[]) => wire.find((e) => Array.isArray(e.__argv))?.__argv ?? [];

/* --------------------------------- 跑一轮 --------------------------------- */

interface RoundOpts {
  service?: { planFor(job: any): Promise<any> };
  plan?: any;
  planMode?: 'from-service' | 'explicit' | 'none';
  prepareRun?: (id: string, cwd: string, job: any) => Promise<any>;
  cfgOver?: Record<string, unknown>;
  signal?: AbortSignal;
}

async function runRound(env: Env, job: any, opts: RoundOpts = {}) {
  const n = ++env.seq;
  const logFile = join(env.root, `wire-${n}.log`);
  const proxy = join(env.root, `proxy-${n}.mjs`);
  writeFileSync(proxy, proxySource(logFile), 'utf8');
  const startAt = fake.requests.length;
  let plan: any = null;
  if (opts.planMode === 'explicit') plan = opts.plan;
  else if (opts.planMode === 'from-service') plan = opts.service ? await opts.service.planFor(job) : null;
  const cfg: any = {
    path: proxy,
    accountEnv: { CODEX_HOME: env.home },
    workspaceCheck: async (p: string) => ({ ok: true as const, path: realpathSync(p) }),
    ...(opts.prepareRun ? { prepareRun: opts.prepareRun } : {}),
    ...(opts.cfgOver ?? {}),
  };
  if (opts.planMode !== 'none') cfg.codexHistory = plan;
  const out = await provide(job, cfg, env.profile, opts.signal, undefined, undefined);
  const wire = readWire(logFile);
  return { out, wire, logFile, requests: fake.requests.slice(startAt) };
}

function makeJob(env: Env, over: Record<string, unknown> = {}) {
  return {
    partnerId: 'codex',
    kind: 'reply',
    text: '第一问',
    history: [] as Array<[string, string]>,
    model: 'fake-model',
    effort: 'high',
    nickname: '用户',
    channelId: 'team-1',
    teamChannel: true,
    runId: 'run-1',
    workspaceDir: env.workspace,
    ...over,
  };
}

const bodyText = (body: any): string => JSON.stringify(body ?? '');

function waitFor(cond: () => boolean, timeoutMs = 15000): Promise<void> {
  return new Promise((resolve, reject) => {
    const start = Date.now();
    const tick = () => {
      let ok = false;
      try {
        ok = cond();
      } catch {
        ok = false;
      }
      if (ok) return resolve();
      if (Date.now() - start > timeoutMs) return reject(new Error('waitFor timeout'));
      setTimeout(tick, 50);
    };
    tick();
  });
}

/* ------------------------------ 原始 app-server ------------------------------ */

function startRawCodex(home: string, cwd: string) {
  const env: Record<string, string | undefined> = { ...process.env, CODEX_HOME: home };
  for (const k of Object.keys(env)) {
    if (/^(OPENAI_API_KEY|OPENAI_BASE_URL|CODEX_API_KEY|TELLURION_|ELECTRON_RUN_AS_NODE)/i.test(k)) delete env[k];
  }
  const child: ChildProcess = spawn(CODEX_EXE, codexWorkspaceArgs as string[], {
    cwd,
    env,
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });
  let buf = '';
  let nextId = 1;
  const pending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void }>();
  child.stderr?.on('data', () => {});
  child.stdout?.setEncoding('utf8');
  child.stdout?.on('data', (chunk: string) => {
    buf += chunk;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      if (!line) continue;
      let msg: any;
      try {
        msg = JSON.parse(line);
      } catch {
        continue;
      }
      if (msg && typeof msg === 'object' && 'id' in msg && !('method' in msg)) {
        const p = pending.get(msg.id);
        if (p) {
          pending.delete(msg.id);
          if (msg.error) p.reject(new Error(msg.error.message || JSON.stringify(msg.error)));
          else p.resolve(msg.result);
        }
      }
    }
  });
  const request = (method: string, params: any) =>
    new Promise<any>((resolve, reject) => {
      const id = nextId++;
      pending.set(id, { resolve, reject });
      child.stdin?.write(JSON.stringify({ id, method, params }) + '\n');
      setTimeout(() => {
        if (pending.delete(id)) reject(new Error('raw timeout ' + method));
      }, 20000);
    });
  const notify = (method: string, params: any) => child.stdin?.write(JSON.stringify({ method, params }) + '\n');
  return {
    child,
    request,
    notify,
    async init() {
      await request('initialize', { clientInfo: { name: 's415-test', version: '1.0' }, capabilities: { experimentalApi: true } });
      notify('initialized', {});
    },
    async close() {
      await new Promise<void>((resolve) => {
        if (child.exitCode !== null) return resolve();
        const timer = setTimeout(resolve, 4000);
        child.once('exit', () => {
          clearTimeout(timer);
          resolve();
        });
        try {
          child.stdin?.end();
        } catch {
          // ignore
        }
        try {
          child.kill();
        } catch {
          // ignore
        }
      });
    },
  };
}

/* ================================= 测试 ================================= */

describe.skipIf(!HAS_CODEX)('S415 Codex 留档集成（真 codex.exe + 假 Responses + 隔离 CODEX_HOME）', () => {
  beforeAll(async () => {
    fake = await startFakeResponses();
  });
  afterAll(async () => {
    await fake?.close();
  });
  afterEach(() => {
    replyFn = (_body, n) => `假回复${n}`;
  });

  it(
    '① 临时方式参数不变：ephemeral:true、不注入、不命名、不写映射',
    async () => {
      const env = makeEnv();
      const prepared = {
        args: [],
        allowedTools: ['mcp__tellurion_test__read'],
        codexServers: { tellurion_test: { command: process.execPath, args: [env.mcp], env: {} } },
      };
      const job = makeJob(env);
      const { out, wire } = await runRound(env, job, {
        planMode: 'none',
        prepareRun: async () => prepared,
        cfgOver: { codexApproval: undefined },
      });
      expect(out.text).toMatch(/^假回复/);

      expect(requestsOf(wire, 'thread/start')).toHaveLength(1);
      expect(requestsOf(wire, 'thread/resume')).toHaveLength(0);
      expect(requestsOf(wire, 'thread/inject_items')).toHaveLength(0);
      expect(requestsOf(wire, 'thread/name/set')).toHaveLength(0);
      expect(argvOf(wire)).toContain('app-server');

      const start = requestsOf(wire, 'thread/start')[0].params;
      expect(start.ephemeral).toBe(true);
      expect(start.sandbox).toBe('read-only');
      expect(start.approvalPolicy).toBe('untrusted');
      expect(start.approvalsReviewer).toBe('user');
      expect(start.model).toBe('fake-model');
      expect(start.cwd).toBe(realpathSync(env.workspace));
      expect(start.config['skills.include_instructions']).toBe(false);
      expect(start.config.model_reasoning_effort).toBe('high');
      expect(start.config['mcp_servers.user_tool.enabled']).toBe(false);
      expect(start.config['mcp_servers.tellurion_test']).toMatchObject({
        enabled: true,
        enabled_tools: ['read'],
      });
      // 没有任何映射文件
      expect(readThreadsFile(env)).toBeNull();
    },
    60000
  );

  it(
    '② 团队：新建 → 命名 → 续接 → 只补新消息；续接重新带权限；索引不前进',
    async () => {
      const env = makeEnv();
      const { service } = await buildService(env, 'team');

      // 第一轮：历史为空 → 新建会话 + 命名
      const job1 = makeJob(env, { text: '第一问' });
      const r1 = await runRound(env, job1, { service, planMode: 'from-service' });
      const reply1 = r1.out.text;
      expect(reply1).toMatch(/^假回复/);
      expect(requestsOf(r1.wire, 'thread/start')).toHaveLength(1);
      expect(requestsOf(r1.wire, 'thread/start')[0].params.ephemeral).toBe(false);
      expect(requestsOf(r1.wire, 'thread/resume')).toHaveLength(0);
      expect(requestsOf(r1.wire, 'thread/inject_items')).toHaveLength(0);
      const nameSet = requestsOf(r1.wire, 'thread/name/set');
      expect(nameSet).toHaveLength(1);
      expect(nameSet[0].params.name).toBe('研发一队');
      const t1 = nameSet[0].params.threadId;
      expect(typeof t1).toBe('string');
      expect(requestsOf(r1.wire, 'turn/start')[0].params.input[0].text).toBe('第一问');

      let rec = threadsRecord(env, 'acc-main', { channelId: 'team-1' });
      expect(rec).toMatchObject({ threadId: t1, fingerprint: codexHistoryFingerprint('user', '第一问'), named: true });

      // 第二轮：历史=[第一问,回复1] → 指纹命中 user 第一问，跳过它和回复1 → 不注入
      const job2 = makeJob(env, { text: '第二问', history: [['第一问', reply1]] });
      const r2 = await runRound(env, job2, { service, planMode: 'from-service' });
      const reply2 = r2.out.text;
      expect(reply2).toMatch(/^假回复/);
      const resume2 = requestsOf(r2.wire, 'thread/resume');
      expect(resume2).toHaveLength(1);
      expect(resume2[0].params.threadId).toBe(t1);
      // 续接时权限/模型/思考强度/配置全部重新带上
      expect(resume2[0].params.sandbox).toBe('read-only');
      expect(resume2[0].params.approvalPolicy).toBe('untrusted');
      expect(resume2[0].params.approvalsReviewer).toBe('user');
      expect(resume2[0].params.model).toBe('fake-model');
      expect(resume2[0].params.cwd).toBe(realpathSync(env.workspace));
      expect(resume2[0].params.config.model_reasoning_effort).toBe('high');
      expect(resume2[0].params.config['skills.include_instructions']).toBe(false);
      expect(requestsOf(r2.wire, 'thread/start')).toHaveLength(0);
      expect(requestsOf(r2.wire, 'thread/inject_items')).toHaveLength(0);
      expect(requestsOf(r2.wire, 'thread/name/set')).toHaveLength(0);
      const turn2 = requestsOf(r2.wire, 'turn/start')[0].params;
      expect(turn2.threadId).toBe(t1);
      expect(turn2.input[0].text).toBe('第二问');
      // 模型请求里能看到上一轮（会话自己记着）+ 这一句
      const b2 = bodyText(r2.requests[r2.requests.length - 1]?.body);
      expect(b2).toContain('第一问');
      expect(b2).toContain(reply1);
      expect(b2).toContain('第二问');

      rec = threadsRecord(env, 'acc-main', { channelId: 'team-1' });
      expect(rec).toMatchObject({ threadId: t1, fingerprint: codexHistoryFingerprint('user', '第二问'), named: true });

      // 第三轮：历史里多了一段漏掉的（[第二问,回复2] 后面的 [漏掉的问,漏掉的答]）
      // 主锚点 user 第二问 命中 → 跳过它和回复2 → 只注入 漏掉的问/漏掉的答
      const job3 = makeJob(env, {
        text: '第三问',
        history: [
          ['第一问', reply1],
          ['第二问', reply2],
          ['漏掉的问', '漏掉的答'],
        ],
      });
      const r3 = await runRound(env, job3, { service, planMode: 'from-service' });
      expect(r3.out.text).toMatch(/^假回复/);
      expect(requestsOf(r3.wire, 'thread/resume')[0].params.threadId).toBe(t1);
      const inj = requestsOf(r3.wire, 'thread/inject_items');
      expect(inj).toHaveLength(1);
      expect(inj[0].params.threadId).toBe(t1);
      expect(inj[0].params.items).toEqual([
        { type: 'message', role: 'user', content: [{ type: 'input_text', text: '漏掉的问' }] },
        { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: '漏掉的答' }] },
      ]);
      expect(requestsOf(r3.wire, 'turn/start')[0].params.input[0].text).toBe('第三问');
      const b3 = bodyText(r3.requests[r3.requests.length - 1]?.body);
      expect(b3).toContain('漏掉的问');
      expect(b3).toContain('漏掉的答');
      expect(b3).toContain('第三问');
      // 注入发生在 turn/start 之前
      const order = r3.wire.filter((e) => e.method === 'thread/inject_items' || e.method === 'turn/start').map((e) => e.method);
      expect(order).toEqual(['thread/inject_items', 'turn/start']);
      expect(requestsOf(r3.wire, 'thread/name/set')).toHaveLength(0);
    },
    120000
  );

  it(
    '②③ 标题：③ 团队 · 任务名；没任务名只用团队名；私聊用伙伴显示名；名称清洗 ≤80；命名不覆盖用户改名、团队改名不改旧标题',
    async () => {
      const env = makeEnv();
      // ③ 任务模式：runId 匹配 task-1 → 「研发一队 · 做登录页」，键带 task-1
      const svcTask = await buildService(env, 'task');
      const rTask = await runRound(env, makeJob(env, { text: '做任务' }), {
        service: svcTask.service,
        planMode: 'from-service',
      });
      expect(requestsOf(rTask.wire, 'thread/name/set')[0].params.name).toBe('研发一队 · 做登录页');
      const tTask = requestsOf(rTask.wire, 'thread/name/set')[0].params.threadId;
      expect(threadsRecord(env, 'acc-main', { channelId: 'team-1', taskId: 'task-1' })).toMatchObject({
        threadId: tTask,
        named: true,
      });
      expect(threadsRecord(env, 'acc-main', { channelId: 'team-1' })).toBeNull();

      // ③ 没有匹配任务：runId 不在任务里 → 只用团队名，键不带任务编号
      const rNoTask = await runRound(env, makeJob(env, { text: '随便聊', runId: 'run-x' }), {
        service: svcTask.service,
        planMode: 'from-service',
      });
      const nsNoTask = requestsOf(rNoTask.wire, 'thread/name/set');
      expect(nsNoTask).toHaveLength(1);
      expect(nsNoTask[0].params.name).toBe('研发一队');
      const tNoTask = nsNoTask[0].params.threadId;
      expect(tNoTask).not.toBe(tTask);
      expect(threadsRecord(env, 'acc-main', { channelId: 'team-1' })).toMatchObject({
        threadId: tNoTask,
        named: true,
      });

      // ③ 任务名去掉控制字符和换行，总长 ≤ 80
      const dirtyTitle = '做\n登录\u0000\t页' + '甲'.repeat(100);
      const svcDirty = await buildService(env, 'task', { taskTitle: dirtyTitle, taskId: 'task-2' });
      const rDirty = await runRound(env, makeJob(env, { text: '脏任务' }), {
        service: svcDirty.service,
        planMode: 'from-service',
      });
      const dirtyName = requestsOf(rDirty.wire, 'thread/name/set')[0].params.name;
      expect(dirtyName).toBe(codexHistoryName({ mode: 'task', baseName: '研发一队', taskTitle: dirtyTitle }));
      expect(dirtyName.startsWith('研发一队 · 做登录页')).toBe(true);
      expect(Array.from(dirtyName).length).toBe(80);
      expect(dirtyName).not.toMatch(/[\u0000-\u001F\u007F]/);

      // 私聊（teamChannel:false）：用伙伴显示名，不查频道/任务
      const svcPrivate = await buildService(env, 'team', { partnerName: '小克' });
      const rPrivate = await runRound(
        env,
        makeJob(env, { text: '私聊', channelId: 'direct-1', teamChannel: false, runId: 'run-9' }),
        { service: svcPrivate.service, planMode: 'from-service' }
      );
      const nsPrivate = requestsOf(rPrivate.wire, 'thread/name/set');
      expect(nsPrivate).toHaveLength(1);
      expect(nsPrivate[0].params.name).toBe('小克');
      expect(threadsRecord(env, 'acc-main', { channelId: 'direct-1' })).toMatchObject({
        threadId: nsPrivate[0].params.threadId,
        named: true,
      });

      // 用户改过名：不再改；团队改名也不去改旧标题
      const tUser = nsPrivate[0].params.threadId;
      const raw = startRawCodex(env.home, env.workspace);
      try {
        await raw.init();
        await raw.request('thread/name/set', { threadId: tUser, name: '我自己起的名字' });
        const read1 = await raw.request('thread/read', { threadId: tUser });
        expect((read1.thread?.name ?? read1.name) === '我自己起的名字').toBe(true);
      } finally {
        await raw.close();
      }
      const svcRenamed = await buildService(env, 'team', { partnerName: '改了名的伙伴' });
      const rUserRenamed = await runRound(
        env,
        makeJob(env, {
          text: '私聊2',
          channelId: 'direct-1',
          teamChannel: false,
          runId: 'run-9',
          history: [['私聊', rPrivate.out.text]],
        }),
        { service: svcRenamed.service, planMode: 'from-service' }
      );
      expect(requestsOf(rUserRenamed.wire, 'thread/resume')[0].params.threadId).toBe(tUser);
      expect(requestsOf(rUserRenamed.wire, 'thread/name/set')).toHaveLength(0);

      // 团队改名：团队频道已有旧标题 → 续接不重新命名，旧标题还在
      const svcTeam2 = await buildService(env, 'team', { channelName: '改名后的团队' });
      const rTeamRenamed = await runRound(
        env,
        makeJob(env, { text: '团队2', history: [['做任务', rTask.out.text]] }),
        { service: svcTeam2.service, planMode: 'from-service' }
      );
      // 团队模式键是 team-1（无任务），上面第 3 个案例建过「随便聊」那个线程；继续用它
      expect(requestsOf(rTeamRenamed.wire, 'thread/resume')).toHaveLength(1);
      expect(requestsOf(rTeamRenamed.wire, 'thread/name/set')).toHaveLength(0);
      const raw2 = startRawCodex(env.home, env.workspace);
      try {
        await raw2.init();
        const read2 = await raw2.request('thread/read', { threadId: tNoTask });
        expect((read2.thread?.name ?? read2.name) === '研发一队').toBe(true);
      } finally {
        await raw2.close();
      }
    },
    180000
  );

  it(
    '会话删除 → 下轮开新会话并重新命名；归档 → 开新的且不替用户取消归档',
    async () => {
      const env = makeEnv();
      const { service } = await buildService(env, 'team');

      // 删除
      const r1 = await runRound(env, makeJob(env, { text: '删前问' }), { service, planMode: 'from-service' });
      const t1 = threadsRecord(env, 'acc-main', { channelId: 'team-1' })!.threadId;
      const raw = startRawCodex(env.home, env.workspace);
      try {
        await raw.init();
        await raw.request('thread/delete', { threadId: t1 });
      } finally {
        await raw.close();
      }
      const r2 = await runRound(
        env,
        makeJob(env, { text: '删后问', history: [['删前问', r1.out.text]] }),
        { service, planMode: 'from-service' }
      );
      expect(r2.out.text).toMatch(/^假回复/);
      expect(requestsOf(r2.wire, 'thread/resume')[0].params.threadId).toBe(t1);
      const starts2 = requestsOf(r2.wire, 'thread/start');
      expect(starts2).toHaveLength(1);
      expect(starts2[0].params.ephemeral).toBe(false);
      const ns2 = requestsOf(r2.wire, 'thread/name/set');
      expect(ns2).toHaveLength(1);
      expect(ns2[0].params.name).toBe('研发一队');
      const t2 = ns2[0].params.threadId;
      expect(t2).not.toBe(t1);
      expect(threadsRecord(env, 'acc-main', { channelId: 'team-1' })).toMatchObject({
        threadId: t2,
        fingerprint: codexHistoryFingerprint('user', '删后问'),
        named: true,
      });

      // 归档
      const raw2 = startRawCodex(env.home, env.workspace);
      try {
        await raw2.init();
        await raw2.request('thread/archive', { threadId: t2 });
      } finally {
        await raw2.close();
      }
      const r3 = await runRound(
        env,
        makeJob(env, { text: '归档后问', history: [['删后问', r2.out.text]] }),
        { service, planMode: 'from-service' }
      );
      expect(r3.out.text).toMatch(/^假回复/);
      expect(requestsOf(r3.wire, 'thread/resume')[0].params.threadId).toBe(t2);
      expect(requestsOf(r3.wire, 'thread/unarchive')).toHaveLength(0);
      const starts3 = requestsOf(r3.wire, 'thread/start');
      expect(starts3).toHaveLength(1);
      const ns3 = requestsOf(r3.wire, 'thread/name/set');
      expect(ns3).toHaveLength(1);
      const t3 = ns3[0].params.threadId;
      expect(t3).not.toBe(t2);
      expect(threadsRecord(env, 'acc-main', { channelId: 'team-1' })).toMatchObject({ threadId: t3, named: true });

      // 归档的会话仍然归档着（list archived:true 还有 t2，默认列表没有）
      const raw3 = startRawCodex(env.home, env.workspace);
      try {
        await raw3.init();
        const archived = await raw3.request('thread/list', { archived: true, limit: 50 });
        const ids = (archived.data ?? archived.threads ?? []).map((x: any) => x.id);
        expect(ids).toContain(t2);
      } finally {
        await raw3.close();
      }
    },
    180000
  );

  it(
    '换账号 → 映射分开，开新会话；换回来能续接原线程',
    async () => {
      const env = makeEnv();
      const svcA = await buildService(env, 'task', { activeId: 'acc-A' });
      const r1 = await runRound(env, makeJob(env, { text: 'A问' }), {
        service: svcA.service,
        planMode: 'from-service',
      });
      const tA = threadsRecord(env, 'acc-A', { channelId: 'team-1', taskId: 'task-1' })!.threadId;
      expect(requestsOf(r1.wire, 'thread/start')).toHaveLength(1);

      const svcB = await buildService(env, 'task', { activeId: 'acc-B' });
      const r2 = await runRound(env, makeJob(env, { text: 'B问' }), {
        service: svcB.service,
        planMode: 'from-service',
      });
      expect(r2.out.text).toMatch(/^假回复/);
      expect(requestsOf(r2.wire, 'thread/resume')).toHaveLength(0);
      expect(requestsOf(r2.wire, 'thread/start')).toHaveLength(1);
      const tB = threadsRecord(env, 'acc-B', { channelId: 'team-1', taskId: 'task-1' })!.threadId;
      expect(tB).not.toBe(tA);
      // 两个账号各自记着
      expect(threadsRecord(env, 'acc-A', { channelId: 'team-1', taskId: 'task-1' })!.threadId).toBe(tA);
      expect(threadsRecord(env, 'acc-B', { channelId: 'team-1', taskId: 'task-1' })!.threadId).toBe(tB);

      // 换回 A：续接 A 的线程
      const svcA2 = await buildService(env, 'task', { activeId: 'acc-A' });
      const r3 = await runRound(env, makeJob(env, { text: 'A第二问', history: [['A问', r1.out.text]] }), {
        service: svcA2.service,
        planMode: 'from-service',
      });
      expect(requestsOf(r3.wire, 'thread/resume')[0].params.threadId).toBe(tA);
      expect(requestsOf(r3.wire, 'thread/start')).toHaveLength(0);
    },
    120000
  );

  it(
    '会话正被 Codex 打开（active writer）：这轮改走 ① 带完整历史照常回答，映射不动；下一轮续接补上漏掉的',
    async () => {
      const env = makeEnv();
      const { service, threads } = await buildService(env, 'team');

      const job1 = makeJob(env, { text: '第一问' });
      const r1 = await runRound(env, job1, { service, planMode: 'from-service' });
      const reply1 = r1.out.text;
      const t1 = threadsRecord(env, 'acc-main', { channelId: 'team-1' })!.threadId;

      // 另开一个 Codex app-server 把这个会话 resume 着不放（模拟用户正开着它）
      const holder = startRawCodex(env.home, env.workspace);
      try {
        await holder.init();
        await holder.request('thread/resume', {
          threadId: t1,
          cwd: env.workspace,
          model: 'fake-model',
          sandbox: 'read-only',
          approvalPolicy: 'untrusted',
          approvalsReviewer: 'user',
          serviceTier: 'default',
          config: { model_reasoning_effort: 'high' },
        });

        const before = threadsRecord(env, 'acc-main', { channelId: 'team-1' });
        const job2 = makeJob(env, { text: '第二问', history: [['第一问', reply1]] });
        const r2 = await runRound(env, job2, { service, planMode: 'from-service' });
        expect(r2.out.text).toMatch(/^假回复/);
        // 先试了 resume（被拒 active writer），然后回退 ①：新临时会话
        expect(requestsOf(r2.wire, 'thread/resume')[0].params.threadId).toBe(t1);
        const starts = requestsOf(r2.wire, 'thread/start');
        expect(starts).toHaveLength(1);
        expect(starts[0].params.ephemeral).toBe(true);
        expect(starts[0].params.threadId).toBeUndefined();
        // ① 带完整历史（第一问/回复1/第二问）
        const b2 = bodyText(r2.requests[r2.requests.length - 1]?.body);
        expect(b2).toContain('第一问');
        expect(b2).toContain(reply1);
        expect(b2).toContain('第二问');
        // 映射一点没动
        expect(threadsRecord(env, 'acc-main', { channelId: 'team-1' })).toEqual(before);
      } finally {
        await holder.close();
      }

      // 下一轮：Codex 放开了 → 续接原线程；主锚点仍是「第一问」→ 补注入第二问/回复2（漏的那段）
      const reply2 = '第二轮走临时方式的回复';
      const job3 = makeJob(env, {
        text: '第三问',
        history: [
          ['第一问', reply1],
          ['第二问', reply2],
        ],
      });
      const r3 = await runRound(env, job3, { service, planMode: 'from-service' });
      expect(r3.out.text).toMatch(/^假回复/);
      const resumes = requestsOf(r3.wire, 'thread/resume');
      expect(resumes).toHaveLength(1);
      expect(resumes[0].params.threadId).toBe(t1);
      const inj = requestsOf(r3.wire, 'thread/inject_items');
      expect(inj).toHaveLength(1);
      expect(inj[0].params.items).toEqual([
        { type: 'message', role: 'user', content: [{ type: 'input_text', text: '第二问' }] },
        { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: reply2 }] },
      ]);
      expect(requestsOf(r3.wire, 'turn/start')[0].params.input[0].text).toBe('第三问');
      const rec = threadsRecord(env, 'acc-main', { channelId: 'team-1' });
      expect(rec).toMatchObject({ threadId: t1, fingerprint: codexHistoryFingerprint('user', '第三问'), named: true });
      void threads;
    },
    180000
  );

  it(
    '同键同时两轮：第二轮走 ①（ephemeral:true），两轮都成功，映射只有第一轮的会话',
    async () => {
      const env = makeEnv();
      const { service } = await buildService(env, 'team');

      let firstRequest = true;
      replyFn = (_body, n) => {
        if (firstRequest) {
          firstRequest = false;
          return { text: `慢回复${n}`, delayMs: 2500 };
        }
        return `快回复${n}`;
      };

      const jobA = makeJob(env, { text: '并发A' });
      const jobB = makeJob(env, { text: '并发B', runId: 'run-2' });
      const a = runRound(env, jobA, { service, planMode: 'from-service' });
      // runRound 进到第一个 await 前已经把 env.seq 加一；A 的日志就是 wire-<当前 seq>
      const logA = join(env.root, `wire-${env.seq}.log`);
      // 等 A 的留档路径真的开始（拿到并发守卫、spawn 了 app-server 并发出 thread/start）
      await waitFor(() => readWire(logA).some((e) => e.method === 'thread/start'));
      // 再等 A 的 turn/start 发出去（此时 A 一定还在跑、并发守卫没放）
      await waitFor(() => readWire(logA).some((e) => e.method === 'turn/start'));
      const b = await runRound(env, jobB, { service, planMode: 'from-service' });
      const outA = await a;
      expect(outA.out.text).toMatch(/^慢回复/);
      expect(b.out.text).toMatch(/^快回复/);

      const startA = requestsOf(outA.wire, 'thread/start')[0].params;
      expect(startA.ephemeral).toBe(false);
      expect(requestsOf(outA.wire, 'thread/resume')).toHaveLength(0);

      expect(requestsOf(b.wire, 'thread/start')).toHaveLength(1);
      expect(requestsOf(b.wire, 'thread/start')[0].params.ephemeral).toBe(true);
      expect(requestsOf(b.wire, 'thread/resume')).toHaveLength(0);
      expect(requestsOf(b.wire, 'thread/name/set')).toHaveLength(0);
      expect(requestsOf(b.wire, 'thread/inject_items')).toHaveLength(0);

      // 映射只有 A 建的会话
      const rec = threadsRecord(env, 'acc-main', { channelId: 'team-1' });
      expect(rec).toMatchObject({
        threadId: requestsOf(outA.wire, 'thread/name/set')[0].params.threadId,
        fingerprint: codexHistoryFingerprint('user', '并发A'),
        named: true,
      });
      void jobB;
    },
    120000
  );

  it(
    '迭代：映射读失败/写失败只降级 ①，绝不让这轮回答失败',
    async () => {
      const env = makeEnv();
      const { service, threads } = await buildService(env, 'team');

      // 读失败 → 这轮走 ①
      const brokenReadPlan = {
        ...(await service.planFor(makeJob(env, { text: 'x' }))),
        read: async () => ({ ok: false as const }),
        acquire: () => () => {},
      };
      const r1 = await runRound(env, makeJob(env, { text: '读失败问', history: [['旧问', '旧答']] }), {
        planMode: 'explicit',
        plan: brokenReadPlan,
      });
      expect(r1.out.text).toMatch(/^假回复/);
      expect(requestsOf(r1.wire, 'thread/start')[0].params.ephemeral).toBe(true);
      expect(requestsOf(r1.wire, 'thread/resume')).toHaveLength(0);
      const b1 = bodyText(r1.requests[r1.requests.length - 1]?.body);
      expect(b1).toContain('旧问');
      expect(b1).toContain('旧答');
      expect(b1).toContain('读失败问');

      // 读抛错 → 也走 ①
      const throwingPlan = { ...brokenReadPlan, read: async () => { throw new Error('boom'); } };
      const r2 = await runRound(env, makeJob(env, { text: '读抛错问' }), {
        planMode: 'explicit',
        plan: throwingPlan,
      });
      expect(r2.out.text).toMatch(/^假回复/);
      expect(requestsOf(r2.wire, 'thread/start')[0].params.ephemeral).toBe(true);
      expect(requestsOf(r2.wire, 'thread/resume')).toHaveLength(0);

      // 写失败（每次都抛）→ 仍走留档会话并照常回答
      const badThreads = {
        read: async () => ({ ok: true as const, record: null }),
        write: async () => {
          throw new Error('disk full');
        },
      };
      const svcBadWrite = createCodexHistoryService({
        settings: { get: async () => 'team' },
        threads: badThreads,
        context: async () => ({ ok: true, context: { accountId: 'acc-main', baseName: '研发一队' } }),
      });
      const r3 = await runRound(
        env,
        makeJob(env, { text: '写失败问', history: [['旧问3', '旧答3']] }),
        { service: svcBadWrite, planMode: 'from-service' }
      );
      expect(r3.out.text).toMatch(/^假回复/);
      expect(requestsOf(r3.wire, 'thread/start')).toHaveLength(1);
      expect(requestsOf(r3.wire, 'thread/start')[0].params.ephemeral).toBe(false);
      const inj3 = requestsOf(r3.wire, 'thread/inject_items');
      expect(inj3).toHaveLength(1);
      expect(inj3[0].params.items).toHaveLength(2);
      // 原来的映射档没被动过（本来就没有）
      expect(readThreadsFile(env)).toBeNull();
      void threads;
    },
    120000
  );

  it(
    '权限/工具与 ① 逐项相同（沙盒、审批、MCP、额外目录、模型、思考强度）；续接时重新带上新设置，不沿用旧会话',
    async () => {
      const env = makeEnv();
      const prepared = {
        args: [],
        allowedTools: ['mcp__tellurion_test__read'],
        codexServers: { tellurion_test: { command: process.execPath, args: [env.mcp], env: {} } },
      };
      const checked: string[] = [];
      const cfgOver = {
        workspaceCheck: async (p: string) => {
          checked.push(p);
          return { ok: true as const, path: realpathSync(p) };
        },
      };
      const jobBase = makeJob(env, { history: [] as Array<[string, string]> });

      // ①（临时）
      const rTemp = await runRound(env, { ...jobBase, workspaceExtraDirs: [env.extra] } as any, {
        planMode: 'none',
        prepareRun: async () => prepared,
        cfgOver,
      });
      const startTemp = requestsOf(rTemp.wire, 'thread/start')[0].params;
      const checkedTemp = [...checked];
      checked.length = 0;

      // 留档（新建）
      const { service } = await buildService(env, 'team');
      const rKeep = await runRound(env, { ...jobBase, workspaceExtraDirs: [env.extra] } as any, {
        service,
        planMode: 'from-service',
        prepareRun: async () => prepared,
        cfgOver,
      });
      const startKeep = requestsOf(rKeep.wire, 'thread/start')[0].params;
      const checkedKeep = [...checked];
      checked.length = 0;
      expect(startTemp.ephemeral).toBe(true);
      expect(startKeep.ephemeral).toBe(false);
      // ① 与留档新建：沙盒/审批/MCP/模型/思考强度/服务层级/工作目录 全一样；额外目录都经过同一套校验
      for (const key of [
        'sandbox',
        'approvalPolicy',
        'approvalsReviewer',
        'model',
        'serviceTier',
        'cwd',
        'config',
      ] as const) {
        expect(startKeep[key]).toEqual(startTemp[key]);
      }
      expect(startTemp.config['mcp_servers.tellurion_test']).toEqual({
        command: process.execPath,
        args: [env.mcp],
        env: {},
        enabled: true,
        enabled_tools: ['read'],
      });
      expect(startTemp.cwd).toBe(realpathSync(env.workspace));
      const uniqSorted = (list: string[]) => [...new Set(list.map((p) => realpathSync(p)))].sort();
      const wantChecked = [env.workspace, env.extra].map((p) => realpathSync(p)).sort();
      expect(uniqSorted(checkedTemp)).toEqual(wantChecked);
      expect(uniqSorted(checkedKeep)).toEqual(wantChecked);
      // 额外目录和主目录一样被 workspaceCheck 校验
      expect(checkedTemp.some((p) => realpathSync(p) === realpathSync(env.extra))).toBe(true);

      // 续接：换模型/思考强度/加额外目录 → thread/resume 重新带上，不沿用旧会话里存的
      const nextJob = {
        ...jobBase,
        text: '第二问',
        history: [['第一问', rKeep.out.text]] as Array<[string, string]>,
        model: 'fake-model',
        effort: 'low',
        workspaceExtraDirs: [env.extra],
      };
      const rResume = await runRound(env, nextJob as any, {
        service,
        planMode: 'from-service',
        prepareRun: async () => prepared,
        cfgOver,
      });
      const resume = requestsOf(rResume.wire, 'thread/resume')[0].params;
      for (const key of ['sandbox', 'approvalPolicy', 'approvalsReviewer', 'model', 'serviceTier', 'cwd'] as const) {
        expect(resume[key]).toEqual(startKeep[key]);
      }
      expect(resume.config['skills.include_instructions']).toBe(false);
      expect(resume.config.model_reasoning_effort).toBe('low');
      expect(resume.config['mcp_servers.tellurion_test']).toEqual(startKeep.config['mcp_servers.tellurion_test']);
      expect(resume.config['mcp_servers.user_tool.enabled']).toBe(false);
      expect(resume.developerInstructions).toBe(startKeep.developerInstructions);
      expect(requestsOf(rResume.wire, 'turn/start')[0].params.effort).toBe('low');
      expect(uniqSorted(checked)).toEqual(wantChecked);
    },
    180000
  );

  it(
    '普通聊天留档：规则放 developerInstructions；MCP 工具经 -c 传给 app-server 并保持启用；续接重新带权限',
    async () => {
      const env = makeEnv();
      const { service } = await buildService(env, 'team', { partnerName: '小克' });
      const prepared = {
        args: [
          '-c',
          `mcp_servers.loop.command=${JSON.stringify(process.execPath.replace(/\\/g, '/'))}`,
          '-c',
          `mcp_servers.loop.args=[${JSON.stringify(env.mcp.replace(/\\/g, '/'))}]`,
        ],
      };
      const job = makeJob(env, {
        text: '聊天第一问',
        history: [],
        channelId: 'direct-1',
        teamChannel: false,
        runId: 'run-chat',
        workspaceDir: undefined,
      });
      delete (job as any).workspaceDir;
      const r1 = await runRound(env, job, {
        service,
        planMode: 'from-service',
        prepareRun: async () => prepared,
      });
      expect(r1.out.text).toMatch(/^假回复/);
      const start = requestsOf(r1.wire, 'thread/start')[0].params;
      expect(start.ephemeral).toBe(false);
      expect(start.sandbox).toBe('read-only');
      expect(start.approvalPolicy).toBe('untrusted');
      expect(start.approvalsReviewer).toBe('user');
      expect(start.model).toBe('fake-model');
      expect(start.config.model_reasoning_effort).toBe('high');
      expect(start.config['skills.include_instructions']).toBe(false);
      // 自己的 MCP 没被关掉；用户自己的 MCP 被关掉
      expect(start.config['mcp_servers.loop.enabled']).not.toBe(false);
      expect(start.config['mcp_servers.user_tool.enabled']).toBe(false);
      expect(typeof start.developerInstructions).toBe('string');
      expect(start.developerInstructions.length).toBeGreaterThan(0);
      // app-server 启动参数里带着普通聊天的 -c 工具注入
      const argv = argvOf(r1.wire);
      expect(argv).toContain('app-server');
      expect(argv.join(' ')).toContain('mcp_servers.loop.command=');
      expect(argv.join(' ')).toContain('mcp_servers.loop.args=');
      // 私聊命名用伙伴显示名
      expect(requestsOf(r1.wire, 'thread/name/set')[0].params.name).toBe('小克');

      // 第二轮：续接（同一个键 direct-1），MCP 配置再次带上、思考强度改成 low 也重新带
      const job2 = makeJob(env, {
        text: '聊天第二问',
        history: [['聊天第一问', r1.out.text]],
        channelId: 'direct-1',
        teamChannel: false,
        runId: 'run-chat',
        effort: 'low',
      });
      delete (job2 as any).workspaceDir;
      const r2 = await runRound(env, job2, {
        service,
        planMode: 'from-service',
        prepareRun: async () => prepared,
      });
      expect(requestsOf(r2.wire, 'thread/start')).toHaveLength(0);
      const resume = requestsOf(r2.wire, 'thread/resume')[0].params;
      expect(resume.sandbox).toBe('read-only');
      expect(resume.approvalPolicy).toBe('untrusted');
      expect(resume.approvalsReviewer).toBe('user');
      expect(resume.model).toBe('fake-model');
      expect(resume.config.model_reasoning_effort).toBe('low');
      expect(resume.config['mcp_servers.loop.enabled']).not.toBe(false);
      expect(resume.config['mcp_servers.user_tool.enabled']).toBe(false);
      expect(resume.developerInstructions).toBe(start.developerInstructions);
      const argv2 = argvOf(r2.wire);
      expect(argv2.join(' ')).toContain('mcp_servers.loop.command=');
      expect(requestsOf(r2.wire, 'thread/inject_items')).toHaveLength(0);
      expect(requestsOf(r2.wire, 'thread/name/set')).toHaveLength(0);
    },
    120000
  );

  it(
    '按停（含超时/进程被杀等价状态）后会话留着，下轮能续；turn 未开始就被打断也不破坏映射',
    async () => {
      const env = makeEnv();
      const { service } = await buildService(env, 'team');

      // 第一轮正常完成，建好会话
      const r1 = await runRound(env, makeJob(env, { text: '起点' }), { service, planMode: 'from-service' });
      const t1 = threadsRecord(env, 'acc-main', { channelId: 'team-1' })!.threadId;

      // 第二轮：模型回复很慢，用户按停（AbortSignal）
      replyFn = (_body, n) => ({ text: `慢${n}`, delayMs: 4000 });
      const controller = new AbortController();
      const slowJob = makeJob(env, { text: '被按停的问题', history: [['起点', r1.out.text]] });
      const p = runRound(env, slowJob, { service, planMode: 'from-service', signal: controller.signal });
      const logIndex = env.seq; // runRound 同步包完 seq 才进 await
      // 等 turn/start 已经发出（turn/start 响应后映射已写下本轮 user 主锚点）
      await waitFor(() => readWire(join(env.root, `wire-${logIndex}.log`)).some((e) => e.method === 'turn/start'));
      await new Promise((r) => setTimeout(r, 600));
      controller.abort();
      await expect(p).rejects.toThrow(/ABORTED/);
      // 会话记录还在（threadId 不退、不删），且已指向本轮提问（= 进程此时被硬杀也会留下的状态）
      const afterAbort = threadsRecord(env, 'acc-main', { channelId: 'team-1' });
      expect(afterAbort).not.toBeNull();
      expect(afterAbort!.threadId).toBe(t1);
      expect(afterAbort!.fingerprint).toBe(codexHistoryFingerprint('user', '被按停的问题'));

      // 第三轮：恢复正常，续接同一个会话
      replyFn = (_body, n) => `假回复${n}`;
      const r3 = await runRound(
        env,
        makeJob(env, {
          text: '继续问',
          history: [
            ['起点', r1.out.text],
            ['被按停的问题', '（被按停）'],
          ],
        }),
        { service, planMode: 'from-service' }
      );
      expect(r3.out.text).toMatch(/^假回复/);
      const resume3 = requestsOf(r3.wire, 'thread/resume');
      expect(resume3).toHaveLength(1);
      expect(resume3[0].params.threadId).toBe(t1);
      // 主锚点是被按停的问题 → 跳过它和它的占位回答 → 不重复注入；直接问继续问
      expect(requestsOf(r3.wire, 'thread/inject_items')).toHaveLength(0);
      expect(requestsOf(r3.wire, 'turn/start')[0].params.input[0].text).toBe('继续问');
      expect(threadsRecord(env, 'acc-main', { channelId: 'team-1' })).toMatchObject({
        threadId: t1,
        fingerprint: codexHistoryFingerprint('user', '继续问'),
      });

      // 第四轮：turn 还没开始就被打断（例如建会话/注入途中进程被杀或超时）。
      // 用很慢的假回复 + 在 thread/resume 发出前 abort 来模拟；映射不应被弄坏，下一轮照样能续。
      replyFn = (_body, n) => ({ text: `慢${n}`, delayMs: 4000 });
      const controller2 = new AbortController();
      const p2 = runRound(
        env,
        makeJob(env, {
          text: '被超时的问题',
          history: [
            ['起点', r1.out.text],
            ['继续问', r3.out.text],
          ],
        }),
        { service, planMode: 'from-service', signal: controller2.signal }
      );
      const logIndex2 = env.seq;
      await waitFor(() => readWire(join(env.root, `wire-${logIndex2}.log`)).some((e) => e.method === 'thread/resume'));
      controller2.abort();
      await expect(p2).rejects.toThrow(/ABORTED/);
      const afterAbort2 = threadsRecord(env, 'acc-main', { channelId: 'team-1' });
      expect(afterAbort2).not.toBeNull();
      expect(afterAbort2!.threadId).toBe(t1);
      // 锚点要么还是上一轮完成的「继续问」，要么已经前进到「被超时的问题」；两者下一轮都能续
      expect([codexHistoryFingerprint('user', '继续问'), codexHistoryFingerprint('user', '被超时的问题')]).toContain(
        afterAbort2!.fingerprint
      );

      // 第五轮：恢复正常，仍然续接同一个会话
      replyFn = (_body, n) => `假回复${n}`;
      const r5 = await runRound(
        env,
        makeJob(env, {
          text: '超时后继续',
          history: [
            ['起点', r1.out.text],
            ['继续问', r3.out.text],
            ['被超时的问题', '（超时）'],
          ],
        }),
        { service, planMode: 'from-service' }
      );
      expect(r5.out.text).toMatch(/^假回复/);
      expect(requestsOf(r5.wire, 'thread/resume')).toHaveLength(1);
      expect(requestsOf(r5.wire, 'thread/resume')[0].params.threadId).toBe(t1);
      expect(requestsOf(r5.wire, 'turn/start')[0].params.input[0].text).toBe('超时后继续');
      expect(threadsRecord(env, 'acc-main', { channelId: 'team-1' })).toMatchObject({
        threadId: t1,
        fingerprint: codexHistoryFingerprint('user', '超时后继续'),
      });
    },
    180000
  );
});

describe.skipIf(HAS_CODEX)('S415 Codex 留档集成（跳过：本机没有 codex.exe）', () => {
  it('无 codex.exe', () => {
    expect(HAS_CODEX).toBe(false);
  });
});
