// @vitest-environment node
/**
 * S148: 有 workspaceDir 的 job 分支骨架（第一批，只有 Claude）。
 *
 * 锁三件事：
 *  1) 没有 workspaceDir 的 job 行为逐字节不变：参数、instruction、providerInput、临时 cwd 都和以前完全一样；
 *  2) 有 workspaceDir 的 Claude run：run 前经 cfg.workspaceCheck 复查（realpath ＋ 目录 ＋ forbiddenDirReason，
 *     workspace.ts 是唯一信源），cwd 用复查回来的 realpath，不建立／不删除用户文件夹，也不派 prepareRun；
 *     复查不过（不见／不是目录／被挡／没挂检查钩子）直接失败，绝不回退临时目录；
 *  3) Codex 有工作区使用 app-server，无工作区执行 exec。Gemini 保留原路径。
 */
import * as fsp from 'node:fs/promises';
import { existsSync, realpathSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { provide, providerArgs, providerInput, type ProviderJob } from '../../protocol/providers.mjs';
import { TEAM_RULES } from '../../protocol/promptRules.mjs';
import { validateWorkspaceDir, type DirGuard } from '../src/main/workspace';

const CLAUDE_ARGS = [
  '-p',
  '--output-format',
  'json',
  '--tools',
  '',
  '--strict-mcp-config',
  '--disable-slash-commands',
  '--no-session-persistence',
  '--setting-sources',
  'project,local',
];
const CODEX_ARGS = [
  'exec',
  '--json',
  '--ephemeral',
  '--skip-git-repo-check',
  '--ignore-user-config',
  '--ignore-rules',
  '--sandbox',
  'read-only',
  '-c',
  'features.shell_tool=false',
  '-c',
  'web_search="disabled"',
  '-c',
  'service_tier="default"',
];
const GEMINI_ARGS = [
  '--input-format',
  'stream-json',
  '--output-format',
  'stream-json',
  '--disable-slash-commands',
  '--mode',
  'plan',
  '--sandbox',
  '--settings',
  '{"permissions":{"deny":["read_file(*)","write_file(*)","command(*)","read_url(*)","execute_url(*)","mcp(*)"]}}',
  '--print-timeout',
  '150s',
];
const STREAM_ARGS = [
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
];
const PLAIN_INSTRUCTION = '请只用文字回复本轮消息，不运行命令、不访问文件、不调用工具。';
const WORKSPACE_HEAD = '本轮你在团队的工作文件夹里工作，工作目录是：';

// 用真的 forbiddenDirReason：只给一个不相干的 home，临时目录就不在任何禁区里。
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

/** Offline stand-in for Claude: records argv / cwd / input; stream-json (workspace) or plain text. */
function fakeCli(outPath: string): string {
  return `import { writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
const out = ${JSON.stringify(outPath)};
const argv = process.argv.slice(2);
if (argv.includes('--input-format')) {
  const rl = createInterface({ input: process.stdin });
  let answered = false;
  rl.on('line', (line) => {
    let msg;
    try { msg = JSON.parse(line); } catch { return; }
    if (answered || !msg || msg.type !== 'user') return;
    answered = true;
    const content = typeof msg.message.content === 'string' ? msg.message.content : '';
    writeFileSync(out, JSON.stringify({ argv, cwd: process.cwd(), input: content }));
    process.stdout.write(JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'ok' }] } }) + '\\n');
    process.stdout.write(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'ok', usage: { input_tokens: 1, output_tokens: 2, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } }) + '\\n');
  });
} else {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  writeFileSync(out, JSON.stringify({ argv, cwd: process.cwd(), input: Buffer.concat(chunks).toString('utf8') }));
  if (argv[0] === 'exec') {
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

async function makeHarness(): Promise<Harness> {
  const root = await makeTemp('tellurion-provider-ws-');
  const profile = join(root, 'profile');
  await fsp.mkdir(profile, { recursive: true });
  const capturePath = join(root, 'capture.json');
  const script = join(root, 'fake-cli.mjs');
  await fsp.writeFile(script, fakeCli(capturePath), 'utf8');
  return { root, profile, script, capturePath };
}

async function readCapture(path: string): Promise<Capture> {
  return JSON.parse(await fsp.readFile(path, 'utf8')) as Capture;
}

function job(partnerId: string, extra: Record<string, unknown> = {}): ProviderJob {
  return { partnerId, history: [], text: 'hello', ...extra } as ProviderJob;
}

describe('providers.mjs S148 workspace branch skeleton', () => {
  it('locks providerArgs / providerInput byte-for-byte for jobs without workspaceDir', () => {
    expect(providerArgs('claude')).toEqual(CLAUDE_ARGS);
    expect(providerArgs('claude', 'high', 'sonnet')).toEqual([...CLAUDE_ARGS, '--effort', 'high', '--model', 'sonnet']);
    // 已定案：userSettings=true 时不加 --setting-sources（「让伙伴带上我自己的 Claude 设置」开关开）。
    const withUserSettings = providerArgs('claude', null, null, true);
    expect(withUserSettings).not.toContain('--setting-sources');
    expect(withUserSettings).toEqual(CLAUDE_ARGS.filter((x) => x !== '--setting-sources' && x !== 'project,local'));
    expect(providerArgs('claude', null, null, false)).toEqual(CLAUDE_ARGS);
    expect(providerArgs('codex')).toEqual(CODEX_ARGS);
    expect(providerArgs('gemini')).toEqual(GEMINI_ARGS);

    const input = providerInput('claude', job('claude'));
    expect(input).toBe(`${PLAIN_INSTRUCTION}\n\n${TEAM_RULES}\n[{"role":"user","content":"hello"}]`);
    expect(input).not.toContain('工作文件夹');
    expect(input).not.toContain('工作目录');

    const withHistory = providerInput('claude', {
      partnerId: 'claude',
      history: [
        ['user', 'a'],
        ['assistant', 'b'],
      ],
      text: 'hello',
      effort: 'high',
      model: 'sonnet',
    });
    expect(withHistory).toBe(
      `${PLAIN_INSTRUCTION}\n\n${TEAM_RULES}\n[{"role":"user","content":"user"},{"role":"assistant","content":"a"},{"role":"user","content":"assistant"},{"role":"assistant","content":"b"},{"role":"user","content":"hello"}]`
    );

    const summary = providerInput('claude', job('claude', { kind: 'summary' }));
    expect(summary).toBe(`${PLAIN_INSTRUCTION}\n[{"role":"user","content":"hello"}]`);
    expect(summary).not.toContain('工作文件夹');
  });

  it('claude without workspaceDir: temp cwd, old args, old instruction (unchanged)', async () => {
    const h = await makeHarness();
    const workspaceCheck = vi.fn(realCheck);
    const prepareRun = vi.fn(async (_id: string, _cwd: string) => null);
    const reply = await provide(job('claude'), { path: h.script, workspaceCheck, prepareRun }, h.profile);
    expect(reply.text).toBe('ok');
    const capture = await readCapture(h.capturePath);
    expect(capture.argv).toEqual(CLAUDE_ARGS);
    expect(capture.cwd.startsWith(join(h.profile, 'provider-'))).toBe(true);
    expect(capture.input).toBe(providerInput('claude', job('claude')));
    expect(capture.input.startsWith(PLAIN_INSTRUCTION)).toBe(true);
    expect(capture.input).not.toContain('工作文件夹');
    expect(existsSync(capture.cwd)).toBe(false);
    expect(workspaceCheck).not.toHaveBeenCalled();
    expect(prepareRun).toHaveBeenCalledTimes(1);
    expect(prepareRun.mock.calls[0][0]).toBe('claude');
    expect(String(prepareRun.mock.calls[0][1]).startsWith(join(h.profile, 'provider-'))).toBe(true);
  });

  it('disposes delivery even when the launch arguments fail validation', async () => {
    const h = await makeHarness();
    const dispose = vi.fn(async () => {});
    const prepareRun = async () => ({ args: [42] as unknown as string[], dispose });
    await expect(provide(job('claude', { workspaceDir: h.root }),
      { path: h.script, workspaceCheck: realCheck, prepareRun }, h.profile)).rejects.toThrow('BAD_PREPARE');
    expect(dispose).toHaveBeenCalledTimes(1);
  });

  it('claude with workspaceDir: validated realpath cwd, workspace instruction, no temp dir, folder untouched', async () => {
    const h = await makeHarness();
    const ws = join(h.root, 'team folder');
    await fsp.mkdir(ws, { recursive: true });
    await fsp.writeFile(join(ws, 'note.txt'), 'keep\n', 'utf8');
    const real = realpathSync(ws);

    const workspaceCheck = vi.fn(realCheck);
    const approve = vi.fn();
    const mcpConfig = join(h.profile, 'tellurion-mcp.json');
    const dispose = vi.fn(async () => {});
    const prepareRun = vi.fn(async (_id: string, _cwd: string) => ({ args: ['--mcp-config', mcpConfig], dispose }));
    const reply = await provide(
      job('claude', { workspaceDir: ws }),
      { path: h.script, workspaceCheck, approve, prepareRun },
      h.profile
    );
    expect(reply.text).toBe('ok');

    expect(workspaceCheck).toHaveBeenCalledTimes(1);
    expect(workspaceCheck).toHaveBeenCalledWith(ws); // raw claimed dir goes to the main-process check
    expect(approve).not.toHaveBeenCalled();
    expect(dispose).toHaveBeenCalledTimes(1);
    expect(prepareRun).toHaveBeenCalledTimes(1); // 1b A.7: workspace runs get our MCP + skills
    expect(prepareRun).toHaveBeenCalledWith('claude', real, expect.objectContaining({ partnerId: 'claude' }));

    const capture = await readCapture(h.capturePath);
    expect(realpathSync(capture.cwd)).toBe(real); // cwd is the canonical workspace folder
    expect(capture.argv).toEqual([...STREAM_ARGS, '--mcp-config', mcpConfig]);
    expect(capture.input).toBe(providerInput('claude', job('claude', { workspaceDir: ws })));
    expect(capture.input.startsWith(`${WORKSPACE_HEAD}${real}\n`)).toBe(true);
    expect(capture.input).toContain('你只可以在这个工作文件夹里读取、修改文件和运行命令，不要访问或修改文件夹以外的内容。');
    expect(capture.input).toContain('修改文件或运行命令可能需要用户同意；如果用户拒绝，不要重复同样的操作，改用文字说明你需要什么。');
    expect(capture.input).toContain(TEAM_RULES);
    expect(capture.input).not.toContain(PLAIN_INSTRUCTION);
    expect(capture.input.endsWith('\n[{"role":"user","content":"hello"}]')).toBe(true);

    // The user's folder is never created, modified or removed by the provider.
    expect(await fsp.readFile(join(ws, 'note.txt'), 'utf8')).toBe('keep\n');
    expect(await fsp.readdir(ws)).toEqual(['note.txt']);
    // No temp `provider-*` cwd was created under the profile.
    expect(await fsp.readdir(h.profile)).toEqual([]);
  });

  it('S346: includes only validated team grants as separate Claude arguments and leaves text-only providers alone', async () => {
    const h = await makeHarness();
    const dir = await makeTemp('tellurion-extra-');
    const extras = [join(dir,'a space'),join(dir,'数据')];
    for (const item of extras) await fsp.mkdir(item);
    const check = vi.fn(realCheck);
    const data = {workspaceDir:h.root, workspaceExtraDirs:extras};
    await provide(job('claude',data),{path:h.script,workspaceCheck:check},h.profile);
    const capture = await readCapture(h.capturePath);
    expect(capture.argv).toEqual([...STREAM_ARGS,'--add-dir',...extras]);
    expect(capture.input).toContain(JSON.stringify(extras));
    for (const item of extras) expect(check).toHaveBeenCalledWith(item);
    expect(providerInput('gemini',job('gemini',data))).not.toContain('a space');
    expect(providerInput('codex',job('codex',{...data,messages:[{role:'user',content:'simple'}]}))).not.toContain('a space');
  });

  it('S346: a changed, duplicated or missing extra grant prevents launch before any prompt is sent', async () => {
    const h = await makeHarness();
    const extra = await makeTemp('tellurion-extra-');
    const start = (dirs: unknown) => provide(job('claude',{workspaceDir:h.root,workspaceExtraDirs:dirs}),
      {path:h.script,workspaceCheck:realCheck},h.profile);
    for (const dirs of [[extra,extra],[h.root],['bad'],[1],Array(9).fill(extra)]) {
      await expect(start(dirs)).rejects.toThrow('WORKSPACE_INVALID');
    }
    await expect(start([join(extra,'gone')])).rejects.toThrow('WORKSPACE_MISSING');
    const alias = join(h.root,'alias');
    await fsp.symlink(extra,alias,process.platform==='win32'?'junction':'dir');
    await expect(start([alias])).rejects.toThrow('WORKSPACE_INVALID');
    const dispose = vi.fn(async () => {});
    await expect(provide(job('claude',{workspaceDir:h.root,workspaceExtraDirs:[extra]}),
      {path:h.script,workspaceCheck:realCheck,prepareRun:async()=>{
        await fsp.rename(extra,join(h.root,'moved'));
        return {args:[],dispose};
      }},h.profile)).rejects.toThrow('WORKSPACE_MISSING');
    expect(dispose).toHaveBeenCalledOnce();
    await expect(readCapture(h.capturePath)).rejects.toThrow();
  });

  it('uses the path returned by the check (canonical realpath) as cwd', async () => {
    const h = await makeHarness();
    const claimed = join(h.root, 'claimed');
    const real = join(h.root, 'real-target');
    await fsp.mkdir(claimed, { recursive: true });
    await fsp.mkdir(real, { recursive: true });
    const workspaceCheck = vi.fn(() => ({ ok: true as const, path: realpathSync(real) }));
    const reply = await provide(job('claude', { workspaceDir: claimed }), { path: h.script, workspaceCheck }, h.profile);
    expect(reply.text).toBe('ok');
    expect(workspaceCheck).toHaveBeenCalledWith(claimed);
    const capture = await readCapture(h.capturePath);
    expect(realpathSync(capture.cwd)).toBe(realpathSync(real));
  });

  it('fails without spawning or temp fallback when the workspace folder is gone', async () => {
    const h = await makeHarness();
    const gone = join(h.root, 'gone');
    const workspaceCheck = vi.fn(realCheck);
    await expect(
      provide(job('claude', { workspaceDir: gone }), { path: h.script, workspaceCheck }, h.profile)
    ).rejects.toThrow('WORKSPACE_MISSING');
    expect(workspaceCheck).toHaveBeenCalledWith(gone);
    expect(existsSync(h.capturePath)).toBe(false); // CLI was never started
    expect(await fsp.readdir(h.profile)).toEqual([]); // no `provider-*` temp cwd either
    expect(existsSync(gone)).toBe(false); // never mkdir'd
  });

  it('maps a non-directory workspace to WORKSPACE_MISSING', async () => {
    const h = await makeHarness();
    const file = join(h.root, 'not-a-dir.txt');
    await fsp.writeFile(file, 'x', 'utf8');
    await expect(
      provide(job('claude', { workspaceDir: file }), { path: h.script, workspaceCheck: realCheck }, h.profile)
    ).rejects.toThrow('WORKSPACE_MISSING');
    expect(existsSync(h.capturePath)).toBe(false);
    expect(await fsp.readdir(h.profile)).toEqual([]);
  });

  it('maps a forbidden folder (forbiddenDirReason) to WORKSPACE_INVALID and never spawns', async () => {
    const h = await makeHarness();
    const hidden = join(h.root, '.claude');
    await fsp.mkdir(hidden, { recursive: true });
    // home = h.root makes every dot-prefixed child a hidden folder under the user profile.
    const check = (dir: string) => validateWorkspaceDir(dir, { platform: 'win32', home: h.root }, realpathSync, isDir);
    await expect(
      provide(job('claude', { workspaceDir: hidden }), { path: h.script, workspaceCheck: check }, h.profile)
    ).rejects.toThrow('WORKSPACE_INVALID');
    expect(existsSync(h.capturePath)).toBe(false);
    expect(await fsp.readdir(h.profile)).toEqual([]);

    const unc = '\\\\server\\share\\team';
    await expect(
      provide(job('claude', { workspaceDir: unc }), { path: h.script, workspaceCheck: check }, h.profile)
    ).rejects.toThrow('WORKSPACE_INVALID');
  });

  it('fails closed when the workspaceCheck hook is missing or returns a bad result', async () => {
    const h = await makeHarness();
    const ws = join(h.root, 'ws');
    await fsp.mkdir(ws, { recursive: true });
    const badResults: unknown[] = [
      undefined,
      null,
      { ok: false, code: 'INVALID_DIR' },
      { ok: false, code: 'SYSTEM_DIR' },
      { ok: false, code: 'NOT_FOUND' },
      { ok: false, code: 'NOT_DIR' },
      { ok: true, path: 'relative\\path' },
      { ok: true, path: '' },
      { ok: true },
    ];
    for (const result of badResults) {
      const expected = (result as any)?.ok === false && ['NOT_FOUND', 'NOT_DIR'].includes((result as any).code)
        ? 'WORKSPACE_MISSING'
        : 'WORKSPACE_INVALID';
      const check = vi.fn(() => result);
      await expect(
        provide(job('claude', { workspaceDir: ws }), { path: h.script, workspaceCheck: check as any }, h.profile)
      ).rejects.toThrow(expected);
      expect(check).toHaveBeenCalledWith(ws);
    }
    await expect(provide(job('claude', { workspaceDir: ws }), { path: h.script }, h.profile)).rejects.toThrow(
      'WORKSPACE_INVALID'
    );
    expect(existsSync(h.capturePath)).toBe(false);
    expect(await fsp.readdir(h.profile)).toEqual([]);
    expect(await fsp.readdir(ws)).toEqual([]);
  });

  it('Codex uses workspace instructions only with a workspace and keeps exec for plain runs', async () => {
    const h = await makeHarness();
    const ws = join(h.root, 'ws');
    await fsp.mkdir(ws, { recursive: true });
    const workspaceCheck = vi.fn(realCheck);
    const codexJob = job('codex', { workspaceDir: null });
    const workspaceJob = job('codex', { workspaceDir: ws });
    expect(providerInput('codex', workspaceJob)).toContain(WORKSPACE_HEAD);
    await expect(provide(workspaceJob, { path: h.script }, h.profile)).rejects.toThrow('WORKSPACE_INVALID');
    expect(providerInput('codex', codexJob).startsWith(PLAIN_INSTRUCTION)).toBe(true);
    expect(providerInput('codex', codexJob)).not.toContain('工作文件夹');
    expect(providerInput('gemini', job('gemini', { workspaceDir: ws }))).not.toContain('工作文件夹');
    // codex still runs in a temp cwd with the old args and never calls the workspace check
    const reply = await provide(codexJob, { path: h.script, workspaceCheck }, h.profile);
    expect(reply.text).toBe('ok');
    expect(workspaceCheck).not.toHaveBeenCalled();
    const capture = await readCapture(h.capturePath);
    expect(capture.argv).toEqual([...CODEX_ARGS, '-']);
    expect(capture.cwd.startsWith(join(h.profile, 'provider-'))).toBe(true);
    expect(capture.input).not.toContain('工作文件夹');
    expect(existsSync(capture.cwd)).toBe(false);
  });

  it('workspace instruction keeps prompt additions (nickname / team rules) and skips only the plain sentence', () => {
    const ws = 'D:\\Teams\\研发团队';
    const input = providerInput('claude', job('claude', { workspaceDir: ws, teamChannel: true, nickname: '小克' }));
    expect(input.startsWith(`${WORKSPACE_HEAD}${ws}\n`)).toBe(true);
    expect(input).toContain(`你在这个团队里叫「小克」。\n${TEAM_RULES}`);
    expect(input).not.toContain(PLAIN_INSTRUCTION);
    expect(input.endsWith('\n[{"role":"user","content":"hello"}]')).toBe(true);
  });
});
