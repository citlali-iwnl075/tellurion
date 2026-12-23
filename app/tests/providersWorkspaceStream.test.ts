// @vitest-environment node
/**
 * 1b: Claude workspace stream-json runner (protocol/providers.mjs) offline tests.
 *
 * One fake CLI script (node:readline over stdin) answers each scenario:
 *  - control_request can_use_tool (Bash / file tools / other / MCP / Skill) → allow / deny / timeout / cancelled
 *  - auto-edit policy, path containment, #20 collision warning lines, approval summary ≤ 4096 UTF-8 bytes
 *  - result/usage/model mapping, bad JSON lines, non-zero exit, is_error, oversized line, abort
 *  - A.8 partial text (onPartial), 4.2 mid-turn user line (onReady/writeUser), A.7 auto-allowed tools
 */
import * as fsp from 'node:fs/promises';
import { resolveWorkspacePath } from '../src/main/workspace';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  approvalSummary,
  isAutoAllowedTool,
  runClaudeWorkspace,
  stripControl,
  toolOperation,
  truncateUtf8,
  workspaceClaudeArgs,
} from '../../protocol/providers.mjs';

const tempDirs: string[] = [];
afterEach(async () => {
  while (tempDirs.length) await fsp.rm(tempDirs.pop()!, { recursive: true, force: true }).catch(() => {});
});

interface FakeCli {
  dir: string;
  script: string;
  seenPath: string;
}

/** Writes a fake CLI script; `body` runs for every stdin JSON line (see `seed` comments below). */
async function makeCli(body: string, seed = ''): Promise<FakeCli> {
  const dir = await fsp.mkdtemp(join(tmpdir(), 'tellurion-stream-'));
  tempDirs.push(dir);
  const seenPath = join(dir, 'seen.json');
  const script = join(dir, 'cli.mjs');
  const src = `import { writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
const OUT = ${JSON.stringify(seenPath)};
const send = (o) => process.stdout.write((typeof o === 'string' ? o : JSON.stringify(o)) + '\\n');
const seen = { user: [], control: [] };
const save = () => writeFileSync(OUT, JSON.stringify(seen));
const rl = createInterface({ input: process.stdin });
let turn = 0;
${seed}
rl.on('line', (line) => {
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  if (msg.type === 'user') { seen.user.push(msg.message.content); turn++; save(); }
  if (msg.type === 'control_response') { seen.control.push(msg); save(); }
  ${body}
});
`;
  await fsp.writeFile(script, src, 'utf8');
  return { dir, script, seenPath };
}

async function seen(cli: FakeCli): Promise<{ user: string[]; control: any[] }> {
  return JSON.parse(await fsp.readFile(cli.seenPath, 'utf8'));
}

interface ApproveCall {
  runId: string;
  operation: string;
  summary: string;
  signal?: AbortSignal;
}

function baseCfg(cli: FakeCli, over: Record<string, unknown> = {}) {
  return {
    path: cli.script,
    approve: vi.fn(async (_req: ApproveCall) => 'allowed' as const),
    workspaceResolve: vi.fn((_cwd: string, _raw: string) => ({ ok: true as const, rel: 'doc.txt', abs: 'C:\\ws\\doc.txt' })),
    ...over,
  };
}

function baseJob(over: Record<string, unknown> = {}) {
  return { runId: 'run-1', partnerId: 'claude', channelId: 'chan-1', text: 'hi', history: [], ...over };
}

const WS = 'C:\\team\\ws';

function run(
  cli: FakeCli,
  cfg: Record<string, unknown>,
  job: Record<string, unknown> = baseJob(),
  extra: { input?: string; model?: string | null; signal?: AbortSignal; cwd?: string; delivered?: import("../../protocol/providers.mjs").PreparedRun } = {}
) {
  const args = workspaceClaudeArgs(null, null);
  return runClaudeWorkspace(
    job as any,
    cfg as any,
    extra.cwd ?? cli.dir,
    args,
    extra.input ?? '本轮指令',
    extra.model === undefined ? 'claude-haiku-4-5' : extra.model,
    extra.signal,
    undefined,
    extra.delivered
  );
}

const resultLine = (over: Record<string, unknown> = {}) => ({
  type: 'result',
  subtype: 'success',
  is_error: false,
  result: '完成',
  usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 3, cache_creation_input_tokens: 2 },
  ...over,
});

describe('1b pure helpers', () => {
  it('workspaceClaudeArgs uses the probed stdio flags and keeps effort/model handling', () => {
    expect(workspaceClaudeArgs()).toEqual([
      '-p',
      '--permission-prompt-tool',
      'stdio',
      '--input-format',
      'stream-json',
      '--output-format',
      'stream-json',
      '--verbose',
      '--strict-mcp-config',
      '--no-session-persistence',
      '--setting-sources',
      'project,local',
    ]);
    // 已定案：默认关（userSettings=false）带 --setting-sources project,local，开的时候不加。
    expect(workspaceClaudeArgs(null, null, true)).not.toContain('--setting-sources');
    expect(workspaceClaudeArgs('high', 'claude-haiku-4-5', true)).not.toContain('--setting-sources');
    expect(workspaceClaudeArgs(null, null, false)).toContain('--setting-sources');
    const a = workspaceClaudeArgs('minimal', 'claude-haiku-4-5');
    expect(a).toContain('--effort');
    expect(a[a.indexOf('--effort') + 1]).toBe('low');
    expect(a[a.indexOf('--model') + 1]).toBe('claude-haiku-4-5');
    expect(workspaceClaudeArgs('high')).toContain('high');
    for (const forbidden of ['--tools', '--permission-mode', '--permission-prompts', '--disable-slash-commands', '--allowedTools']) {
      expect(workspaceClaudeArgs()).not.toContain(forbidden);
    }
  });

  it('stripControl / truncateUtf8 keep newlines, cap UTF-8 bytes and never split a surrogate pair', () => {
    expect(stripControl('a\u0000b\u0007c\n\t\u007f\u001b')).toBe('abc\n\t');
    expect(truncateUtf8('abc', 10)).toBe('abc');
    const cjk = '汉'.repeat(10); // 30 bytes; 28 leaves room for 8 chars (24) + … (3)
    const cut = truncateUtf8(cjk, 28);
    expect(Buffer.byteLength(cut, 'utf8')).toBeLessThanOrEqual(28);
    expect(cut).toBe(`${'汉'.repeat(8)}…`);
    expect(truncateUtf8(cjk, 30)).toBe(cjk);
    const emoji = '😀'.repeat(10);
    const cutE = truncateUtf8(emoji, 17); // room 14 → 3 emoji (12) + …
    expect(Buffer.byteLength(cutE, 'utf8')).toBeLessThanOrEqual(17);
    expect(cutE).toBe('😀😀😀…');
    expect(truncateUtf8('abcdef', 2)).toBe('');
  });

  it('toolOperation / isAutoAllowedTool taxonomy', () => {
    expect(toolOperation('Bash')).toBe('command');
    for (const t of ['Write', 'Edit', 'MultiEdit', 'NotebookEdit']) expect(toolOperation(t)).toBe('file_edit');
    for (const t of ['Read', 'Glob', 'WebFetch', 'Skill', 'mcp__tellurion_knowledge__search_files']) {
      expect(toolOperation(t)).toBe('other');
    }
    expect(isAutoAllowedTool('Skill')).toBe(false);
    expect(isAutoAllowedTool('mcp__tellurion')).toBe(false);
    expect(isAutoAllowedTool('mcp__tellurion_knowledge__search_files')).toBe(false);
    expect(isAutoAllowedTool('mcp__other__x')).toBe(false);
    expect(isAutoAllowedTool('Bash')).toBe(false);
    expect(isAutoAllowedTool('Write')).toBe(false);
  });

  it('approvalSummary renders Bash / file tools / other tools and caps at 4096 UTF-8 bytes', () => {
    const bash = approvalSummary('Bash', { command: 'npm test', description: '跑测试' }, { cwd: WS });
    expect(bash).toContain('执行命令\nnpm test');
    expect(bash).toContain('说明\n跑测试');
    expect(bash).toContain('工作目录：' + WS);
    expect(bash).toContain('注：命令可能会改到团队文件夹以外的文件。');

    const write = approvalSummary('Write', { file_path: 'a.txt', content: 'hello\nworld' }, { cwd: WS, relPath: 'a.txt' });
    expect(write).toContain('**新增/覆写文件** `a.txt`（Write）');
    expect(write).toContain('11 bytes');

    const edit = approvalSummary('Edit', { file_path: 'a.txt', old_string: 'old', new_string: 'new' }, { relPath: 'a.txt' });
    expect(edit).toContain('- old');
    expect(edit).toContain('+ new');

    const multi = approvalSummary('MultiEdit', { file_path: 'a.txt', edits: [{}, {}] }, { relPath: 'a.txt' });
    expect(multi).toContain('共 2 处修改');

    const other = approvalSummary('mcp__x__y', { k: 1 }, {});
    expect(other).toContain('**使用工具 mcp__x__y**');
    expect(other).toContain('"k":1');

    const long = approvalSummary('Bash', { command: 'x'.repeat(10000) }, { cwd: WS });
    expect(Buffer.byteLength(long, 'utf8')).toBeLessThanOrEqual(4096);
    expect(long).toBe('');
    expect(approvalSummary('Bash', { command: 'ls', description: '字'.repeat(5000) })).toMatch(/^执行命令\nls\n/);
  });
});

describe('1b runClaudeWorkspace', () => {
  it('writes the user line and returns result text/usage/model', async () => {
    const cli = await makeCli(`
      if (msg.type === 'user') {
        send({ type: 'assistant', message: { content: [{ type: 'text', text: '你好' }, { type: 'tool_use', id: 't1', name: 'Read', input: {} }] } });
        save();
        send({ type: 'result', subtype: 'success', is_error: false, result: '完成', modelUsage: { 'claude-haiku-4-5': { inputTokens: 1 } },
          usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 3, cache_creation_input_tokens: 2 } });
      }
    `);
    const cfg = baseCfg(cli);
    const reply = await run(cli, cfg, baseJob());
    expect(reply.text).toBe('完成');
    expect(reply.model).toBe('claude-haiku-4-5');
    expect(reply.input).toBe(15); // input + cache_read + cache_creation
    expect(reply.output).toBe(5);
    expect(reply.cacheRead).toBe(3);
    expect((await seen(cli)).user).toEqual(['本轮指令']);
    expect(cfg.approve).not.toHaveBeenCalled();
  });

  it('result text is used when the assistant stream had no text blocks', async () => {
    const cli = await makeCli(`
      if (msg.type === 'user') send(${JSON.stringify(resultLine({ result: '只有结果行' }))});
    `);
    const reply = await run(cli, baseCfg(cli));
    expect(reply.text).toBe('只有结果行');
  });

  it('Bash control_request: approve allowed → control_response allow with original updatedInput', async () => {
    const cli = await makeCli(`
      if (msg.type === 'user' && turn === 1) {
        send({ type: 'control_request', request_id: 'req-b', request: { subtype: 'can_use_tool', tool_name: 'Bash',
          input: { command: 'dir', description: '列出文件' }, permission_suggestions: [{ type: 'addRules', destination: 'localSettings' }] } });
      }
      if (msg.type === 'control_response') {
        send({ type: 'assistant', message: { content: [{ type: 'text', text: '列完了' }] } });
        send(${JSON.stringify(resultLine({ result: '列完了' }))});
      }
    `);
    const cfg = baseCfg(cli);
    const reply = await run(cli, cfg, baseJob(), { signal: new AbortController().signal });
    expect(reply.text).toBe('列完了');
    expect(cfg.approve).toHaveBeenCalledTimes(1);
    const req = (cfg.approve as any).mock.calls[0][0] as ApproveCall;
    expect(req.runId).toBe('run-1');
    expect(req.operation).toBe('command');
    expect(req.summary).toContain('执行命令\ndir');
    expect(req.summary).toContain('工作目录：' + cli.dir);
    expect(req.summary).toContain('注：命令可能会改到团队文件夹以外的文件。');
    expect(req.signal).toBeInstanceOf(AbortSignal);
    const control = (await seen(cli)).control;
    expect(control).toHaveLength(1);
    expect(control[0]).toEqual({
      type: 'control_response',
      response: {
        subtype: 'success',
        request_id: 'req-b',
        response: { behavior: 'allow', updatedInput: { command: 'dir', description: '列出文件' } },
      },
    });
    // permission_suggestions are never echoed back (destination: localSettings must not be used)
    expect(JSON.stringify(control[0])).not.toContain('localSettings');
  });

  it('deny → behavior deny with 用户拒绝了这次操作; CLI still finishes the result', async () => {
    const cli = await makeCli(`
      if (msg.type === 'user' && turn === 1) {
        send({ type: 'control_request', request_id: 'req-d', request: { subtype: 'can_use_tool', tool_name: 'Bash', input: { command: 'rm -rf x' } } });
      }
      if (msg.type === 'control_response') {
        send({ type: 'assistant', message: { content: [{ type: 'text', text: '好的，不执行' }] } });
        send(${JSON.stringify(resultLine({ result: '好的，不执行' }))});
      }
    `);
    const cfg = baseCfg(cli, { approve: vi.fn(async () => 'denied' as const) });
    const reply = await run(cli, cfg);
    expect(reply.text).toBe('好的，不执行');
    const control = (await seen(cli)).control;
    expect(control[0].response.response).toEqual({ behavior: 'deny', message: '用户拒绝了这次操作' });
  });

  it('timeout → behavior deny with 等待回答逾时', async () => {
    const cli = await makeCli(`
      if (msg.type === 'user' && turn === 1) {
        send({ type: 'control_request', request_id: 'req-t', request: { subtype: 'can_use_tool', tool_name: 'Bash', input: { command: 'dir' } } });
      }
      if (msg.type === 'control_response') {
        send(${JSON.stringify(resultLine({ result: '逾时后的回答' }))});
      }
    `);
    const cfg = baseCfg(cli, { approve: vi.fn(async () => 'timeout' as const) });
    const reply = await run(cli, cfg);
    expect(reply.text).toBe('逾时后的回答');
    const control = (await seen(cli)).control;
    expect(control[0].response.response).toEqual({ behavior: 'deny', message: '等待回答逾时' });
  });

  it('cancelled → kills the CLI and rejects CLI_FAILED', async () => {
    const cli = await makeCli(`
      if (msg.type === 'user' && turn === 1) {
        send({ type: 'control_request', request_id: 'req-c', request: { subtype: 'can_use_tool', tool_name: 'Bash', input: { command: 'dir' } } });
      }
    `);
    const cfg = baseCfg(cli, { approve: vi.fn(async () => 'cancelled' as const) });
    await expect(run(cli, cfg)).rejects.toThrow('CLI_FAILED');
    expect((await seen(cli)).control).toEqual([]);
  });

  it('S346: extra Claude writes always show the full path and refuse a redirected path after approval', async () => {
    const extra = await fsp.realpath(await fsp.mkdtemp(join(tmpdir(),'tellurion-extra-')));
    tempDirs.push(extra);
    const file = join(extra,'文档.txt');
    const cli = await makeCli(`
      if (msg.type === 'user') {
        send({type:'control_request',request_id:'req-one',request:{subtype:'can_use_tool',tool_name:'Write',
          input:{file_path:${JSON.stringify(file)},content:'example'}}});
      }
      if (msg.type === 'control_response' && msg.response.request_id === 'req-one') {
        send({type:'control_request',request_id:'req-two',request:{subtype:'can_use_tool',tool_name:'Write',
          input:{file_path:${JSON.stringify(join(extra,'link','two.txt'))},content:'example'}}});
      } else if (msg.type === 'control_response') send(${JSON.stringify(resultLine({result:'ok'}))});
    `);
    const checkpoint = vi.fn(async () => true);
    const approve = vi.fn(async ({summary}: ApproveCall) => {
      if (summary.includes('two.txt')) await fsp.symlink(cli.dir,join(extra,'link'),process.platform==='win32'?'junction':'dir');
      return 'allowed';
    });
    await run(cli,baseCfg(cli,{workspaceResolve:resolveWorkspacePath,approve,checkpoint}),
      baseJob({filePolicy:'auto-edit',workspaceExtraDirs:[extra]}));
    expect(approve).toHaveBeenCalledTimes(2);
    expect(approve.mock.calls[0][0].summary).toContain(file);
    expect(checkpoint).toHaveBeenCalledOnce();
    expect(checkpoint).toHaveBeenCalledWith(expect.objectContaining({cwd:extra,targets:[{raw:file,rel:'文档.txt',abs:file}]}));
    expect((await seen(cli)).control.map(m=>m.response.response.behavior)).toEqual(['allow','deny']);
  });

  it('S399 consults the active member before each Claude edit in the same run', async () => {
    const cli = await makeCli(`
      const ask = id => send({ type:'control_request',request_id:id,request:{subtype:'can_use_tool',
        tool_name:'Write',input:{file_path:'a.txt',content:'new'}} });
      if (msg.type==='user' && turn===1) ask('first');
      if (msg.type==='control_response') {
        if (msg.response.request_id==='first') ask('second');
        else send(${JSON.stringify(resultLine({result:'done'}))});
      }
    `);
    const autoEdit = vi.fn().mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    const cfg = baseCfg(cli, { autoEdit });
    const reply = await run(cli, cfg, baseJob({filePolicy:'auto-edit'}));
    expect(reply.text).toBe('done');
    expect(autoEdit).toHaveBeenCalledTimes(2);
    expect(cfg.approve).toHaveBeenCalledTimes(1);
  });

  it('auto-edit: file_edit inside the workspace is allowed without a card and records the edited path', async () => {
    const cli = await makeCli(`
      if (msg.type === 'user' && turn === 1) {
        send({ type: 'control_request', request_id: 'req-w', request: { subtype: 'can_use_tool', tool_name: 'Write',
          input: { file_path: 'C:\\\\ws\\\\doc.txt', content: 'hi' } } });
      }
      if (msg.type === 'control_response') {
        send({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 't1', name: 'Write', input: { file_path: 'C:\\\\ws\\\\doc.txt' } }] } });
        send({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', is_error: false, content: 'ok' }] } });
        send(${JSON.stringify(resultLine({ result: '写好了' }))});
      }
    `);
    const fileEdits = { record: vi.fn(), check: vi.fn(async () => ({ conflicts: [] })) };
    const onWork = vi.fn();
    const cfg = baseCfg(cli, { fileEdits, onWork });
    const reply = await run(cli, cfg, baseJob({ filePolicy: 'auto-edit' }));
    expect(reply.text).toBe('写好了');
    expect(onWork.mock.calls.map(c => c[0])).toEqual([
      { type: 'file', key: 'req-w', value: 'doc.txt' },
      { type: 'end', key: 'req-w' },
    ]);
    expect(cfg.approve).not.toHaveBeenCalled();
    expect(cfg.workspaceResolve).toHaveBeenCalledWith(cli.dir, 'C:\\ws\\doc.txt');
    expect(fileEdits.check).not.toHaveBeenCalled(); // auto-edit does not show a card
    expect(fileEdits.record).toHaveBeenCalledTimes(1);
    expect(fileEdits.record).toHaveBeenCalledWith({ runId: 'run-1', paths: ['doc.txt'] });
    const control = (await seen(cli)).control;
    expect(control[0].response.response.behavior).toBe('allow');
    expect(control[0].response.response.updatedInput).toEqual({ file_path: 'C:\\ws\\doc.txt', content: 'hi' });
  });

  it('S160: a failed file-edits record batch is retried instead of dropped', async () => {
    const cli = await makeCli(`
      if (msg.type === 'user' && turn === 1) {
        send({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 't1', name: 'Write', input: { file_path: 'C:\\\\ws\\\\doc.txt' } }] } });
        send({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', is_error: false, content: 'ok' }] } });
        send(${JSON.stringify(resultLine({ result: '写好了' }))});
      }
    `);
    const record = vi.fn(async () => {
      if (record.mock.calls.length < 3) throw new Error('transient');
    });
    const fileEdits = { record, check: vi.fn(async () => ({ conflicts: [] })) };
    const cfg = baseCfg(cli, { fileEdits });
    const reply = await run(cli, cfg);
    expect(reply.text).toBe('写好了');
    await vi.waitFor(() => expect(record).toHaveBeenCalledTimes(3), { timeout: 4000 });
    expect(record).toHaveBeenNthCalledWith(1, { runId: 'run-1', paths: ['doc.txt'] });
    expect(record).toHaveBeenNthCalledWith(3, { runId: 'run-1', paths: ['doc.txt'] });
  });

  it('S160: file-edits record retries are bounded (3 attempts, then the batch is dropped)', async () => {
    const cli = await makeCli(`
      if (msg.type === 'user' && turn === 1) {
        send({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 't1', name: 'Write', input: { file_path: 'C:\\\\ws\\\\doc.txt' } }] } });
        send({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', is_error: false, content: 'ok' }] } });
        send(${JSON.stringify(resultLine({ result: '写好了' }))});
      }
    `);
    const record = vi.fn(async () => {
      throw new Error('down');
    });
    const fileEdits = { record, check: vi.fn(async () => ({ conflicts: [] })) };
    const cfg = baseCfg(cli, { fileEdits });
    const reply = await run(cli, cfg);
    expect(reply.text).toBe('写好了');
    await vi.waitFor(() => expect(record).toHaveBeenCalledTimes(3), { timeout: 4000 });
    await new Promise((r) => setTimeout(r, 500));
    expect(record).toHaveBeenCalledTimes(3);
    expect(reply.text).toBe('写好了');
  });

  it('Bash always asks even when filePolicy is auto-edit', async () => {
    const cli = await makeCli(`
      if (msg.type === 'user' && turn === 1) {
        send({ type: 'control_request', request_id: 'req-b2', request: { subtype: 'can_use_tool', tool_name: 'Bash', input: { command: 'echo hi' } } });
      }
      if (msg.type === 'control_response') send(${JSON.stringify(resultLine({ result: 'done' }))});
    `);
    const cfg = baseCfg(cli);
    await run(cli, cfg, baseJob({ filePolicy: 'auto-edit' }));
    expect(cfg.approve).toHaveBeenCalledTimes(1);
    expect((cfg.approve as any).mock.calls[0][0].operation).toBe('command');
  });

  it('file_edit outside the workspace is denied without asking (OUTSIDE_WORKSPACE_MESSAGE)', async () => {
    const cli = await makeCli(`
      if (msg.type === 'user' && turn === 1) {
        send({ type: 'control_request', request_id: 'req-o', request: { subtype: 'can_use_tool', tool_name: 'Write',
          input: { file_path: '../outside.txt', content: 'x' } } });
      }
      if (msg.type === 'control_response') send(${JSON.stringify(resultLine({ result: '不能写' }))});
    `);
    const cfg = baseCfg(cli, {
      workspaceResolve: vi.fn(() => ({ ok: false, code: 'OUTSIDE_WORKSPACE' })),
    });
    const reply = await run(cli, cfg, baseJob({ filePolicy: 'auto-edit' }));
    expect(reply.text).toBe('不能写');
    expect(cfg.approve).not.toHaveBeenCalled();
    const control = (await seen(cli)).control;
    expect(control[0].response.response).toEqual({ behavior: 'deny', message: '不能在团队工作文件夹以外修改文件' });
  });

  it('file_edit without a resolver fails closed (deny)', async () => {
    const cli = await makeCli(`
      if (msg.type === 'user' && turn === 1) {
        send({ type: 'control_request', request_id: 'req-n', request: { subtype: 'can_use_tool', tool_name: 'Edit',
          input: { file_path: 'doc.txt', old_string: 'a', new_string: 'b' } } });
      }
      if (msg.type === 'control_response') send(${JSON.stringify(resultLine({ result: 'ok' }))});
    `);
    const cfg = baseCfg(cli);
    delete (cfg as any).workspaceResolve;
    await run(cli, cfg);
    expect(cfg.approve).not.toHaveBeenCalled();
    const control = (await seen(cli)).control;
    expect(control[0].response.response.behavior).toBe('deny');
    expect(control[0].response.response.message).toBe('不能在团队工作文件夹以外修改文件');
  });

  it('file_edit card: #20 collision warnings are prepended before truncation; check failures do not block', async () => {
    const cli = await makeCli(`
      if (msg.type === 'user' && turn === 1) {
        send({ type: 'control_request', request_id: 'req-e', request: { subtype: 'can_use_tool', tool_name: 'Edit',
          input: { file_path: 'C:\\\\ws\\\\doc.txt', old_string: 'a', new_string: 'b' } } });
      }
      if (msg.type === 'control_response') send(${JSON.stringify(resultLine({ result: '改好了' }))});
    `);
    const fileEdits = {
      record: vi.fn(),
      check: vi.fn(async () => ({
        conflicts: [
          { partnerName: '小明', minutesAgo: 7 },
          { partnerId: 'codex', minutesAgo: 1.4 },
          { partnerName: '第四位', minutesAgo: 2 },
          { partnerName: '第五位', minutesAgo: 3 },
        ],
      })),
    };
    const cfg = baseCfg(cli, { fileEdits });
    const reply = await run(cli, cfg);
    expect(reply.text).toBe('改好了');
    expect(fileEdits.check).toHaveBeenCalledWith({ runId: 'run-1', paths: ['doc.txt'] });
    const req = (cfg.approve as any).mock.calls[0][0] as ApproveCall;
    expect(req.operation).toBe('file_edit');
    expect(req.summary.startsWith(
      '只看得到本频道的改档。\n注意：小明 约 7 分钟前也改过这个文件。\n注意：codex 约 1 分钟前也改过这个文件。\n注意：第四位 约 2 分钟前也改过这个文件。\n\n'
    )).toBe(true);
    expect(req.summary).not.toContain('第五位');
    expect(req.summary).toContain('**修改文件** `doc.txt`（Edit）');
  });

  it('collision check failure still shows the approval card', async () => {
    const cli = await makeCli(`
      if (msg.type === 'user' && turn === 1) {
        send({ type: 'control_request', request_id: 'req-f', request: { subtype: 'can_use_tool', tool_name: 'Edit',
          input: { file_path: 'C:\\\\ws\\\\doc.txt', old_string: 'a', new_string: 'b' } } });
      }
      if (msg.type === 'control_response') send(${JSON.stringify(resultLine({ result: 'ok' }))});
    `);
    const fileEdits = { record: vi.fn(), check: vi.fn(async () => { throw new Error('boom'); }) };
    const cfg = baseCfg(cli, { fileEdits });
    const reply = await run(cli, cfg);
    expect(reply.text).toBe('ok');
    expect(cfg.approve).toHaveBeenCalledTimes(1);
    expect((cfg.approve as any).mock.calls[0][0].summary.startsWith('注意：')).toBe(false);
  });

  it('denies ambiguous paths, wrong fields, long commands and unregistered tools before approval', async () => {
    const requests = [
      ['NotebookEdit', { notebook_path: 'a', file_path: 'b' }],
      ['NotebookEdit', { file_path: 'a' }],
      ['Write', { notebook_path: 'a' }],
      ['Edit', { file_path: 'a', notebook_path: null }],
      ['Bash', { command: '字'.repeat(2000) }],
      ['Bash', { command: 'echo\r' }],
      ['Skill', { skill: 'other' }],
      ['mcp__tellurion_knowledge__search_files_extra', {}],
      ['mcp__tellurion_knowledge__read_section', {}],
    ];
    const cli = await makeCli(`
      if (msg.type === 'user' && turn === 1) {
        ${JSON.stringify(requests)}.forEach(([tool_name,input], i) => send({
          type: 'control_request', request_id: String(i), request: { subtype: 'can_use_tool', tool_name, input }
        }));
      }
      if (seen.control.length === ${requests.length}) send(${JSON.stringify(resultLine())});
    `);
    const cfg = baseCfg(cli);
    await run(cli, cfg, baseJob({ filePolicy: 'auto-edit' }), { delivered: {
      args: [], allowedSkills: ['pdf'], allowedTools: ['mcp__tellurion_knowledge__search_files']
    } });
    expect(cfg.approve).not.toHaveBeenCalled();
    const responses = (await seen(cli)).control;
    expect(responses).toHaveLength(requests.length);
    for (const c of responses) expect(c.response.response.behavior).toBe('deny');
  });

  it('S399 rechecks the target after the asynchronous permission lookup and before a checkpoint', async () => {
    const cli = await makeCli(`
      if (msg.type === 'user' && turn === 1) send({type:'control_request',request_id:'changed',
        request:{subtype:'can_use_tool', tool_name:'Write', input:{file_path:'doc.txt',content:'hi'}}});
      if (msg.type === 'control_response') send(${JSON.stringify(resultLine())});
    `);
    const checkpoint = vi.fn(async () => true);
    const cfg = baseCfg(cli,{autoEdit:async () => true,checkpoint});
    cfg.workspaceResolve.mockReturnValueOnce({ok:true,rel:'doc.txt',abs:'old'});
    await run(cli, cfg);
    expect((await seen(cli)).control[0].response.response.behavior).toBe('deny');
    expect(checkpoint).not.toHaveBeenCalled();
  });

  it('revalidates the exact target after approval and rejects a changed path', async () => {
    const cli = await makeCli(`
      if (msg.type === 'user' && turn === 1) send({type:'control_request',request_id:'n',
        request:{subtype:'can_use_tool', tool_name:'NotebookEdit', input:{notebook_path:'n.ipynb'}}});
      if (msg.type === 'control_response') send(${JSON.stringify(resultLine())});
    `);
    const cfg = baseCfg(cli);
    cfg.workspaceResolve.mockReturnValueOnce({ ok: true, rel: 'n.ipynb', abs: 'old' });
    await run(cli, cfg);
    expect(cfg.workspaceResolve).toHaveBeenCalledTimes(2);
    expect(cfg.approve).toHaveBeenCalledTimes(1);
    expect((await seen(cli)).control[0].response.response.behavior).toBe('deny');
  });

  it('allows only delivered skills and exact MCP names without a card', async () => {
    const cli = await makeCli(`
      if (msg.type === 'user' && turn === 1) {
        send({ type: 'control_request', request_id: 'req-s', request: { subtype: 'can_use_tool', tool_name: 'Skill', input: { skill: 'pdf' } } });
        send({ type: 'control_request', request_id: 'req-m', request: { subtype: 'can_use_tool', tool_name: 'mcp__tellurion_knowledge__search_files', input: { query: 'x' } } });
      }
      if (msg.type === 'control_response' && seen.control.length >= 2) send(${JSON.stringify(resultLine({ result: '查到了' }))});
    `);
    const cfg = baseCfg(cli);
    const reply = await run(cli, cfg, baseJob(), { delivered: {
      args: [], allowedSkills: ['pdf'], allowedTools: ['mcp__tellurion_knowledge__search_files']
    } });
    expect(reply.text).toBe('查到了');
    expect(cfg.approve).not.toHaveBeenCalled();
    const control = (await seen(cli)).control;
    expect(control.map((c: any) => [c.response.request_id, c.response.response.behavior])).toEqual([
      ['req-s', 'allow'],
      ['req-m', 'allow'],
    ]);
  });

  it('whitelist: every other mcp__* tool is denied outright (never a card)', async () => {
    const cli = await makeCli(`
      if (msg.type === 'user' && turn === 1) {
        send({ type: 'control_request', request_id: 'req-o', request: { subtype: 'can_use_tool', tool_name: 'mcp__desktop_commander__execute_command', input: { command: 'dir' } } });
        send({ type: 'control_request', request_id: 'req-o2', request: { subtype: 'can_use_tool', tool_name: 'mcp__claude_ai_Canva__search', input: {} } });
      }
      if (msg.type === 'control_response' && seen.control.length >= 2) send(${JSON.stringify(resultLine({ result: '被挡了' }))});
    `);
    const cfg = baseCfg(cli);
    const reply = await run(cli, cfg);
    expect(reply.text).toBe('被挡了');
    expect(cfg.approve).not.toHaveBeenCalled();
    const control = (await seen(cli)).control;
    expect(control.map((c: any) => c.response.request_id)).toEqual(['req-o', 'req-o2']);
    for (const c of control) {
      expect(c.response.response).toEqual({ behavior: 'deny', message: '工作文件夹只允许 Tellurion 自己的 MCP 与 Skill' });
    }
  });

  it('unknown control_request subtype → error response unsupported', async () => {
    const cli = await makeCli(`
      if (msg.type === 'user' && turn === 1) {
        send({ type: 'control_request', request_id: 'req-x', request: { subtype: 'something_else' } });
      }
      if (msg.type === 'control_response') send(${JSON.stringify(resultLine({ result: 'continued' }))});
    `);
    const cfg = baseCfg(cli);
    const reply = await run(cli, cfg);
    expect(reply.text).toBe('continued');
    expect(cfg.approve).not.toHaveBeenCalled();
    const control = (await seen(cli)).control;
    expect(control[0]).toEqual({ type: 'control_response', response: { subtype: 'error', request_id: 'req-x', error: 'unsupported' } });
  });

  it('ignores bad JSON lines and non-JSON noise; is_error result → PROVIDER_FAILED; error subtype → PROVIDER_FAILED', async () => {
    const cliBad = await makeCli(`
      if (msg.type === 'user') {
        send('this is not json');
        send({ type: 'system', subtype: 'init' });
        send(${JSON.stringify(resultLine({ is_error: true, result: 'bad' }))});
      }
    `);
    await expect(run(cliBad, baseCfg(cliBad))).rejects.toThrow('PROVIDER_FAILED');
    const cliErr = await makeCli(`
      if (msg.type === 'user') send(${JSON.stringify(resultLine({ subtype: 'error_during_execution', result: 'x' }))});
    `);
    await expect(run(cliErr, baseCfg(cliErr))).rejects.toThrow('PROVIDER_FAILED');
  });

  it('non-zero exit or missing result → CLI_FAILED', async () => {
    const cliNonZero = await makeCli(`
      if (msg.type === 'user') { send('noise'); process.exitCode = 3; rl.close(); process.stdin.destroy(); }
    `);
    await expect(run(cliNonZero, baseCfg(cliNonZero))).rejects.toThrow('CLI_FAILED');
    const cliNoResult = await makeCli(`
      if (msg.type === 'user') { send({ type: 'assistant', message: { content: [{ type: 'text', text: 'half' }] } }); rl.close(); process.stdin.destroy(); }
    `);
    await expect(run(cliNoResult, baseCfg(cliNoResult))).rejects.toThrow('CLI_FAILED');
  });

  it('a single stdout line above 256 KiB fails the run (CLI_FAILED)', async () => {
    const cli = await makeCli(`
      if (msg.type === 'user') send('x'.repeat(300 * 1024));
    `);
    await expect(run(cli, baseCfg(cli))).rejects.toThrow('CLI_FAILED');
  });

  it('A.8 + 4.2: onPartial accumulates assistant text; onReady/writeUser sends a mid-turn user line; closed after result', async () => {
    const cli = await makeCli(`
      if (msg.type === 'user' && turn === 1) {
        send({ type: 'assistant', message: { content: [{ type: 'text', text: '先做' }] } });
      }
      if (msg.type === 'user' && turn === 2) {
        send({ type: 'assistant', message: { content: [{ type: 'text', text: '一半' }] } });
      }
      if (msg.type === 'user' && turn === 3) {
        send({ type: 'assistant', message: { content: [{ type: 'text', text: '收尾' }] } });
        send(${JSON.stringify(resultLine({ result: '先做一半收尾' }))});
      }
    `);
    const partials: string[] = [];
    let ready: { runId: string; writeUser: (t: string) => boolean } | null = null;
    const cfg = baseCfg(cli, {
      onPartial: (t: string) => partials.push(t),
      onReady: (s: { runId: string; writeUser: (t: string) => boolean }) => {
        ready = s;
      },
    });
    const promise = run(cli, cfg);
    // wait for the first assistant chunk then inject two mid-turn user lines
    for (let i = 0; i < 400 && partials.length < 1; i++) await new Promise((r) => setTimeout(r, 10));
    expect(ready).not.toBeNull();
    expect(ready!.runId).toBe('run-1');
    expect(ready!.writeUser('继续 A')).toBe(true);
    for (let i = 0; i < 400 && partials.length < 2; i++) await new Promise((r) => setTimeout(r, 10));
    expect(ready!.writeUser('继续 B')).toBe(true);
    const reply = await promise;
    expect(reply.text).toBe('先做一半收尾');
    expect(partials[0]).toBe('先做');
    expect(partials).toContain('先做\n一半');
    expect(partials[partials.length - 1]).toBe('先做\n一半\n收尾');
    expect(ready!.writeUser('太迟了')).toBe(false);
    expect((await seen(cli)).user).toEqual(['本轮指令', '继续 A', '继续 B']);
  });

  it('aborting the signal rejects ABORTED and kills the child', async () => {
    const cli = await makeCli(`
      if (msg.type === 'user') {
        send({ type: 'assistant', message: { content: [{ type: 'text', text: '进行中' }] } });
      }
    `);
    const partials: string[] = [];
    const ac = new AbortController();
    const cfg = baseCfg(cli, { onPartial: (t: string) => partials.push(t) });
    const promise = run(cli, cfg, baseJob(), { signal: ac.signal });
    for (let i = 0; i < 400 && partials.length < 1; i++) await new Promise((r) => setTimeout(r, 10));
    expect(partials).toEqual(['进行中']);
    ac.abort();
    await expect(promise).rejects.toThrow('ABORTED');
  });

  it('S226: rate_limit_event calls cfg.onRateLimit with rate_limit_info and ignores malformed ones', async () => {
    const info = {
      status: 'allowed',
      resetsAt: 1797602400,
      rateLimitType: 'five_hour',
      utilization: 0.46,
      unifiedWindows: {
        five_hour: { utilization: 0.46, resetsAt: 1797602400 },
        seven_day: { utilization: 0.2, resetsAt: 1797861600 },
      },
    };
    const cli = await makeCli(`
      if (msg.type === 'user') {
        send({ type: 'rate_limit_event', rate_limit_info: ${JSON.stringify(info)} });
        send({ type: 'rate_limit_event', rate_limit_info: null });
        send({ type: 'rate_limit_event' });
        send('{not json');
        send(${JSON.stringify(resultLine({ result: '收到' }))});
      }
    `);
    const onRateLimit = vi.fn();
    const reply = await run(cli, baseCfg(cli, { onRateLimit }));
    expect(reply.text).toBe('收到');
    expect(onRateLimit).toHaveBeenCalledTimes(1);
    expect(onRateLimit).toHaveBeenCalledWith(info);
  });

  it('S226: an onRateLimit hook that throws never breaks the run', async () => {
    const info = { unifiedWindows: { five_hour: { utilization: 0.1, resetsAt: 1797602400 } } };
    const cli = await makeCli(`
      if (msg.type === 'user') {
        send({ type: 'rate_limit_event', rate_limit_info: ${JSON.stringify(info)} });
        send(${JSON.stringify(resultLine({ result: '照常完成' }))});
      }
    `);
    const reply = await run(cli, baseCfg(cli, { onRateLimit: () => { throw new Error('boom'); } }));
    expect(reply.text).toBe('照常完成');
  });
});

describe('Office checkpoints on streaming workspace grants',()=>{
  async function editCli(tool='Write') {
    const input=tool==='Bash'?{command:'echo ok'}:{file_path:'test.docx',content:'body'};
    return makeCli(`
      if(msg.type==='user') send({type:'control_request', request_id:'rev', request:{
        subtype:'can_use_tool',tool_name:${JSON.stringify(tool)},input:${JSON.stringify(input)}
      }});
      if(msg.type==='control_response') send(${JSON.stringify(resultLine())});
    `);
  }
  it.each(['auto-edit','ask'])('waits for the snapshot, then resolves the same target again for %s',async policy=>{
    const cli=await editCli();
    const doc={ok:true,rel:'test.docx',abs:join(cli.dir,'test.docx')};
    let changed=false;
    const workspaceResolve=vi.fn(()=>changed?{ok:true,rel:'other.docx',abs:join(cli.dir,'other.docx')}:doc);
    const checkpoint=vi.fn(async (_input:unknown)=>{changed=true;return true;});
    const cfg=baseCfg(cli,{workspaceResolve,checkpoint});
    await run(cli,cfg,baseJob({filePolicy:policy}));
    expect(checkpoint).toHaveBeenCalledWith(expect.objectContaining({cwd:cli.dir,targets:[{
      raw:'test.docx',rel:'test.docx',abs:doc.abs,
    }]}));
    expect(cfg.approve).toHaveBeenCalledTimes(policy==='ask'?1:0);
    expect((await seen(cli)).control[0].response.response.behavior).toBe('deny');
  });

  it('does not release a write on storage errors and does not include private error text in the response',async()=>{
    const cli=await editCli('Edit');
    const checkpoint=vi.fn(async()=>{throw Error('sensitive path');});
    await run(cli,baseCfg(cli,{checkpoint}));
    const {control}=await seen(cli);
    expect(control[0].response.response.behavior).toBe('deny');
    expect(JSON.stringify(control)).not.toContain('sensitive path');
  });

  it.each(['allowed','denied'] as const)('only checkpoints approved shell commands (%s)',async result=>{
    const cli=await editCli('Bash');
    const checkpoint=vi.fn(async (_input:unknown)=>true);
    const approve=vi.fn(async()=>result);
    await run(cli,baseCfg(cli,{checkpoint,approve}),baseJob({filePolicy:'auto-edit'}));
    expect(approve).toHaveBeenCalledOnce();
    expect(checkpoint).toHaveBeenCalledTimes(result==='allowed'?1:0);
    if(result==='allowed'){
      expect(checkpoint.mock.calls[0][0]).toMatchObject({cwd:cli.dir,targets:null});
      expect(checkpoint.mock.invocationCallOrder[0]).toBeGreaterThan(approve.mock.invocationCallOrder[0]);
    }
    expect((await seen(cli)).control[0].response.response.behavior).toBe(result==='allowed'?'allow':'deny');
  });
});
