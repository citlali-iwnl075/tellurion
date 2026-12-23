// @vitest-environment node
// S388: through the real dispatch loop, a Claude run's quota report counts for the account it ran on.
import { mkdirSync, mkdtempSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { startDispatch } from '../../protocol/dispatch.mjs';
import { validateWorkspaceDir } from '../src/main/workspace';

const WORK = { CLAUDE_CONFIG_DIR: 'D:\\Tellurion\\accounts\\claude\\work' };
let root = '';
afterEach(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }));

/** Runs one workspace turn whose CLI says 46% used; returns the Claude percentages sent to the service. */
async function run(before: object | null, after: object | null) {
  root = mkdtempSync(join(tmpdir(), 's388-'));
  const ws = join(root, 'ws');
  const profile = join(root, 'profile');
  mkdirSync(ws);
  mkdirSync(profile);
  const script = join(root, 'cli.mjs');
  const at = Math.floor(Date.now() / 1000) + 3600;
  writeFileSync(script, `import { createInterface } from 'node:readline';
const say = (v) => process.stdout.write(JSON.stringify(v) + '\\n');
createInterface({ input: process.stdin }).once('line', () => setTimeout(() => {
  say({ type: 'rate_limit_event', rate_limit_info: { status: 'allowed', unifiedWindows: { five_hour: { utilization: 0.46, resetsAt: ${at} } } } });
  say({ type: 'assistant', message: { content: [{ type: 'text', text: 'ok' }] } });
  say({ type: 'result', subtype: 'success', is_error: false, result: 'ok', usage: { input_tokens: 1, output_tokens: 2, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } });
}, 150));`);
  let current = before;
  let claimed = false;
  let done = '';
  const posts: number[][] = [];
  const request = vi.fn(async (path: string, _method?: string, body?: any) => {
    if (path === '/v1/internal/claim') {
      if (claimed) return null;
      claimed = true;
      return { runId: 'r', requestId: 'q', partnerId: 'claude', channelId: 'c', text: 'hi', history: [], workspaceDir: ws };
    }
    if (path === '/v1/internal/quota' && body?.partnerId === 'claude') posts.push(body.items.map((w: any) => w.usedPercent));
    if (path === '/v1/internal/runs/r' && body?.phase !== 'running') done = body.phase;
    return path === '/v1/partners' ? { items: [] } : {};
  });
  const stop = startDispatch(request as any, () => ({ readyState: 1, addEventListener: vi.fn(), close: vi.fn() }) as any, profile, {
    claude: { path: script },
    accountEnv: async (id: string) => (id === 'claude' ? current : null),
    workspaceCheck: (dir: string) => validateWorkspaceDir(dir, { platform: 'win32', home: 'Z:\\none' }, realpathSync, (p) => statSync(p).isDirectory()),
    approve: vi.fn(),
    workspaceResolve: vi.fn(),
    fileEdits: { record: vi.fn(), check: vi.fn() },
    prepareRun: vi.fn(async () => { setTimeout(() => { current = after; }, 60); return null; }),
  } as any, 0);
  try {
    await vi.waitFor(() => expect(done).toBe('completed'), { timeout: 4000 });
    await new Promise((r) => setTimeout(r, 150));
  } finally {
    stop();
  }
  return posts;
}

it('an extra account\'s own report is shown', async () => {
  expect(await run(WORK, WORK)).toEqual([[46]]);
});

it('a run started before the switch does not put the old account back', async () => {
  expect(await run(null, WORK)).toEqual([[]]);
  rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  expect(await run(WORK, null)).toEqual([[]]);
});
