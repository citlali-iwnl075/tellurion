// @vitest-environment node
/**
 * S148 + 1b: dispatch.mjs 有 workspaceDir 的 job 分支。
 *
 * 用一个内存版 request／subscribe 驱动 startDispatch，锁住：
 *  - 有 workspaceDir：cfg 拿到主进程的 workspaceCheck／approve／workspaceResolve／fileEdits／prepareRun（A.7）；
 *    Claude 走 stream-json runner（workspaceClaudeArgs + prepareRun 追加的 --mcp-config），
 *    cwd 是复查回来的 workfolder，没有临时目录，文件夹不动；文件夹不见 → provider.workspaceMissing；
 *    缺 workspaceCheck 钩子 → provider.workspaceInvalid（不回退临时目录）；
 *  - 没有 workspaceDir：cfg 与以前的组合完全一样（prepareRun 照派），workspaceCheck／approve 不注入也不调用；
 *  - codex 带 workspaceDir 走独立 app-server，启动失败不降级到 exec；
 *  - 1b 4.2：hooks.sendToRun 对进行中的 Claude workspace run 注入第二行 user，结果并进同一次回答；
 *  - 1b A.8：interrupted 时把已收到的 assistant 文字带进更新（text）。
 */
import * as fsp from 'node:fs/promises';
import { existsSync, realpathSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { startDispatch } from '../../protocol/dispatch.mjs';
import { workspaceClaudeArgs } from '../../protocol/providers.mjs';
import { validateWorkspaceDir, type DirGuard } from '../src/main/workspace';

const CLAUDE_ARGS = [
  '-p',
  '--output-format',
  'stream-json',
  '--verbose',
  '--tools',
  '',
  '--strict-mcp-config',
  '--disable-slash-commands',
  '--no-session-persistence',
  '--setting-sources',
  'project,local',
];
const PLAIN_INSTRUCTION = '请只用文字回复本轮消息，不运行命令、不访问文件、不调用工具。';

const GUARD: DirGuard = { platform: 'win32', home: 'Z:\\tellurion-test-home' };
function isDir(p: string): boolean {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
}
function realCheck(dir: string) {
  return validateWorkspaceDir(dir, GUARD, realpathSync, isDir);
}

const tempDirs: string[] = [];
async function makeTemp(prefix: string): Promise<string> {
  const dir = await fsp.mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}
afterEach(async () => {
  while (tempDirs.length) await fsp.rm(tempDirs.pop()!, { recursive: true, force: true }).catch(() => {});
});

type FakeMode = 'ok' | 'midturn' | 'hang' | 'hang-plain' | 'ratelimit' | 'ratelimit-blocked' | 'text-limit' | 'text-limit-null' | 'fail-plain';

/** Records argv / cwd / stdin for chat runs; quota probes (`app-server`) exit immediately. */
function fakeCli(outPath: string, mode: FakeMode = 'ok'): string {
  return `import { writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
const out = ${JSON.stringify(outPath)};
const mode = ${JSON.stringify(mode)};
const argv = process.argv.slice(2);
if (argv[0] === 'app-server') process.exit(0);
const assistant = (text) => JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text }] } }) + '\\n';
const result = (text) => JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: text, usage: { input_tokens: 1, output_tokens: 2, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } }) + '\\n';
if (argv.includes('--input-format')) {
  const rl = createInterface({ input: process.stdin });
  let got = 0;
  rl.on('line', (line) => {
    let msg;
    try { msg = JSON.parse(line); } catch { return; }
    if (!msg || (msg.type !== 'user' && msg.event !== 'user')) return;
    got++;
    const content = typeof msg.message.content === 'string' ? msg.message.content : '';
    if (got === 1) writeFileSync(out, JSON.stringify({ argv, cwd: process.cwd(), input: content }));
    else writeFileSync(out + '.second', content);
    if (mode === 'hang') {
      if (got === 1) process.stdout.write(assistant('已做'));
      return;
    }
    if (mode === 'hang-plain') return;
    if (mode === 'ratelimit') {
      const ev = (h5, d7) => JSON.stringify({ type: 'rate_limit_event', rate_limit_info: { status: 'allowed', unifiedWindows: { five_hour: { utilization: h5, resetsAt: 4000000000 }, seven_day: { utilization: d7, resetsAt: 4000000001 } } } }) + '\\n';
      process.stdout.write(ev(0.1, 0.1));
      process.stdout.write('{bad json\\n');
      process.stdout.write(JSON.stringify({ type: 'rate_limit_event', rate_limit_info: null }) + '\\n');
      process.stdout.write(ev(0.46, 0.2));
    }
    if (mode === 'ratelimit-blocked') {
      process.stdout.write(JSON.stringify({ type: 'rate_limit_event', rate_limit_info: { status: 'allowed', overageStatus: 'rejected', unifiedWindows: { five_hour: { utilization: 1, status: 'rejected', resetsAt: 4000000000 }, seven_day: { utilization: 0.3, status: 'allowed', resetsAt: 4000000001 } } } }) + '\\n');
      process.stdout.write(JSON.stringify({ type: 'result', subtype: 'success', is_error: true, result: 'usage limit' }) + '\\n');
      return;
    }
    if (mode === 'text-limit' || mode === 'text-limit-null' || mode === 'fail-plain') {
      const msg = mode === 'text-limit' ? "You've hit your usage limit · resets at 2099-01-01T00:00:00Z"
        : mode === 'text-limit-null' ? 'Claude AI usage limit reached. Please try again later.'
        : 'upstream exploded unexpectedly';
      process.stdout.write(JSON.stringify({ type: 'result', subtype: 'error_during_execution', is_error: true, result: msg }) + '\\n');
      return;
    }
    if (mode === 'midturn' && got === 1) { process.stdout.write(assistant('先做一半')); return; }
    const text = mode === 'midturn' ? '两段都做了' : 'ok';
    process.stdout.write(assistant(text));
    process.stdout.write(result(text));
  });
} else {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  writeFileSync(out, JSON.stringify({ argv, cwd: process.cwd(), input: Buffer.concat(chunks).toString('utf8') }));
  if (mode === 'hang-plain') {
    await new Promise(() => {});
  } else if (mode === 'ratelimit' || mode === 'ratelimit-blocked') {
    const rate = JSON.stringify({ type: 'rate_limit_event', rate_limit_info: {
      unifiedWindows: { five_hour: { utilization: 0.48, resetsAt: 4000000000 } }, private: 'omit'
    } });
    process.stdout.write(assistant('private') + rate.slice(0, 12));
    process.stdout.write(rate.slice(12) + '\\r\\ninvalid\\n');
    process.stdout.write(JSON.stringify({ type: 'rate_limit_event', rate_limit_info: {} }) + '\\n');
    if (mode === 'ratelimit-blocked') process.exitCode = 1;
    else process.stdout.write(result('你好').trimEnd());
  } else if (argv[0] === 'exec') {
    process.stdout.write(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'ok' } }) + '\\n');
    process.stdout.write(JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 1, output_tokens: 2 } }) + '\\n');
  } else {
    process.stdout.write(JSON.stringify({ result: 'ok', usage: { input_tokens: 1, output_tokens: 2, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } }));
  }
}
`;
}

interface Capture {
  argv: string[];
  cwd: string;
  input: string;
}

interface Harness {
  root: string;
  profile: string;
  script: string;
  capturePath: string;
}

async function makeHarness(mode: FakeMode = 'ok'): Promise<Harness> {
  const root = await makeTemp('tellurion-dispatch-ws-');
  const profile = join(root, 'profile');
  await fsp.mkdir(profile, { recursive: true });
  const capturePath = join(root, 'capture.json');
  const script = join(root, 'fake-cli.mjs');
  await fsp.writeFile(script, fakeCli(capturePath, mode), 'utf8');
  return { root, profile, script, capturePath };
}

async function readCapture(path: string): Promise<Capture> {
  return JSON.parse(await fsp.readFile(path, 'utf8')) as Capture;
}

function startHarness(
  job: Record<string, unknown>,
  providers: Record<string, unknown>,
  profile: string,
  hooks?: Record<string, unknown>,
  control?: (job: unknown, signal: AbortSignal) => unknown
) {
  const updates: Array<Record<string, any>> = [];
  const quotaCalls: Array<{ method?: string; body: any }> = [];
  let claimed = false;
  let listener: ((e: any) => void) | null = null;
  const request = vi.fn(async (path: string, method?: string, body?: any) => {
    if (path === '/v1/internal/claim' && method === 'POST') {
      if (!claimed) {
        claimed = true;
        return job;
      }
      return null;
    }
    if (path === '/v1/internal/runs/' + job.runId && method === 'POST') {
      updates.push(body);
      return {};
    }
    if (path === '/v1/internal/quota') {
      quotaCalls.push({ method, body });
      return {};
    }
    if (path === '/v1/partners') return { items: [] };
    return {};
  });
  const stream = {
    readyState: 1,
    addEventListener: vi.fn(),
    close: vi.fn(() => {
      stream.readyState = 2;
    }),
  };
  const stop = startDispatch(
    request as any,
    (_after: number, onEvent: (e: any) => void) => {
      listener = onEvent;
      return stream as any;
    },
    profile,
    providers,
    0,
    control,
    undefined,
    hooks
  );
  return { updates, request, stream, stop, emit: (e: any) => listener?.(e), quotaCalls };
}

async function waitFor(pred: () => boolean, ms = 8000): Promise<void> {
  const start = Date.now();
  while (!pred()) {
    if (Date.now() - start > ms) throw new Error('timeout waiting for dispatch update');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

const terminal = (u: Record<string, any>) => u.phase === 'completed' || u.phase === 'failed' || u.phase === 'interrupted';

function baseJob(extra: Record<string, unknown> = {}) {
  return { runId: 'run-1', requestId: 'req-1', partnerId: 'claude', channelId: 'chan-1', text: 'hello', history: [], ...extra };
}

describe('dispatch.mjs S148 + 1b workspace branch', () => {
  it.each([
    ['Bash', 'partial', 'allow', 'revision.partial'],
    ['Bash', 'blocked', 'deny', 'revision.blocked'],
    ['Write', 'partial', 'deny', 'revision.blocked'],
    ['Write', 'saved', 'allow', 'revision.saved'],
    ['Write', 'error', 'deny', 'revision.blocked'],
  ])('reports a bounded safe step for %s when the checkpoint returns %s', async (tool, outcome, expected, key) => {
    const h = await makeHarness();
    const ws = join(h.root, 'team folder');
    await fsp.mkdir(ws);
    const input = tool === 'Bash' ? { command: 'echo private-command' } : { file_path: 'private.docx', content: 'body' };
    await fsp.writeFile(h.script, `
      import { createInterface } from 'node:readline';
      const send = x => console.log(JSON.stringify(x));
      const answers = [];
      const ask = () => send({ type: 'control_request', request_id: 'req-' + answers.length,
        request: { subtype: 'can_use_tool', tool_name: ${JSON.stringify(tool)}, input: ${JSON.stringify(input)} } });
      for await (const line of createInterface({ input: process.stdin })) {
        const msg = JSON.parse(line);
        if (msg.type === 'user') ask();
        if (msg.type === 'control_response') {
          answers.push(msg.response.response.behavior);
          if (answers.length === 1) ask();
          else {
            send({ type: 'result', subtype: 'success', is_error: false, result: answers.join(','),
              usage: {input_tokens: 1, output_tokens: 2} });
            break;
          }
        }
      }
    `);
    const checkpoint = vi.fn(async (_input: unknown) => {
      if (outcome === 'error') throw Error('private exception');
      return outcome;
    });
    const approve = vi.fn(async () => 'allowed' as const);
    const onCommandEnd = vi.fn();
    const hh = startHarness(baseJob({ workspaceDir: ws }), {
      claude: { path: h.script }, workspaceCheck: realCheck, approve, onCommandEnd,
      workspaceResolve: (cwd: string, raw: string) => ({ ok: true, abs: join(cwd, raw), rel: raw }), checkpoint,
    }, h.profile);
    try {
      await waitFor(() => hh.updates.some(terminal));
    } finally {
      hh.stop();
    }
    const last = hh.updates.find(terminal)!;
    expect(last.phase).toBe('completed');
    expect(last.text).toBe(expected + ',' + expected);
    if (tool === 'Bash') expect(approve).toHaveBeenCalledWith(expect.objectContaining({
      runId: 'run-1', command: 'echo private-command', cwd: realpathSync(ws),
      scope: { root: ws, partnerId: 'claude', channelId: 'chan-1' },
    }));
    expect(onCommandEnd).toHaveBeenCalledWith('run-1');
    expect(last.steps).toEqual(['provider.request', key, 'provider.reply']);
    expect(checkpoint).toHaveBeenCalledTimes(2);
    expect(checkpoint).toHaveBeenCalledWith(expect.objectContaining({
      runId: 'run-1', channelId: 'chan-1', cwd: realpathSync(ws), filePolicy: 'ask',
      targets: tool === 'Bash' ? null : [expect.objectContaining({ rel: 'private.docx' })],
      signal: expect.any(AbortSignal),
    }));
  });

  it('claude workspace job: hooks reach providers (A.7 prepareRun too) and cwd is the folder', async () => {
    const h = await makeHarness();
    const ws = join(h.root, 'team folder');
    await fsp.mkdir(ws, { recursive: true });
    await fsp.writeFile(join(ws, 'note.txt'), 'keep\n', 'utf8');
    const real = realpathSync(ws);

    const workspaceCheck = vi.fn(realCheck);
    const approve = vi.fn();
    const workspaceResolve = vi.fn();
    const fileEdits = { record: vi.fn(), check: vi.fn() };
    const mcpConfig = join(real, 'tellurion-mcp.json');
    const prepareRun = vi.fn(async (_id: string, _cwd: string) => ({ args: ['--mcp-config', mcpConfig] }));
    const hh = startHarness(
      baseJob({ workspaceDir: ws }),
      { claude: { path: h.script }, workspaceCheck, approve, workspaceResolve, fileEdits, prepareRun },
      h.profile
    );
    try {
      await waitFor(() => hh.updates.some(terminal));
    } finally {
      hh.stop();
    }
    const last = [...hh.updates].reverse().find(terminal)!;
    expect(last.phase).toBe('completed');
    expect(last.text).toBe('ok');
    expect(last.steps).toEqual(['provider.request', 'provider.reply']);

    expect(workspaceCheck).toHaveBeenCalledTimes(1);
    expect(workspaceCheck).toHaveBeenCalledWith(ws);
    expect(approve).not.toHaveBeenCalled();
    expect(prepareRun).toHaveBeenCalledTimes(1);
    expect(prepareRun).toHaveBeenCalledWith('claude', real, expect.objectContaining({ partnerId: 'claude' }));

    const capture = await readCapture(h.capturePath);
    expect(realpathSync(capture.cwd)).toBe(real);
    expect(capture.argv).toEqual([...workspaceClaudeArgs(), '--mcp-config', mcpConfig]);
    expect(capture.argv[0]).toBe('-p');
    expect(capture.argv).not.toContain('--tools');
    expect(capture.input).toContain(`工作目录是：${real}`);
    expect(capture.input).not.toContain(PLAIN_INSTRUCTION);

    // No temp cwd under the profile; the user's folder is untouched.
    expect(await fsp.readdir(h.profile)).toEqual([]);
    expect(await fsp.readFile(join(ws, 'note.txt'), 'utf8')).toBe('keep\n');
    expect(await fsp.readdir(ws)).toEqual(['note.txt']);
  });

  it('missing workspace folder fails with provider.workspaceMissing and never starts the CLI or falls back to a temp cwd', async () => {
    const h = await makeHarness();
    const gone = join(h.root, 'gone');
    const workspaceCheck = vi.fn(realCheck);
    const prepareRun = vi.fn(async (_id: string, _cwd: string) => null);
    const hh = startHarness(
      baseJob({ workspaceDir: gone }),
      { claude: { path: h.script }, workspaceCheck, prepareRun },
      h.profile
    );
    try {
      await waitFor(() => hh.updates.some(terminal));
    } finally {
      hh.stop();
    }
    const last = [...hh.updates].reverse().find(terminal)!;
    expect(last.phase).toBe('failed');
    expect(last.steps).toEqual(['provider.request', 'provider.workspaceMissing']);
    expect(workspaceCheck).toHaveBeenCalledWith(gone);
    expect(prepareRun).not.toHaveBeenCalled();
    expect(existsSync(h.capturePath)).toBe(false);
    expect(await fsp.readdir(h.profile)).toEqual([]);
    expect(existsSync(gone)).toBe(false);
  });

  it('workspace job without the workspaceCheck hook fails closed with provider.workspaceInvalid (no temp fallback)', async () => {
    const h = await makeHarness();
    const ws = join(h.root, 'ws');
    await fsp.mkdir(ws, { recursive: true });
    const hh = startHarness(baseJob({ workspaceDir: ws }), { claude: { path: h.script } }, h.profile);
    try {
      await waitFor(() => hh.updates.some(terminal));
    } finally {
      hh.stop();
    }
    const last = [...hh.updates].reverse().find(terminal)!;
    expect(last.phase).toBe('failed');
    expect(last.steps).toEqual(['provider.request', 'provider.workspaceInvalid']);
    expect(existsSync(h.capturePath)).toBe(false);
    expect(await fsp.readdir(h.profile)).toEqual([]);
    expect(await fsp.readdir(ws)).toEqual([]);
  });

  it('no workspaceDir: cfg is exactly as before (prepareRun attached, workspace hooks not injected or called)', async () => {
    const h = await makeHarness();
    const workspaceCheck = vi.fn(realCheck);
    const approve = vi.fn();
    const prepareRun = vi.fn(async (_id: string, _cwd: string) => null);
    const hh = startHarness(
      baseJob(),
      { claude: { path: h.script }, workspaceCheck, approve, prepareRun },
      h.profile
    );
    try {
      await waitFor(() => hh.updates.some(terminal));
    } finally {
      hh.stop();
    }
    const last = [...hh.updates].reverse().find(terminal)!;
    expect(last.phase).toBe('completed');
    expect(last.text).toBe('ok');
    expect(workspaceCheck).not.toHaveBeenCalled();
    expect(approve).not.toHaveBeenCalled();
    expect(prepareRun).toHaveBeenCalledTimes(1);
    expect(prepareRun.mock.calls[0][0]).toBe('claude');
    const capture = await readCapture(h.capturePath);
    expect(capture.argv).toEqual(CLAUDE_ARGS);
    expect(capture.cwd.startsWith(join(h.profile, 'provider-'))).toBe(true);
    expect(capture.input.startsWith(`${PLAIN_INSTRUCTION}\n\n【团队守则】\n`)).toBe(true);
    expect(capture.input).not.toContain('工作文件夹');
    expect(capture.input.endsWith('\n[{"role":"user","content":"hello"}]')).toBe(true);
    expect(existsSync(capture.cwd)).toBe(false); // temp cwd still cleaned up
    expect(await fsp.readdir(h.profile)).toEqual([]);
  });

  it('Codex workspace validates the folder and never falls back to exec if app-server exits', async () => {
    const h = await makeHarness();
    const ws = join(h.root, 'ws');
    await fsp.mkdir(ws, { recursive: true });
    const workspaceCheck = vi.fn(realCheck);
    const hh = startHarness(
      baseJob({ partnerId: 'codex', workspaceDir: ws }),
      { codex: { path: h.script }, workspaceCheck },
      h.profile
    );
    try {
      await waitFor(() => hh.updates.some(terminal));
    } finally {
      hh.stop();
    }
    const last = [...hh.updates].reverse().find(terminal)!;
    expect(last.phase).toBe('failed');
    expect(workspaceCheck).toHaveBeenCalledWith(ws);
    expect(existsSync(h.capturePath)).toBe(false);
    expect(await fsp.readdir(ws)).toEqual([]);
  });

  it('1b 4.2: hooks.sendToRun injects a second user line into the running Claude workspace run', async () => {
    const h = await makeHarness('midturn');
    const ws = join(h.root, 'ws');
    await fsp.mkdir(ws, { recursive: true });
    const hooks: Record<string, any> = {};
    const hh = startHarness(
      baseJob({ workspaceDir: ws }),
      { claude: { path: h.script }, workspaceCheck: vi.fn(realCheck) },
      h.profile,
      hooks
    );
    try {
      expect(typeof hooks.sendToRun).toBe('function');
      expect(hooks.sendToRun('chan-1', 'claude', '还没开始')).toEqual({ injected: false });
      // wait until the workspace run registered its live session
      let injected = false;
      for (let i = 0; i < 400 && !injected; i++) {
        await new Promise((r) => setTimeout(r, 10));
        if (existsSync(h.capturePath)) {
          if (hooks.sendToRun('other-chan', 'claude', 'x').injected) throw new Error('wrong channel injected');
          if (hooks.sendToRun('chan-1', 'codex', 'x').injected) throw new Error('wrong partner injected');
          if (!hooks.sendToRun('chan-1', 'claude', '补充一句').injected) {
            await new Promise((r) => setTimeout(r, 10));
          } else {
            injected = true;
          }
        }
      }
      expect(injected).toBe(true);
      await waitFor(() => hh.updates.some(terminal));
    } finally {
      hh.stop();
    }
    const last = [...hh.updates].reverse().find(terminal)!;
    expect(last.phase).toBe('completed');
    expect(last.text).toBe('两段都做了');
    expect(await fsp.readFile(h.capturePath + '.second', 'utf8')).toBe('补充一句');
    // after the run finished the session is gone
    expect(hooks.sendToRun('chan-1', 'claude', '太迟了')).toEqual({ injected: false });
  });

  it('1b A.8: interrupted run reports the assistant text received so far', async () => {
    const h = await makeHarness('hang');
    const ws = join(h.root, 'ws');
    await fsp.mkdir(ws, { recursive: true });
    const hh = startHarness(
      baseJob({ workspaceDir: ws }),
      { claude: { path: h.script }, workspaceCheck: vi.fn(realCheck) },
      h.profile
    );
    try {
      await waitFor(() => existsSync(h.capturePath));
      // let the assistant chunk arrive before interrupting
      await new Promise((r) => setTimeout(r, 150));
      hh.emit({ activity: { runId: 'run-1', phase: 'interrupted' } });
      await waitFor(() => hh.updates.some(terminal));
    } finally {
      hh.stop();
    }
    const last = [...hh.updates].reverse().find(terminal)!;
    expect(last.phase).toBe('interrupted');
    expect(last.steps).toEqual(['provider.request', 'provider.interrupted']);
    expect(last.text).toBe('已做');
  });

  it('S177: deepseek desktop-task tool loop takes a mid-turn interjection and a late one on stop joins both answer parts', async () => {
    const h = await makeHarness();
    const hooks: Record<string, any> = {};
    const bodies: any[] = [];
    const viewTool = {
      type: 'function',
      function: { name: 'view_target', description: '查看目标窗口', parameters: { type: 'object', properties: {} } },
    };
    const leaseTools = {
      stopped: false,
      tools: () => [viewTool],
      run: async (calls: any[]) =>
        calls.map((c) => ({ role: 'tool', tool_call_id: c.id, content: JSON.stringify({ ok: true }) })),
      stop: () => {},
    };
    const control = vi.fn(() => ({ tools: leaseTools, signal: new AbortController().signal, close: vi.fn() }));
    const jsonReply = (text: string) =>
      new Response(
        JSON.stringify({
          model: 'deepseek-chat',
          choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: text } }],
          usage: { prompt_tokens: 1, completion_tokens: 1 },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url: any, init: any) => {
      bodies.push(JSON.parse(String(init.body)));
      if (bodies.length === 1) {
        expect(hooks.activePartners('chan-1')).toContain('deepseek');
        expect(hooks.sendToRun('chan-1', 'deepseek', '顺便看一下别的窗口')).toEqual({ injected: true });
        expect(hooks.sendToRun('chan-1', 'claude', 'x')).toEqual({ injected: false });
        return new Response(
          JSON.stringify({
            model: 'deepseek-chat',
            choices: [
              {
                finish_reason: 'tool_calls',
                message: {
                  role: 'assistant',
                  content: '',
                  tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'view_target', arguments: '{}' } }],
                },
              },
            ],
            usage: { prompt_tokens: 1, completion_tokens: 1 },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (bodies.length === 2) {
        expect(hooks.sendToRun('chan-1', 'deepseek', '再补一句')).toEqual({ injected: true });
        return jsonReply('第一段回答');
      }
      return jsonReply('第二段回答');
    });
    const hh = startHarness(
      baseJob({ partnerId: 'deepseek', requestId: 'desktopTask_' + 'a'.repeat(64), text: '看看窗口' }),
      { deepseek: { apiKey: 'sk-test-123456', model: 'deepseek-chat', effort: 'high' } },
      h.profile,
      hooks,
      control
    );
    try {
      await waitFor(() => hh.updates.some(terminal));
    } finally {
      hh.stop();
      fetchSpy.mockRestore();
    }
    const last = [...hh.updates].reverse().find(terminal)!;
    expect(last.phase).toBe('completed');
    expect(last.text).toBe('第一段回答\n\n第二段回答');
    expect(control).toHaveBeenCalledTimes(1);
    expect(bodies).toHaveLength(3);
    expect(bodies[1].messages.at(-1)).toEqual({ role: 'user', content: '顺便看一下别的窗口' });
    expect(bodies[1].messages.at(-2)).toMatchObject({ role: 'tool', tool_call_id: 'call_1' });
    expect(bodies[2].messages.at(-2)).toEqual({ role: 'assistant', content: '第一段回答' });
    expect(bodies[2].messages.at(-1)).toEqual({ role: 'user', content: '再补一句' });
    // after the run finished injection is refused
    expect(hooks.sendToRun('chan-1', 'deepseek', '太迟了')).toEqual({ injected: false });
    expect(hooks.activePartners('chan-1')).toEqual([]);
  });

  it('S177: codex and gemini register no active run, so an interjection is refused (falls back to the next round)', async () => {
    for (const partnerId of ['codex', 'gemini']) {
      const h = await makeHarness('hang-plain');
      const hooks: Record<string, any> = {};
      const hh = startHarness(baseJob({ partnerId, requestId: 'req-' + partnerId }), { [partnerId]: { path: h.script } }, h.profile, hooks);
      try {
        await waitFor(() => existsSync(h.capturePath));
        expect(hooks.activePartners('chan-1')).toEqual([]);
        expect(hooks.sendToRun('chan-1', partnerId, '插一句')).toEqual({ injected: false });
      } finally {
        hh.stop();
        await new Promise((r) => setTimeout(r, 60));
      }
    }
  });

  it('S160b: interrupted deepseek chat streams SSE and reports the partial text', async () => {
    const h = await makeHarness();
    const bodies: any[] = [];
    let streamController: ReadableStreamDefaultController<Uint8Array> | null = null;
    const encoder = new TextEncoder();
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url: any, init: any) => {
      bodies.push(JSON.parse(String(init.body)));
      const signal: AbortSignal = init.signal;
      const stream = new ReadableStream<Uint8Array>({
        start(ctrl) {
          streamController = ctrl;
          ctrl.enqueue(
            encoder.encode(
              `data: ${JSON.stringify({ model: 'deepseek-chat', choices: [{ delta: { role: 'assistant', content: '前半段' }, finish_reason: null }] })}\n\n`
            )
          );
          signal.addEventListener(
            'abort',
            () => {
              try {
                ctrl.error(new DOMException('Aborted', 'AbortError'));
              } catch {
                // stream already closed
              }
            },
            { once: true }
          );
        },
      });
      return new Response(stream, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
    });
    const hh = startHarness(
      baseJob({ partnerId: 'deepseek', requestId: 'req-deepseek-stream', text: '说点什么' }),
      { deepseek: { apiKey: 'sk-test-123456', model: 'deepseek-chat', effort: 'high' } },
      h.profile
    );
    try {
      await waitFor(() => streamController !== null);
      // let the provider consume the first SSE delta before interrupting
      await new Promise((r) => setTimeout(r, 60));
      hh.emit({ activity: { runId: 'run-1', phase: 'interrupted' } });
      await waitFor(() => hh.updates.some(terminal));
    } finally {
      hh.stop();
      fetchSpy.mockRestore();
    }
    const last = [...hh.updates].reverse().find(terminal)!;
    expect(last.phase).toBe('interrupted');
    expect(last.steps).toEqual(['provider.request', 'provider.interrupted']);
    expect(last.text).toBe('前半段');
    expect(bodies).toHaveLength(1);
    expect(bodies[0].stream).toBe(true);
    expect(bodies[0].stream_options).toEqual({ include_usage: true });
  });

  it.each(['ratelimit', 'ratelimit-blocked'] as const)('S268 plain chat %s forwards counters even on exit, never verbose output', async (mode) => {
    const h = await makeHarness(mode);
    const hh = startHarness(baseJob(), { claude: { path: h.script } }, h.profile);
    try {
      await waitFor(() => hh.updates.some(terminal) && hh.quotaCalls.length > 0);
      const last = hh.updates.find(terminal)!;
      if (mode === 'ratelimit') expect(last).toMatchObject({ phase: 'completed', text: '你好' });
      else expect(last.phase).toBe('failed');
      expect(JSON.stringify(hh.updates)).not.toContain('private');
      expect(hh.quotaCalls.map(c => c.body)).toEqual([{
        partnerId: 'claude', observedAt: expect.any(Number),
        items: [{ limitId: 'claude', windowMinutes: 300, usedPercent: 48, resetsAt: 4000000000000 }],
      }]);
      expect((await readCapture(h.capturePath)).argv).toEqual(CLAUDE_ARGS);
    } finally { hh.stop(); }
  });

  it('S226: claude rate_limit_event is reported once to /v1/internal/quota with the last snapshot only', async () => {
    const h = await makeHarness('ratelimit');
    const ws = join(h.root, 'rate folder');
    await fsp.mkdir(ws, { recursive: true });
    const hh = startHarness(
      baseJob({ workspaceDir: ws }),
      {
        claude: { path: h.script },
        workspaceCheck: vi.fn(realCheck),
        approve: vi.fn(),
        workspaceResolve: vi.fn(),
        fileEdits: { record: vi.fn(), check: vi.fn() },
      },
      h.profile
    );
    try {
      await waitFor(() => hh.updates.some(terminal));
    } finally {
      hh.stop();
    }
    const last = [...hh.updates].reverse().find(terminal)!;
    expect(last.phase).toBe('completed');
    expect(last.text).toBe('ok');
    expect(hh.quotaCalls).toHaveLength(1);
    expect(hh.quotaCalls[0].method).toBe('POST');
    const body = hh.quotaCalls[0].body;
    expect(body.partnerId).toBe('claude');
    expect(typeof body.observedAt).toBe('number');
    expect(Math.abs(body.observedAt - Date.now())).toBeLessThan(10_000);
    expect(body.items).toEqual([
      { limitId: 'claude', windowMinutes: 300, usedPercent: 46, resetsAt: 4000000000000 },
      { limitId: 'claude', windowMinutes: 10080, usedPercent: 20, resetsAt: 4000000001000 },
    ]);
  });
  async function runLimitMode(mode: FakeMode) {
    const h = await makeHarness(mode);
    const ws = join(h.root, 'rate folder');
    await fsp.mkdir(ws, { recursive: true });
    const hh = startHarness(
      baseJob({ workspaceDir: ws }),
      {
        claude: { path: h.script },
        workspaceCheck: vi.fn(realCheck),
        approve: vi.fn(),
        workspaceResolve: vi.fn(),
        fileEdits: { record: vi.fn(), check: vi.fn() },
      },
      h.profile
    );
    try {
      await waitFor(() => hh.updates.some(terminal));
    } finally {
      hh.stop();
    }
    return { hh, last: [...hh.updates].reverse().find(terminal)! };
  }

  it('S226b: blocked rate_limit_event puts limit.resetsAt (ms) on the failed update', async () => {
    const { last } = await runLimitMode('ratelimit-blocked');
    expect(last.phase).toBe('failed');
    expect(last.limit).toEqual({ resetsAt: 4000000000000 });
    expect(Object.keys(last).filter(k => /error|detail|result/i.test(k))).toEqual([]);
  });

  it('S226b: no blocked event → limit.resetsAt is parsed from the error text', async () => {
    const { last } = await runLimitMode('text-limit');
    expect(last.phase).toBe('failed');
    expect(last.limit).toEqual({ resetsAt: Date.parse('2099-01-01T00:00:00Z') });
    expect(last.limit).toEqual({ resetsAt: 4070908800000 });
  });

  it('S226b: usage-limit text without a parseable time sends limit.resetsAt null', async () => {
    const { last } = await runLimitMode('text-limit-null');
    expect(last.phase).toBe('failed');
    expect(last.limit).toEqual({ resetsAt: null });
  });

  it('S226b: an ordinary provider failure carries no limit field at all', async () => {
    const { last } = await runLimitMode('fail-plain');
    expect(last.phase).toBe('failed');
    expect('limit' in last).toBe(false);
  });
});
