// @vitest-environment node
/**
 * S344c: multi-account env injection.
 *
 * Part A — providers.mjs `sanitizeAccountEnv` / `spawnProvider(..., extraEnv)`:
 *   only CLAUDE_CONFIG_DIR (claude) and CODEX_HOME (codex) are accepted, values must be
 *   absolute paths; other keys, the other provider's key, relative paths, empty or
 *   non-string values are ignored. Without extraEnv the child env is unchanged.
 * Part B — dispatch.mjs `providers.accountEnv(partnerId)` hook:
 *   read on every run for claude/codex only, whitelisted before going into that run's
 *   cfg.accountEnv; absent / throwing / malformed hooks behave exactly like today.
 */
import * as fsp from 'node:fs/promises';
import { statSync } from 'node:fs';
import { realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { startDispatch } from '../../protocol/dispatch.mjs';
import { providerArgs, sanitizeAccountEnv, spawnProvider } from '../../protocol/providers.mjs';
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

const CLAUDE_DIR = 'D:\\Tellurion\\accounts\\claude\\work';
const CODEX_DIR = 'D:\\Tellurion\\accounts\\codex\\work';

const tempDirs: string[] = [];
async function makeTemp(prefix: string): Promise<string> {
  const dir = await fsp.mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

const savedEnv = {
  claude: process.env.CLAUDE_CONFIG_DIR,
  codex: process.env.CODEX_HOME,
};
function clearAccountEnv() {
  delete process.env.CLAUDE_CONFIG_DIR;
  delete process.env.CODEX_HOME;
}
afterEach(async () => {
  if (savedEnv.claude === undefined) delete process.env.CLAUDE_CONFIG_DIR;
  else process.env.CLAUDE_CONFIG_DIR = savedEnv.claude;
  if (savedEnv.codex === undefined) delete process.env.CODEX_HOME;
  else process.env.CODEX_HOME = savedEnv.codex;
  while (tempDirs.length) await fsp.rm(tempDirs.pop()!, { recursive: true, force: true }).catch(() => {});
});

function fakeCli(outPath: string): string {
  return `import { writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
const out = ${JSON.stringify(outPath)};
const argv = process.argv.slice(2);
const env = {
  claude: Object.prototype.hasOwnProperty.call(process.env, 'CLAUDE_CONFIG_DIR') ? process.env.CLAUDE_CONFIG_DIR : null,
  codex: Object.prototype.hasOwnProperty.call(process.env, 'CODEX_HOME') ? process.env.CODEX_HOME : null,
  path: process.env.PATH ?? null,
  ds: process.env.DEEPSEEK_API_KEY ?? null,
  tel: process.env.TELLURION_TEST ?? null,
};
// The quota reader starts the same program from the profile folder; only partner runs are captured.
if (!(argv[0] === 'app-server' && /[\\\\/]profile$/.test(process.cwd()))) writeFileSync(out, JSON.stringify({ argv, cwd: process.cwd(), env }));
if (argv.length === 0) process.exit(0);
if (argv[0] === 'app-server') process.exit(0);
const assistant = (text) => JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text }] } }) + '\\n';
const result = (text) => JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: text, usage: { input_tokens: 1, output_tokens: 2, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } }) + '\\n';
if (argv.includes('--input-format')) {
  const rl = createInterface({ input: process.stdin });
  let sent = false;
  rl.on('line', (line) => {
    if (sent) return;
    let msg;
    try { msg = JSON.parse(line); } catch { return; }
    if (!msg || (msg.type !== 'user' && msg.event !== 'user')) return;
    sent = true;
    process.stdout.write(assistant('ok'));
    process.stdout.write(result('ok'));
  });
} else {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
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
  env: { claude: string | null; codex: string | null; path: string | null; ds: string | null; tel: string | null };
}

async function makeHarness(): Promise<{ root: string; profile: string; script: string; capturePath: string }> {
  const root = await makeTemp('tellurion-accounts-env-');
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

function baseJob(extra: Record<string, unknown> = {}) {
  return { runId: 'run-1', requestId: 'req-1', partnerId: 'claude', channelId: 'chan-1', text: 'hello', history: [], ...extra };
}

async function runAndCapture(
  h: { root: string; profile: string; script: string; capturePath: string },
  job: Record<string, unknown>,
  providers: Record<string, unknown>,
  hooks?: Record<string, unknown>,
): Promise<Capture> {
  await fsp.rm(h.capturePath, { force: true });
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
  const stop = startDispatch(request as any, () => stream as any, h.profile, providers, 0, undefined, undefined, hooks);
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
    await new Promise((r) => setTimeout(r, 20));
  } finally {
    stop();
  }
  return readCapture(h.capturePath);
}

async function spawnCapture(h: { root: string; script: string; capturePath: string }, id: string, extraEnv?: unknown): Promise<Capture> {
  await fsp.rm(h.capturePath, { force: true });
  const child = spawnProvider(h.script, [], h.root, undefined, id, undefined, extraEnv as never);
  await new Promise<void>((resolve, reject) => {
    child.on('error', reject);
    child.on('close', () => resolve());
  });
  return readCapture(h.capturePath);
}

describe('S344c sanitizeAccountEnv (whitelist only)', () => {
  it('accepts only the provider own key with an absolute path value', () => {
    expect(sanitizeAccountEnv('claude', { CLAUDE_CONFIG_DIR: CLAUDE_DIR })).toEqual({ CLAUDE_CONFIG_DIR: CLAUDE_DIR });
    expect(sanitizeAccountEnv('codex', { CODEX_HOME: CODEX_DIR })).toEqual({ CODEX_HOME: CODEX_DIR });
  });

  it('drops the other provider key and all non-whitelisted keys', () => {
    expect(sanitizeAccountEnv('claude', { CODEX_HOME: CODEX_DIR })).toBeNull();
    expect(sanitizeAccountEnv('codex', { CLAUDE_CONFIG_DIR: CLAUDE_DIR })).toBeNull();
    expect(
      sanitizeAccountEnv('claude', { CLAUDE_CONFIG_DIR: CLAUDE_DIR, CODEX_HOME: CODEX_DIR, PATH: 'C:\\evil', DEEPSEEK_API_KEY: 'sk-x' }),
    ).toEqual({ CLAUDE_CONFIG_DIR: CLAUDE_DIR });
  });

  it('rejects unknown providers', () => {
    expect(sanitizeAccountEnv('gemini', { CLAUDE_CONFIG_DIR: CLAUDE_DIR })).toBeNull();
    expect(sanitizeAccountEnv(undefined, { CLAUDE_CONFIG_DIR: CLAUDE_DIR })).toBeNull();
    expect(sanitizeAccountEnv('CLAUDE', { CLAUDE_CONFIG_DIR: CLAUDE_DIR })).toBeNull();
  });

  it('rejects relative, empty, non-string, over-long or newline values and malformed containers', () => {
    expect(sanitizeAccountEnv('claude', { CLAUDE_CONFIG_DIR: 'relative\\dir' })).toBeNull();
    expect(sanitizeAccountEnv('claude', { CLAUDE_CONFIG_DIR: '' })).toBeNull();
    expect(sanitizeAccountEnv('claude', { CLAUDE_CONFIG_DIR: 42 })).toBeNull();
    expect(sanitizeAccountEnv('claude', { CLAUDE_CONFIG_DIR: `D:\\${'a'.repeat(1100)}` })).toBeNull();
    expect(sanitizeAccountEnv('claude', { CLAUDE_CONFIG_DIR: 'D:\\a\nb' })).toBeNull();
    expect(sanitizeAccountEnv('claude', { CLAUDE_CONFIG_DIR: 'D:\\a\0b' })).toBeNull();
    expect(sanitizeAccountEnv('claude', null)).toBeNull();
    expect(sanitizeAccountEnv('claude', undefined)).toBeNull();
    expect(sanitizeAccountEnv('claude', 'D:\\x')).toBeNull();
    expect(sanitizeAccountEnv('claude', [CLAUDE_DIR])).toBeNull();
  });
});

describe('S344c spawnProvider extraEnv', () => {
  it('injects CLAUDE_CONFIG_DIR for claude and ignores every other key', async () => {
    clearAccountEnv();
    const h = await makeHarness();
    process.env.TELLURION_TEST = 'outer';
    try {
      const capture = await spawnCapture(h, 'claude', {
        CLAUDE_CONFIG_DIR: CLAUDE_DIR,
        CODEX_HOME: CODEX_DIR,
        PATH: 'C:\\evil',
        DEEPSEEK_API_KEY: 'sk-evil',
        TELLURION_TEST: 'inner',
      });
      expect(capture.env.claude).toBe(CLAUDE_DIR);
      expect(capture.env.codex).toBeNull();
      expect(capture.env.path).toBe(process.env.PATH ?? null);
      expect(capture.env.ds).toBeNull();
      expect(capture.env.tel).toBeNull();
      expect(capture.argv).toEqual([]);
    } finally {
      delete process.env.TELLURION_TEST;
    }
  });

  it('injects CODEX_HOME for codex only', async () => {
    clearAccountEnv();
    const h = await makeHarness();
    const capture = await spawnCapture(h, 'codex', { CODEX_HOME: CODEX_DIR, CLAUDE_CONFIG_DIR: CLAUDE_DIR });
    expect(capture.env.codex).toBe(CODEX_DIR);
    expect(capture.env.claude).toBeNull();
  });

  it('without extraEnv the child env is exactly as before (inherited vars pass through)', async () => {
    clearAccountEnv();
    const h = await makeHarness();
    const plain = await spawnCapture(h, 'claude');
    expect(plain.env.claude).toBeNull();
    expect(plain.env.codex).toBeNull();

    process.env.CLAUDE_CONFIG_DIR = 'D:\\inherited';
    const inherited = await spawnCapture(h, 'claude');
    expect(inherited.env.claude).toBe('D:\\inherited');
    clearAccountEnv();
  });

  it('extraEnv overrides an inherited variable of the same name only when whitelisted', async () => {
    process.env.CLAUDE_CONFIG_DIR = 'D:\\inherited';
    process.env.CODEX_HOME = 'D:\\inherited-codex';
    const h = await makeHarness();
    const capture = await spawnCapture(h, 'claude', { CLAUDE_CONFIG_DIR: CLAUDE_DIR });
    expect(capture.env.claude).toBe(CLAUDE_DIR);
    // The inherited value is not touched because the child env starts from process.env.
    expect(capture.env.codex).toBe('D:\\inherited-codex');
  });

  it('ignores relative values, wrong provider ids and malformed extraEnv without crashing', async () => {
    clearAccountEnv();
    const h = await makeHarness();
    const cases: Array<[string, unknown]> = [
      ['claude', { CLAUDE_CONFIG_DIR: 'relative\\dir' }],
      ['codex', { CLAUDE_CONFIG_DIR: CLAUDE_DIR }],
      ['gemini', { CLAUDE_CONFIG_DIR: CLAUDE_DIR }],
      ['claude', 'D:\\evil'],
      ['claude', null],
      ['claude', [CLAUDE_DIR]],
    ];
    for (const [id, extraEnv] of cases) {
      const capture = await spawnCapture(h, id, extraEnv);
      expect(capture.env.claude, JSON.stringify(extraEnv)).toBeNull();
      expect(capture.env.codex, JSON.stringify(extraEnv)).toBeNull();
    }
    // The other provider's key in extraEnv is dropped even when the own key is present.
    const capture = await spawnCapture(h, 'claude', { CLAUDE_CONFIG_DIR: CLAUDE_DIR, CODEX_HOME: CODEX_DIR });
    expect(capture.env.claude).toBe(CLAUDE_DIR);
    expect(capture.env.codex).toBeNull();
  });
});

describe('S344c dispatch.mjs accountEnv hook', () => {
  it('hook absent: plain Claude run keeps the same argv and injects nothing', async () => {
    clearAccountEnv();
    const h = await makeHarness();
    const capture = await runAndCapture(h, baseJob(), { claude: { path: h.script } });
    expect(capture.env.claude).toBeNull();
    expect(capture.env.codex).toBeNull();
    expect(capture.argv).toEqual(providerArgs('claude', null, null, false, true));
  });

  it('claude run injects CLAUDE_CONFIG_DIR and asks the hook with "claude"', async () => {
    clearAccountEnv();
    const h = await makeHarness();
    const hook = vi.fn(async () => ({ CLAUDE_CONFIG_DIR: CLAUDE_DIR }));
    const capture = await runAndCapture(h, baseJob(), { claude: { path: h.script }, accountEnv: hook });
    expect(capture.env.claude).toBe(CLAUDE_DIR);
    expect(capture.env.codex).toBeNull();
    expect(hook).toHaveBeenCalledWith('claude');
    // Args are untouched by account switching.
    expect(capture.argv).toEqual(providerArgs('claude', null, null, false, true));
  });

  it('sync hook return value works too', async () => {
    clearAccountEnv();
    const h = await makeHarness();
    const capture = await runAndCapture(h, baseJob(), {
      claude: { path: h.script },
      accountEnv: () => ({ CLAUDE_CONFIG_DIR: CLAUDE_DIR }),
    });
    expect(capture.env.claude).toBe(CLAUDE_DIR);
  });

  it('codex run injects CODEX_HOME and the hook receives "codex"', async () => {
    clearAccountEnv();
    const h = await makeHarness();
    const hook = vi.fn(async () => ({ CODEX_HOME: CODEX_DIR }));
    const capture = await runAndCapture(h, baseJob({ partnerId: 'codex' }), {
      codex: { path: h.script },
      accountEnv: hook,
    });
    expect(capture.env.codex).toBe(CODEX_DIR);
    expect(capture.env.claude).toBeNull();
    expect(hook).toHaveBeenCalledWith('codex');
  });

  it('wrong-provider key, relative path and extra keys in the hook result are dropped', async () => {
    clearAccountEnv();
    for (const value of [
      { CODEX_HOME: CODEX_DIR },
      { CLAUDE_CONFIG_DIR: 'relative\\dir' },
      { CLAUDE_CONFIG_DIR: '' },
      'D:\\acc\\claude\\work',
      ['D:\\acc\\claude\\work'],
      { path: 'C:\\evil' },
    ]) {
      const h = await makeHarness();
      const capture = await runAndCapture(h, baseJob(), {
        claude: { path: h.script },
        accountEnv: async () => value,
      });
      expect(capture.env.claude, JSON.stringify(value)).toBeNull();
      expect(capture.env.codex, JSON.stringify(value)).toBeNull();
    }

    const h = await makeHarness();
    const capture = await runAndCapture(h, baseJob(), {
      claude: { path: h.script },
      accountEnv: async () => ({ CLAUDE_CONFIG_DIR: CLAUDE_DIR, PATH: 'C:\\evil', DEEPSEEK_API_KEY: 'sk-evil' }),
    });
    expect(capture.env.claude).toBe(CLAUDE_DIR);
    expect(capture.env.path).toBe(process.env.PATH ?? null);
    expect(capture.env.ds).toBeNull();
  });

  it('null result (系统默认) injects nothing', async () => {
    clearAccountEnv();
    const h = await makeHarness();
    const capture = await runAndCapture(h, baseJob(), {
      claude: { path: h.script },
      accountEnv: async () => null,
    });
    expect(capture.env.claude).toBeNull();
    expect(capture.env.codex).toBeNull();
  });

  it('a throwing hook is ignored and the run still completes with no injected env', async () => {
    clearAccountEnv();
    const h = await makeHarness();
    const capture = await runAndCapture(h, baseJob(), {
      claude: { path: h.script },
      accountEnv: async () => {
        throw new Error('accounts.json unreadable');
      },
    });
    expect(capture.env.claude).toBeNull();
    expect(capture.argv).toEqual(providerArgs('claude', null, null, false, true));
  });

  it('the hook is re-read on every run, so switching accounts takes effect on the next run', async () => {
    clearAccountEnv();
    let current: string | null = CLAUDE_DIR;
    const hook = vi.fn(async () => (current ? { CLAUDE_CONFIG_DIR: current } : null));
    const providers: Record<string, unknown> = { claude: { path: '' }, accountEnv: hook };

    const h1 = await makeHarness();
    providers.claude = { path: h1.script };
    const first = await runAndCapture(h1, baseJob({ runId: 'run-a' }), providers);
    expect(first.env.claude).toBe(CLAUDE_DIR);

    current = 'D:\\Tellurion\\accounts\\claude\\second';
    const h2 = await makeHarness();
    providers.claude = { path: h2.script };
    const second = await runAndCapture(h2, baseJob({ runId: 'run-b' }), providers);
    expect(second.env.claude).toBe('D:\\Tellurion\\accounts\\claude\\second');

    current = null;
    const h3 = await makeHarness();
    providers.claude = { path: h3.script };
    const third = await runAndCapture(h3, baseJob({ runId: 'run-c' }), providers);
    expect(third.env.claude).toBeNull();
  });

  it('workspace Claude run also gets CLAUDE_CONFIG_DIR', async () => {
    clearAccountEnv();
    const h = await makeHarness();
    const ws = join(h.root, 'ws');
    await fsp.mkdir(ws, { recursive: true });
    const hook = vi.fn(async () => ({ CLAUDE_CONFIG_DIR: CLAUDE_DIR }));
    const capture = await runAndCapture(
      h,
      baseJob({ workspaceDir: ws }),
      {
        claude: { path: h.script },
        workspaceCheck: vi.fn(realCheck),
        approve: vi.fn(),
        workspaceResolve: vi.fn(),
        fileEdits: { record: vi.fn(), check: vi.fn() },
        prepareRun: vi.fn(async () => null),
        accountEnv: hook,
      },
    );
    expect(capture.env.claude).toBe(CLAUDE_DIR);
    expect(capture.argv).toContain('--input-format');
  });

  it('workspace Codex run also gets CODEX_HOME', async () => {
    clearAccountEnv();
    const h = await makeHarness();
    const ws = join(h.root, 'ws');
    await fsp.mkdir(ws, { recursive: true });
    const hook = vi.fn(async () => ({ CODEX_HOME: CODEX_DIR }));
    const capture = await runAndCapture(
      h,
      baseJob({ partnerId: 'codex', workspaceDir: ws }),
      {
        codex: { path: h.script },
        workspaceCheck: vi.fn(realCheck),
        approve: vi.fn(),
        workspaceResolve: vi.fn(),
        fileEdits: { record: vi.fn(), check: vi.fn() },
        prepareRun: vi.fn(async () => null),
        accountEnv: hook,
      },
    );
    expect(capture.env.codex).toBe(CODEX_DIR);
    expect(capture.env.claude).toBeNull();
    expect(capture.argv.slice(0, 3)).toEqual(['app-server', '--listen', 'stdio://']);
  });
});
