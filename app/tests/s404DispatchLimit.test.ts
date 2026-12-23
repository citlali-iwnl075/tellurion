// @vitest-environment node
// S404: through the real dispatch loop, a run that used up an account the user has already left says so.
import { mkdirSync, mkdtempSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { startDispatch } from '../../protocol/dispatch.mjs';
import { validateWorkspaceDir } from '../src/main/workspace';

const WORK = { CLAUDE_CONFIG_DIR: 'D:\\Tellurion\\accounts\\claude\\work' };
let root = '';
afterEach(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }));

/** Runs one workspace turn whose CLI says its quota is used up; returns the limit it reported. */
async function run(before: object | null, after: object | null) {
  root = mkdtempSync(join(tmpdir(), 's404-'));
  const ws = join(root, 'ws');
  const profile = join(root, 'profile');
  mkdirSync(ws);
  mkdirSync(profile);
  const script = join(root, 'cli.mjs');
  const at = Math.floor(Date.now() / 1000) + 3600;
  writeFileSync(script, `import { createInterface } from 'node:readline';
const say = (v) => process.stdout.write(JSON.stringify(v) + '\\n');
createInterface({ input: process.stdin }).once('line', () => setTimeout(() => {
  say({ type: 'rate_limit_event', rate_limit_info: { status: 'rejected', unifiedWindows: { five_hour: { utilization: 1, resetsAt: ${at} } } } });
  say({ type: 'result', subtype: 'success', is_error: true, result: 'usage limit reached' });
}, 150));`);
  let current = before;
  let claimed = false;
  let done = '';
  let limit: any;
  const request = vi.fn(async (path: string, _method?: string, body?: any) => {
    if (path === '/v1/internal/claim') {
      if (claimed) return null;
      claimed = true;
      return { runId: 'r', requestId: 'q', partnerId: 'claude', channelId: 'c', text: 'hi', history: [], workspaceDir: ws };
    }
    if (path === '/v1/internal/runs/r' && body?.phase !== 'running') { done = body.phase; limit = body.limit; }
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
    await vi.waitFor(() => expect(done).toBe('failed'), { timeout: 4000 });
    await new Promise((r) => setTimeout(r, 150));
  } finally {
    stop();
  }
  return limit;
}

it('waits for the reset when the account in use ran out', async () => {
  const limit = await run(WORK, WORK);
  expect(limit.resetsAt).toBeGreaterThan(Date.now());
  expect(limit.accountChanged).toBeUndefined();
});

it.each([[null, WORK], [WORK, null]])('marks a run whose account was switched meanwhile (%j to %j)', async (before, after) => {
  expect((await run(before, after)).accountChanged).toBe(true);
});
