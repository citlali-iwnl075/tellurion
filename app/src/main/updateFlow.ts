import type { Release } from './githubReleases';
import type { UpdateIssue, UpdateState } from '../shared/updates';

export type Engine = {
  autoDownload: boolean;
  autoInstallOnAppQuit: boolean;
  allowDowngrade: boolean;
  allowPrerelease: boolean;
  on(event: 'download-progress', listener: (p: { percent: number }) => void): unknown;
  on(event: 'error', listener: (error: Error) => void): unknown;
  checkForUpdates(): Promise<{ isUpdateAvailable: boolean; updateInfo: { version: string; files: readonly { sha512: string; url: string }[] } } | null>;
  downloadUpdate(): Promise<string[]>;
  quitAndInstall(): void;
};

function issue(error: unknown): UpdateIssue {
  const message = error instanceof Error ? (error as NodeJS.ErrnoException).code + ' ' + error.message : '';
  if (/rate limit/i.test(message)) return 'rate';
  if (error instanceof SyntaxError || /invalid release|missing release/i.test(message)) return 'release';
  if (/fetch failed/i.test(message)) return 'network';
  if (/ENOSPC|DISK_FULL/i.test(message)) return 'space';
  if (/sha512|checksum|signature|invalid.*hash/i.test(message)) return 'integrity';
  if (/404|ENOENT|no published|channel.*not.found/i.test(message)) return 'missing';
  if (/net::|EAI_AGAIN|ENOTFOUND|ECONN|ETIMEDOUT|network|timed? ?out/i.test(message)) return 'network';
  return 'unknown';
}

const SIX_HOURS = 6 * 60 * 60 * 1000;

export type Preferences = { automatic: boolean; ignoredVersion?: string };

export function updateFlow(options: {
  availability: 'idle' | 'unconfigured' | 'unsupported';
  preferences: Preferences;
  persist(value: Preferences): void;
  latest(): Promise<Release | null>;
  openPage?(release: Release): Promise<void>;
  engine(release: Release): Promise<Engine>;
  changed(state: UpdateState): void;
  confirm(version: string): Promise<boolean>;
}) {
  const enabled = options.availability === 'idle';
  let prefs = options.preferences;
  let state: UpdateState = { phase: options.availability, automatic: enabled && prefs.automatic };
  let offered: Release | null = null;
  let engine: Engine | undefined;
  let stopped = false;
  let asking = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let pending: { manual: boolean; result: Promise<UpdateState> } | undefined;

  function change(next: Omit<UpdateState, 'automatic'>) {
    if (stopped) return;
    state = { ...next, automatic: enabled && prefs.automatic };
    if (next.version) {
      if (options.openPage) state.portable = true;
      if (next.version === prefs.ignoredVersion) state.ignored = true;
    }
    options.changed(state);
  }

  function schedule(delay: number) {
    clearTimeout(timer);
    if (stopped || !state.automatic) return;
    timer = setTimeout(() => {
      schedule(SIX_HOURS);
      void check(false);
    }, delay);
  }
  schedule(30_000);

  function save(value: Preferences) {
    try {
      options.persist(value);
      prefs = value;
      change({ ...state, issue: state.issue === 'settings' ? undefined : state.issue });
    } catch { change({ ...state, issue: 'settings' }); }
    return state;
  }

  function check(manual: boolean): Promise<UpdateState> {
    if (stopped || !enabled) return Promise.resolve(state);
    if (pending) {
      if (manual && !pending.manual) {
        pending.manual = true;
        change({ phase: 'checking' });
      }
      return pending.result;
    }
    if (!['idle', 'current', 'failed', 'available'].includes(state.phase)) return Promise.resolve(state);
    // A silent refresh leaves the previous offer actionable, even if the network is down.
    // Only the active request may publish a result after a download, opt-out or quit.
    if (manual) change({ phase: 'checking' });
    const job = { manual, result: Promise.resolve(state) };
    pending = job;
    job.result = Promise.resolve().then(options.latest).then(release => {
      if (pending === job) {
        offered = release;
        change(release ? { phase: 'available', version: release.version } : { phase: 'current' });
      }
    }).catch(error => {
      if (pending === job && job.manual) change({ phase: 'failed', issue: issue(error) });
    }).finally(() => { if (pending === job) pending = undefined; }).then(() => state);
    return job.result;
  }

  async function install() {
    if (!engine || asking || stopped || state.phase !== 'ready' || !state.version) return state;
    asking = true;
    const version = state.version;
    try {
      if (await options.confirm(version) && !stopped) {
        change({ phase: 'installing', version });
        engine.quitAndInstall();
      }
    } catch { change({ phase: 'failed', issue: 'install' }); }
    finally { asking = false; }
    return state;
  }

  async function download() {
    if (stopped || state.phase !== 'available' || !offered) return state;
    const { version } = offered;
    pending = undefined;
    try {
      if (options.openPage) {
        await options.openPage(offered);
        return state;
      }
      change({ phase: 'downloading', version, percent: 0 });
      const client = await options.engine(offered);
      if (stopped) return state;
      client.autoDownload = false;
      client.autoInstallOnAppQuit = false;
      client.allowDowngrade = false;
      client.allowPrerelease = false;
      client.on('error', () => {
        if (engine === client && state.phase === 'installing') change({ phase: 'failed', issue: 'install' });
      });
      client.on('download-progress', ({ percent }) => {
        if (engine !== client || state.phase !== 'downloading' || !Number.isFinite(percent)) return;
        const value = Math.max(state.percent ?? 0, Math.min(100, Math.floor(percent)));
        if (value !== state.percent) change({ phase: 'downloading', version, percent: value });
      });
      engine = client;
      const result = await client.checkForUpdates();
      if (stopped) return state;
      if (!result?.isUpdateAvailable || result.updateInfo.version !== version) throw Error('no published installer');
      const files = result.updateInfo.files;
      if (!files?.length || files.some(file => !/^[A-Za-z0-9_.-]+\.exe$/i.test(file.url) ||
          !/^[A-Za-z0-9+/]{86}==$/.test(file.sha512))) throw Error('invalid checksum or file');
      const saved = await client.downloadUpdate();
      if (!saved.length) throw Error('no installer');
      change({ phase: 'ready', version });
      await install();
    } catch (error) { change({ phase: 'failed', issue: issue(error) }); }
    return state;
  }

  return {
    state: () => state,
    check: () => check(true),
    download, install,
    ignore(version: string) {
      if (stopped || !enabled || !version || version !== state.version ||
          (state.phase !== 'available' && state.phase !== 'ready')) return state;
      return save({ ...prefs, ignoredVersion: version });
    },
    setAutomatic(value: boolean) {
      if (stopped || !enabled || typeof value !== 'boolean' || value === state.automatic) return state;
      save({ ...prefs, automatic: value });
      if (!state.automatic && !pending?.manual) pending = undefined;
      schedule(30_000);
      return state;
    },
    stop() {
      stopped = true;
      pending = undefined;
      clearTimeout(timer);
    },
  };
}
