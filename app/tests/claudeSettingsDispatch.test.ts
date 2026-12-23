// @vitest-environment node
/**
 * S221: "带上我自己的 Claude 设置" switch through dispatch.mjs.
 *
 * dispatch.mjs reads `providers.claudeUserSettings()` on every run (sync boolean or promise)
 * and only for `partnerId === 'claude'` sets `cfg.claudeUserSettings = true`; providers.mjs
 * then drops `--setting-sources project,local` (both the plain CLI and the workspace
 * stream-json path). Codex stays unchanged; absent / false / throwing hooks keep the isolated
 * args; `--strict-mcp-config` and prepareRun additions are untouched.
 */
import * as fsp from 'node:fs/promises';
import { realpathSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { startDispatch } from '../../protocol/dispatch.mjs';
import { providerArgs, workspaceClaudeArgs } from '../../protocol/providers.mjs';
import { validateWorkspaceDir, type DirGuard } from '../src/main/workspace';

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

function fakeCli(outPath: string): string {
  return `import { writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
const out = ${JSON.stringify(outPath)};
const argv = process.argv.slice(2);
if (argv[0] === 'app-server') process.exit(0);
const assistant = (text) => JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text }] } }) + '\\n';
const result = (text) => JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: text, usage: { input_tokens: 1, output_tokens: 2, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } }) + '\\n';
if (argv.includes('--input-format')) {
  const rl = createInterface({ input: process.stdin });
  rl.on('line', (line) => {
    let msg;
    try { msg = JSON.parse(line); } catch { return; }
    if (!msg || (msg.type !== 'user' && msg.event !== 'user')) return;
    writeFileSync(out, JSON.stringify({ argv, cwd: process.cwd(), input: '' }));
    process.stdout.write(assistant('ok'));
    process.stdout.write(result('ok'));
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

async function makeHarness(): Promise<{ root: string; profile: string; script: string; capturePath: string }> {
  const root = await makeTemp('tellurion-claude-switch-');
  const profile = join(root, 'profile');
  await fsp.mkdir(profile, { recursive: true });
  const capturePath = join(root, 'capture.json');
  const script = join(root, 'fake-cli.mjs');
  await fsp.writeFile(script, fakeCli(capturePath), 'utf8');
  return { root, profile, script, capturePath };
}

async function readCapture(path: string): Promise<{ argv: string[]; cwd: string; input: string }> {
  return JSON.parse(await fsp.readFile(path, 'utf8')) as { argv: string[]; cwd: string; input: string };
}

function baseJob(extra: Record<string, unknown> = {}) {
  return { runId: 'run-1', requestId: 'req-1', partnerId: 'claude', channelId: 'chan-1', text: 'hello', history: [], ...extra };
}

/** Waits for the CLI to write its capture, then stops the dispatcher. */
async function runAndCapture(
  h: { root: string; profile: string; script: string; capturePath: string },
  job: Record<string, unknown>,
  providers: Record<string, unknown>,
  hooks?: Record<string, unknown>
): Promise<{ argv: string[]; cwd: string; input: string }> {
  let claimed = false;
  const request = vi.fn(async (path: string, method?: string) => {
    if (path === '/v1/internal/claim' && method === 'POST') {
      if (claimed) return null;
      claimed = true;
      return job;
    }
    if (path === '/v1/internal/runs/' + job.runId && method === 'POST') return {};
    if (path === '/v1/internal/quota') return {};
    if (path === '/v1/partners') return { items: [] };
    return {};
  });
  const stream = { readyState: 1, addEventListener: vi.fn(), close: vi.fn() };
  const stop = startDispatch(
    request as any,
    () => stream as any,
    h.profile,
    providers,
    0,
    undefined,
    undefined,
    hooks
  );
  try {
    const start = Date.now();
    while (Date.now() - start < 8000) {
      try {
        await fsp.access(h.capturePath);
        break;
      } catch {
        await new Promise((r) => setTimeout(r, 10));
      }
    }
    // Small grace period so a second invocation (if any) cannot sneak in before stop().
    await new Promise((r) => setTimeout(r, 20));
  } finally {
    stop();
  }
  expect(realCheck(h.root).ok).toBe(true);
  return readCapture(h.capturePath);
}

describe('dispatch.mjs S221 claude user-settings switch', () => {
  it('hook absent: plain Claude CLI run keeps --setting-sources project,local', async () => {
    const h = await makeHarness();
    const capture = await runAndCapture(h, baseJob(), { claude: { path: h.script } });
    expect(capture.argv).toEqual(providerArgs('claude', null, null, false, true));
    expect(capture.argv).toContain('--setting-sources');
    expect(capture.argv[capture.argv.indexOf('--setting-sources') + 1]).toBe('project,local');
    expect(capture.argv).toContain('--strict-mcp-config');
  });

  it('hook false: isolated arguments stay (default off)', async () => {
    const h = await makeHarness();
    const hook = vi.fn(() => false);
    const capture = await runAndCapture(h, baseJob(), { claude: { path: h.script }, claudeUserSettings: hook });
    expect(hook).toHaveBeenCalledTimes(1);
    expect(capture.argv).toEqual(providerArgs('claude', null, null, false, true));
    expect(capture.argv).toContain('--setting-sources');
  });

  it('hook true: plain Claude CLI run drops --setting-sources (sync and promise hooks)', async () => {
    for (const hook of [() => true, async () => true] as Array<() => boolean | Promise<boolean>>) {
      const h = await makeHarness();
      const spy = vi.fn(hook);
      const capture = await runAndCapture(h, baseJob(), { claude: { path: h.script }, claudeUserSettings: spy });
      expect(spy).toHaveBeenCalledTimes(1);
      expect(capture.argv).toEqual(providerArgs('claude', null, null, true, true));
      expect(capture.argv).not.toContain('--setting-sources');
      expect(capture.argv).not.toContain('project,local');
      // Only the setting-sources pair is gone: strict MCP isolation and the rest of the base args stay.
      expect(capture.argv).toContain('--strict-mcp-config');
      expect(capture.argv).toEqual(
        providerArgs('claude', null, null, false, true).filter((x: string) => x !== '--setting-sources' && x !== 'project,local')
      );
    }
  });

  it('a throwing hook counts as off and the run still completes with isolated args', async () => {
    const h = await makeHarness();
    const hook = vi.fn(() => {
      throw new Error('disk on fire');
    });
    const capture = await runAndCapture(h, baseJob(), { claude: { path: h.script }, claudeUserSettings: hook });
    expect(hook).toHaveBeenCalledTimes(1);
    expect(capture.argv).toEqual(providerArgs('claude', null, null, false, true));
    expect(capture.argv).toContain('--setting-sources');
  });

  it('a non-boolean hook result counts as off', async () => {
    const h = await makeHarness();
    const capture = await runAndCapture(h, baseJob(), {
      claude: { path: h.script },
      claudeUserSettings: (() => 'yes') as unknown as () => boolean,
    });
    expect(capture.argv).toEqual(providerArgs('claude', null, null, false, true));
    expect(capture.argv).toContain('--setting-sources');
  });

  it('codex is unaffected even when the hook is true', async () => {
    const h = await makeHarness();
    const hook = vi.fn(() => true);
    const capture = await runAndCapture(
      h,
      baseJob({ partnerId: 'codex', requestId: 'req-codex' }),
      { codex: { path: h.script }, claudeUserSettings: hook }
    );
    expect(hook).not.toHaveBeenCalled();
    expect(capture.argv).toEqual([...providerArgs('codex', null, null), '-']);
    expect(capture.argv).not.toContain('--setting-sources');
    expect(capture.argv[0]).toBe('exec');
  });

  it('workspace Claude run: hook true drops --setting-sources but keeps --strict-mcp-config and prepareRun args', async () => {
    const h = await makeHarness();
    const ws = join(h.root, 'team folder');
    await fsp.mkdir(ws, { recursive: true });
    const real = realpathSync(ws);
    const mcpConfig = join(real, 'tellurion-mcp.json');
    const prepareRun = vi.fn(async () => ({ args: ['--mcp-config', mcpConfig] }));
    const workspaceCheck = vi.fn(realCheck);
    const hook = vi.fn(() => true);
    const capture = await runAndCapture(
      h,
      baseJob({ workspaceDir: ws }),
      {
        claude: { path: h.script },
        workspaceCheck,
        approve: vi.fn(),
        workspaceResolve: vi.fn(),
        fileEdits: { record: vi.fn(), check: vi.fn() },
        prepareRun,
        claudeUserSettings: hook,
      }
    );
    expect(hook).toHaveBeenCalledTimes(1);
    expect(prepareRun).toHaveBeenCalledTimes(1);
    expect(realpathSync(capture.cwd)).toBe(real);
    expect(capture.argv).toEqual([...workspaceClaudeArgs(null, null, true), '--mcp-config', mcpConfig]);
    expect(capture.argv).not.toContain('--setting-sources');
    expect(capture.argv).toContain('--strict-mcp-config');
    expect(capture.argv).toContain('--mcp-config');
    // Default (off) still carries the isolated sources.
    expect(workspaceClaudeArgs(null, null, false)).toContain('--setting-sources');
  });

  it('workspace Claude run: hook absent keeps --setting-sources project,local', async () => {
    const h = await makeHarness();
    const ws = join(h.root, 'ws');
    await fsp.mkdir(ws, { recursive: true });
    const prepareRun = vi.fn(async () => null);
    const capture = await runAndCapture(
      h,
      baseJob({ workspaceDir: ws }),
      {
        claude: { path: h.script },
        workspaceCheck: vi.fn(realCheck),
        approve: vi.fn(),
        workspaceResolve: vi.fn(),
        fileEdits: { record: vi.fn(), check: vi.fn() },
        prepareRun,
      }
    );
    expect(capture.argv).toEqual([...workspaceClaudeArgs(null, null, false)]);
    expect(capture.argv).toContain('--setting-sources');
    expect(capture.argv[capture.argv.indexOf('--setting-sources') + 1]).toBe('project,local');
  });

  it('the hook is re-read on every run, so toggling takes effect without a restart', async () => {
    let enabled = false;
    const hook = vi.fn(() => enabled);
    const providers: Record<string, unknown> = { claude: { path: '' }, claudeUserSettings: hook };

    const h1 = await makeHarness();
    providers.claude = { path: h1.script };
    const first = await runAndCapture(h1, baseJob({ runId: 'run-a' }), providers);
    expect(first.argv).toContain('--setting-sources');

    enabled = true;
    const h2 = await makeHarness();
    providers.claude = { path: h2.script };
    const second = await runAndCapture(h2, baseJob({ runId: 'run-b' }), providers);
    expect(second.argv).not.toContain('--setting-sources');

    enabled = false;
    const h3 = await makeHarness();
    providers.claude = { path: h3.script };
    const third = await runAndCapture(h3, baseJob({ runId: 'run-c' }), providers);
    expect(third.argv).toContain('--setting-sources');
    expect(hook).toHaveBeenCalledTimes(3);
  });
});

describe('S307 Codex dispatch', () => {
  it.each([
    ['allowed', 'reply', 'A', true, true],
    ['disabled', 'reply', 'A', false, false],
    ['non-boolean', 'reply', 'A', 'fast', false],
    ['failure', 'reply', 'A', null, false],
    ['unscoped', 'reply', undefined, true, false],
    ['summary', 'summary', 'A', true, false],
  ] as const)('sets the ordinary service tier only for an eligible reply (%s)', async (_case,kind,teamId,choice,fast) => {
    const h = await makeHarness();
    const hook = vi.fn(async () => {
      if (choice === null) throw Error('no catalog');
      return choice;
    });
    const capture = await runAndCapture(h, baseJob({
      partnerId:'codex', model:'selected', teamId, kind, codexFast:true, serviceTier:'ultrafast',
    }), {codex:{path:h.script,model:'fallback'},codexFast:hook});
    if (teamId && kind === 'reply') expect(hook).toHaveBeenCalledWith('selected','A');
    else expect(hook).not.toHaveBeenCalled();
    expect(capture.argv.filter(a => a.startsWith('service_tier='))).toEqual(
      [fast ? 'service_tier="fast"' : 'service_tier="default"'],
    );
    expect(capture.argv.join(' ')).not.toContain('ultrafast');
  });
});
