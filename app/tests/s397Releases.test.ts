// @vitest-environment node
import { createServer, type IncomingHttpHeaders } from 'node:http';
import { once } from 'node:events';
import { setTimeout as wait } from 'node:timers/promises';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { latestRelease, releaseUrl, type Release } from '../src/main/githubReleases';
import { updateFlow, type Preferences } from '../src/main/updateFlow';
import type { UpdateState } from '../src/shared/updates';

const repo = { owner: 'example', repo: 'test-app' };
const current = '1.2.9';
const sixHours = 6 * 3600 * 1000;
const stable = { draft: false, prerelease: false, tag_name: 'v1.2.10', html_url: 'https://untrusted.invalid/' };
const requests: { url?: string; headers: IncomingHttpHeaders }[] = [];
let status = 200;
let body: unknown = stable;
let base = '';
let offline = false;
let preference: Preferences;
const server = createServer((req, res) => {
  requests.push({ url: req.url, headers: req.headers });
  if (offline) return req.socket.destroy();
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(body));
});

beforeEach(async () => {
  preference = { automatic: true };
  requests.length = 0;
  status = 200;
  body = stable;
  offline = false;
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const addr = server.address();
  if (!addr || typeof addr === 'string') throw Error('No test port');
  base = 'http://127.0.0.1:' + addr.port;
});
afterEach(async () => {
  vi.useRealTimers();
  server.closeAllConnections();
  await new Promise<void>(resolve => server.close(() => resolve()));
});

function setup(availability: 'idle' | 'unconfigured' | 'unsupported' = 'idle') {
  const states: UpdateState[] = [];
  const engine = vi.fn(async (): Promise<never> => { throw Error('Installer must stay unloaded'); });
  const browser = vi.fn(async (_url: string) => {});
  const request: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    expect(url.origin).toBe('https://api.github.com');
    expect(init).toMatchObject({ credentials: 'omit', redirect: 'error' });
    return fetch(base + url.pathname + url.search, init);
  };
  const latest = vi.fn(() => latestRelease(repo, current, request));
  const flow = updateFlow({
    availability, preferences: preference, latest, engine,
    openPage: (r: Release) => browser(releaseUrl(repo, r, 'tag')),
    persist: p => { preference = p; },
    changed: s => states.push(s),
    confirm: async () => false,
  });
  return { flow, states, engine, browser, latest };
}

it('compares version numbers, sends an anonymous GET, and only opens the validated tag on click', async () => {
  const { flow, browser, engine } = setup();
  const offer = await flow.check();
  expect(offer).toMatchObject({ phase: 'available', version: '1.2.10', portable: true });
  expect(requests).toHaveLength(1);
  expect(requests[0].url).toBe('/repos/example/test-app/releases/latest');
  expect(requests[0].headers['user-agent']).toBe('Tellurion');
  expect(Object.keys(requests[0].headers).some(k => /cookie|user-staging|auth|device|team|token/i.test(k))).toBe(false);
  expect(browser).not.toHaveBeenCalled();
  await flow.download();
  expect(browser).toHaveBeenCalledExactlyOnceWith('https://github.com/example/test-app/releases/tag/v1.2.10');
  expect(engine).not.toHaveBeenCalled();
  expect(requests).toHaveLength(1);
  flow.stop();
});

it.each([
  { ...stable, tag_name: '1.2.9' }, { ...stable, tag_name: 'v1.2.8' },
  { ...stable, draft: true }, { ...stable, prerelease: true, tag_name: 'v2.0.0-rc.1' },
])('does not offer drafts, prereleases or non-newer versions: %o', async row => {
  body = row;
  const { flow, browser } = setup();
  expect(await flow.check()).toMatchObject({ phase: 'current' });
  await flow.download();
  expect(browser).not.toHaveBeenCalled();
  flow.stop();
});

it('rejects untrusted or ambiguous tags, missing flags and invalid repository names', async () => {
  const { flow, browser } = setup();
  for (const tag_name of ['v2.0.0#evil', 'v2.0.0/../../other', 'vv1.2.4', '1.2.03', '1.2.4-alpha', '99999999999999999.2.1', '', 123]) {
    body = { ...stable, tag_name };
    expect(await flow.check()).toMatchObject({ phase: 'failed', issue: 'release' });
    await flow.download();
  }
  body = { tag_name: 'v9.9.9' };
  expect(await flow.check()).toMatchObject({ phase: 'failed', issue: 'release' });
  status = 404;
  expect(await flow.check()).toMatchObject({ phase: 'failed', issue: 'release' });
  expect(browser).not.toHaveBeenCalled();
  expect(() => releaseUrl(repo, { tag: 'v1.2.3?x', version: '1.2.3' }, 'tag')).toThrow();
  expect(() => releaseUrl({ ...repo, repo: '..' }, { tag: 'v1.2.3', version: '1.2.3' }, 'tag')).toThrow();
  flow.stop();
});

it.each(['unsupported', 'unconfigured'] as const)('makes zero requests when %s even with a saved opt-in', async mode => {
  vi.useFakeTimers();
  const { flow, latest, engine, browser } = setup(mode);
  flow.setAutomatic(true);
  await flow.check();
  await flow.download();
  await flow.install();
  await vi.advanceTimersByTimeAsync(8 * sixHours);
  expect(flow.state()).toEqual({ phase: mode, automatic: false });
  expect(latest).not.toHaveBeenCalled();
  expect(requests).toHaveLength(0);
  expect(engine).not.toHaveBeenCalled();
  expect(browser).not.toHaveBeenCalled();
  flow.stop();
});

it('remembers the ignored version across restart, still permits manual checks and shows a later release', async () => {
  const a = setup();
  await a.flow.check();
  expect(a.flow.ignore('1.2.8').ignored).not.toBe(true);
  expect(a.flow.ignore('1.2.10').ignored).toBe(true);
  a.flow.stop();
  const b = setup();
  expect((await b.flow.check()).ignored).toBe(true);
  body = { ...stable, tag_name: '2.0.0' };
  const newer = await b.flow.check();
  expect(newer.version).toBe('2.0.0');
  expect(newer.ignored).not.toBe(true);
  b.flow.stop();
});

it('discards an in-flight automatic result after opt-out without disabling manual checks', async () => {
  vi.useFakeTimers();
  const { flow, latest, states } = setup();
  let finish!: (value: Release) => void;
  latest.mockReturnValueOnce(new Promise<Release>(resolve => { finish = resolve; }));
  await vi.advanceTimersByTimeAsync(30_000);
  expect(latest).toHaveBeenCalledOnce();
  flow.setAutomatic(false);
  finish({ version: '2.0.0', tag: 'v2.0.0' });
  await vi.advanceTimersByTimeAsync(1);
  expect(states).toEqual([{ phase: 'idle', automatic: false }]);
  latest.mockResolvedValueOnce(null);
  expect(await flow.check()).toMatchObject({ phase: 'current', automatic: false });
  flow.stop();
});

it('checks after startup then every six hours, keeps silent on background failure and respects opt-out', async () => {
  // Advance only the app timers. HTTP sockets and polling still use the real event loop.
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const { flow, latest, states, browser } = setup();
  const advance = async (ms: number, count: number) => {
    await vi.advanceTimersByTimeAsync(ms);
    expect(latest).toHaveBeenCalledTimes(count);
    await latest.mock.results.at(-1)!.value.catch(() => null);
    await wait(5);
  };
  await vi.advanceTimersByTimeAsync(29999);
  expect(latest).not.toHaveBeenCalled();
  await advance(1, 1);
  expect(flow.state().phase).toBe('available');
  offline = true;
  await advance(sixHours, 2);
  offline = false; status = 429;
  await advance(sixHours, 3);
  expect(states.map(s => s.phase)).toEqual(['available']);
  expect(browser).not.toHaveBeenCalled();
  expect(await flow.check()).toMatchObject({ phase: 'failed', issue: 'rate' });
  status = 200; offline = true;
  expect(await flow.check()).toMatchObject({ phase: 'failed', issue: 'network' });
  offline = false; body = { ...stable, tag_name: 'v1.3.0' };
  await advance(sixHours, 6);
  expect(flow.state().version).toBe('1.3.0');
  flow.setAutomatic(false);
  await vi.advanceTimersByTimeAsync(2 * sixHours);
  expect(latest).toHaveBeenCalledTimes(6);
  flow.stop();
  const b = setup();
  await vi.advanceTimersByTimeAsync(sixHours);
  expect(b.latest).not.toHaveBeenCalled();
  b.flow.setAutomatic(true);
  await vi.advanceTimersByTimeAsync(30_000);
  expect(b.latest).toHaveBeenCalledOnce();
  await b.latest.mock.results[0].value;
  b.flow.stop();
  await vi.advanceTimersByTimeAsync(sixHours);
  expect(b.latest).toHaveBeenCalledOnce();
});
