// @vitest-environment node
/**
 * S344d: the service.ts `providers.accountEnv` hook against a real accounts store, plus an
 * end-to-end dispatch run proving: selecting an account makes the partner CLI receive that
 * account's env variable (CLAUDE_CONFIG_DIR / CODEX_HOME); 系统默认 (activeId null) injects
 * nothing; switching takes effect on the very next run.
 */
import * as fsp from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { startDispatch } from '../../protocol/dispatch.mjs';
import { providerArgs } from '../../protocol/providers.mjs';
import { makeAccountEnvHook } from '../src/main/accounts/accountEnvHook';
import { createAccountsStore, type AccountsStore } from '../src/main/accounts/store';
import { accountDir } from '../src/main/accounts/paths';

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
  while (tempDirs.length) await fsp.rm(tempDirs.pop()!, { recursive: true, force: true }).catch(() => undefined);
});

async function makeStore() {
  const dir = await makeTemp('tellurion-accounts-hook-');
  const root = join(dir, 'accounts');
  const store = createAccountsStore({ userDataPath: dir, defaultRoot: root });
  return { dir, root, store };
}

describe('S344d makeAccountEnvHook', () => {
  it('returns null (no injection) while 系统默认 is selected', async () => {
    const { store } = await makeStore();
    const hook = makeAccountEnvHook(store);
    expect(await hook('claude')).toBeNull();
    expect(await hook('codex')).toBeNull();
  });

  it('returns CLAUDE_CONFIG_DIR for the selected Claude account and CODEX_HOME for the Codex one', async () => {
    const { root, store } = await makeStore();
    await store.add('claude', { id: 'work', label: '工作' });
    await store.add('codex', { id: 'gpt', label: 'GPT' });
    const hook = makeAccountEnvHook(store);

    // Added but not selected yet → still 系统默认.
    expect(await hook('claude')).toBeNull();
    expect(await hook('codex')).toBeNull();

    await store.setActive('claude', 'work');
    expect(await hook('claude')).toEqual({ CLAUDE_CONFIG_DIR: accountDir(root, 'claude', 'work') });
    expect(await hook('codex')).toBeNull();

    await store.setActive('codex', 'gpt');
    expect(await hook('codex')).toEqual({ CODEX_HOME: accountDir(root, 'codex', 'gpt') });
    expect(await hook('claude')).toEqual({ CLAUDE_CONFIG_DIR: accountDir(root, 'claude', 'work') });
  });

  it('switching back to 系统默认 returns null again', async () => {
    const { store } = await makeStore();
    await store.add('claude', { id: 'work', label: '工作' });
    await store.setActive('claude', 'work');
    const hook = makeAccountEnvHook(store);
    expect(await hook('claude')).not.toBeNull();
    await store.setActive('claude', null);
    expect(await hook('claude')).toBeNull();
  });

  it('only answers for claude / codex; other partner ids get null without touching the store', async () => {
    const activeEnv = vi.fn();
    const hook = makeAccountEnvHook({ activeEnv } as unknown as Pick<AccountsStore, 'activeEnv'>);
    expect(await hook('gemini')).toBeNull();
    expect(await hook('Claude')).toBeNull();
    expect(await hook('')).toBeNull();
    expect(activeEnv).not.toHaveBeenCalled();
  });

  it('returns null when the store reports an error (corrupt accounts.json) or throws', async () => {
    const failing = makeAccountEnvHook({
      activeEnv: async () => ({ ok: false, code: 'CORRUPT' }),
    } as unknown as Pick<AccountsStore, 'activeEnv'>);
    expect(await failing('claude')).toBeNull();

    const throwing = makeAccountEnvHook({
      activeEnv: async () => {
        throw new Error('boom');
      },
    } as unknown as Pick<AccountsStore, 'activeEnv'>);
    expect(await throwing('claude')).toBeNull();

    // Real corrupt file: never throws, just returns null (the partner runs with the default home).
    const { dir, store } = await makeStore();
    await store.read();
    await fsp.writeFile(join(dir, 'accounts.json'), '{ not json', 'utf8');
    expect(await makeAccountEnvHook(store)('claude')).toBeNull();
  });
});

function fakeCli(outPath: string): string {
  return `import { writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
const out = ${JSON.stringify(outPath)};
const env = {
  claude: Object.prototype.hasOwnProperty.call(process.env, 'CLAUDE_CONFIG_DIR') ? process.env.CLAUDE_CONFIG_DIR : null,
  codex: Object.prototype.hasOwnProperty.call(process.env, 'CODEX_HOME') ? process.env.CODEX_HOME : null,
};
writeFileSync(out, JSON.stringify({ argv: process.argv.slice(2), env }));
const assistant = (text) => JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text }] } }) + '\\n';
const result = (text) => JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: text, usage: { input_tokens: 1, output_tokens: 2, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } }) + '\\n';
if (process.argv.slice(2).includes('--input-format')) {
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
  process.stdout.write(JSON.stringify({ result: 'ok', usage: { input_tokens: 1, output_tokens: 2, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } }));
}
`;
}

interface Capture {
  argv: string[];
  env: { claude: string | null; codex: string | null };
}

async function runPartner(
  store: AccountsStore,
  partnerId: 'claude' | 'codex',
  script: string,
  profile: string,
  capturePath: string,
): Promise<Capture> {
  await fsp.rm(capturePath, { force: true });
  const job = { runId: 'run-1', requestId: 'req-1', partnerId, channelId: 'chan-1', text: 'hello', history: [] };
  let claimed = false;
  const request = vi.fn(async (path: string, method?: string) => {
    if (path === '/v1/internal/claim' && method === 'POST') {
      if (claimed) return null;
      claimed = true;
      return job;
    }
    if (path === '/v1/internal/runs/run-1' && method === 'POST') return {};
    if (path === '/v1/internal/quota') return {};
    if (path === '/v1/partners') return { items: [] };
    return {};
  });
  const stream = { readyState: 1, addEventListener: vi.fn(), close: vi.fn() };
  const providers = { [partnerId]: { path: script }, accountEnv: makeAccountEnvHook(store) };
  const stop = startDispatch(request as never, () => stream as never, profile, providers, 0);
  try {
    const start = Date.now();
    while (Date.now() - start < 8000) {
      try {
        await fsp.access(capturePath);
        break;
      } catch {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  } finally {
    stop();
  }
  return JSON.parse(await fsp.readFile(capturePath, 'utf8')) as Capture;
}

describe('S344d dispatch with the real accounts store', () => {
  it('selected claude account → CLAUDE_CONFIG_DIR injected; 系统默认 → nothing injected', async () => {
    clearAccountEnv();
    const { dir, root, store } = await makeStore();
    const profile = join(dir, 'profile');
    await fsp.mkdir(profile, { recursive: true });
    const script = join(dir, 'fake-cli.mjs');
    const capturePath = join(dir, 'capture.json');
    await fsp.writeFile(script, fakeCli(capturePath), 'utf8');

    await store.add('claude', { id: 'work', label: '工作' });

    // 系统默认 first.
    const before = await runPartner(store, 'claude', script, profile, capturePath);
    expect(before.env.claude).toBeNull();
    expect(before.env.codex).toBeNull();

    await store.setActive('claude', 'work');
    const selected = await runPartner(store, 'claude', script, profile, capturePath);
    expect(selected.env.claude).toBe(accountDir(root, 'claude', 'work'));
    expect(selected.env.codex).toBeNull();
    expect(selected.argv).toEqual(providerArgs('claude', null, null, false, true));

    // Back to 系统默认 → no injection again.
    await store.setActive('claude', null);
    const after = await runPartner(store, 'claude', script, profile, capturePath);
    expect(after.env.claude).toBeNull();
  });

  it('selected codex account → CODEX_HOME injected', async () => {
    clearAccountEnv();
    const { dir, root, store } = await makeStore();
    const profile = join(dir, 'profile');
    await fsp.mkdir(profile, { recursive: true });
    const script = join(dir, 'fake-cli.mjs');
    const capturePath = join(dir, 'capture.json');
    await fsp.writeFile(script, fakeCli(capturePath), 'utf8');

    await store.add('codex', { id: 'gpt', label: 'GPT' });
    await store.setActive('codex', 'gpt');
    const capture = await runPartner(store, 'codex', script, profile, capturePath);
    expect(capture.env.codex).toBe(accountDir(root, 'codex', 'gpt'));
    expect(capture.env.claude).toBeNull();
  });
});
