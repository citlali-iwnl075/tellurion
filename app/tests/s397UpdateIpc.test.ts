// @vitest-environment node
import { afterEach, expect, it, vi } from 'vitest';
import { registerUpdates } from '../src/main/updateIpc';

const mocks = vi.hoisted(() => ({
  handlers: new Map<string, (...args: unknown[]) => unknown>(),
  quit: () => {},
  open: vi.fn(async (_url: string) => {}),
  saved: undefined as string | undefined,
  installed: false,
  source: null as null | { owner: string; repo: string },
  feed: vi.fn(), headers: vi.fn(), check: vi.fn(), download: vi.fn(),
}));

vi.mock('electron', () => ({
  app: {
    isPackaged: true, getPath: () => 'mock-profile', getVersion: () => '1.0.0',
    once: (_: string, fn: () => void) => { mocks.quit = fn; },
  },
  ipcMain: { handle: (k: string, fn: (...args: unknown[]) => unknown) => mocks.handlers.set(k, fn) },
  shell: { openExternal: mocks.open },
}));
vi.mock('node:fs', () => ({
  existsSync: () => mocks.installed,
  readFileSync: () => {
    if (mocks.saved === undefined) throw Object.assign(Error('missing'), { code: 'ENOENT' });
    return mocks.saved;
  },
  writeFileSync: (_: string, json: string) => { mocks.saved = json; },
}));
vi.mock('../src/main/githubReleases', async real => ({
  ...await real<typeof import('../src/main/githubReleases')>(),
  get releaseRepository() { return mocks.source; },
}));
vi.mock('electron-updater', () => ({
  NsisUpdater: class {
    netSession = { webRequest: { onBeforeSendHeaders: mocks.headers } };
    setFeedURL = mocks.feed;
    on() {}
    checkForUpdates = mocks.check;
    downloadUpdate = mocks.download;
  },
}));

const sender = { mainFrame: {}, send: vi.fn() };
const invoke = (name: string, ...args: unknown[]) => mocks.handlers.get('updates:' + name)!(
  { sender, senderFrame: sender.mainFrame }, ...args);
const request = vi.fn(async () => new Response(JSON.stringify({
  draft: false, prerelease: false, tag_name: 'v1.1.0', html_url: 'https://untrusted.invalid/',
})));
function start() {
  vi.useFakeTimers();
  vi.stubGlobal('process', Object.create(process, { platform: { value: 'win32' } }));
  vi.stubGlobal('fetch', request);
  registerUpdates(() => ({ webContents: sender, isDestroyed: () => false }) as never);
}
afterEach(() => {
  mocks.quit();
  mocks.saved = undefined;
  mocks.installed = false;
  mocks.source = null;
  vi.unstubAllGlobals();
  vi.useRealTimers();
  vi.clearAllMocks();
});

it.each([true, false])('keeps the old inactive UI and never fetches with no repository (installed %s)', async installed => {
  mocks.installed = installed;
  mocks.saved = 'true';
  start();
  expect(invoke('state')).toEqual({ phase: installed ? 'unconfigured' : 'unsupported', automatic: false });
  await invoke('check');
  await invoke('download');
  await vi.advanceTimersByTimeAsync(24 * 3600000);
  expect(request).not.toHaveBeenCalled();
  expect(mocks.feed).not.toHaveBeenCalled();
  expect(mocks.open).not.toHaveBeenCalled();
});

it('defaults on, respects a legacy false and persists an ignored version with the new preference', async () => {
  mocks.source = { owner: 'org', repo: 'project' };
  start();
  expect(invoke('state')).toEqual({ phase: 'idle', automatic: true });
  mocks.quit();
  mocks.saved = 'false';
  start();
  await vi.advanceTimersByTimeAsync(12 * 3600000);
  expect(request).not.toHaveBeenCalled();
  expect(await invoke('check')).toMatchObject({ phase: 'available', version: '1.1.0', portable: true });
  expect(invoke('download', 'https://untrusted.invalid/')).toBeNull();
  expect(mocks.open).not.toHaveBeenCalled();
  await invoke('download');
  expect(mocks.open).toHaveBeenCalledExactlyOnceWith('https://github.com/org/project/releases/tag/v1.1.0');
  expect(mocks.feed).not.toHaveBeenCalled();
  invoke('ignore', '1.1.0');
  invoke('setAutomatic', true);
  expect(JSON.parse(mocks.saved)).toEqual({ automatic: true, ignoredVersion: '1.1.0' });
  mocks.quit();
  start();
  expect(await invoke('check')).toMatchObject({ ignored: true, version: '1.1.0' });
});

it('pins the NSIS feed and file to the exact offer and removes staging IDs', async () => {
  mocks.installed = true;
  mocks.source = { owner: 'org', repo: 'project' };
  start();
  for (const [version, url] of [['1.1.1', 'test.exe'], ['1.1.0', 'https://untrusted.invalid/other.exe']]) {
    mocks.check.mockResolvedValueOnce({ isUpdateAvailable: true, updateInfo: {
      version, files: [{ url, sha512: 'a'.repeat(86) + '==' }],
    } });
    expect(await invoke('check')).toMatchObject({ phase: 'available', version: '1.1.0' });
    const n = mocks.feed.mock.calls.length;
    expect(await invoke('download')).toMatchObject({ phase: 'failed' });
    expect(mocks.feed).toHaveBeenCalledTimes(n + 1);
    expect(mocks.feed).toHaveBeenLastCalledWith({
      provider: 'generic', url: 'https://github.com/org/project/releases/download/v1.1.0/', useMultipleRangeRequest: false,
    });
  }
  const done = vi.fn();
  mocks.headers.mock.calls[0][0]({ requestHeaders: { 'X-User-Staging-Id': 'device', Cookie: 'private' } }, done);
  expect(done).toHaveBeenCalledWith({ requestHeaders: { 'User-Agent': 'Tellurion', Accept: 'application/octet-stream' } });
  expect(mocks.download).not.toHaveBeenCalled();
  expect(mocks.open).not.toHaveBeenCalled();
});
