// Disk storage for the 电脑操控 settings (userData/desktop-control.json). No Electron import:
// the path is injected, so tests use a temp directory and never touch the real userData.
// Single-instance serial read-modify-write; patches merge by latest value; writes go to an
// independent temp file in the same directory and then atomically replace the real file.
import { promises as fs } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import {
  DEFAULT_CONTROL,
  mergeControlSettings,
  settingsFromStored,
  shouldRevokeControl,
  validateControlPatch,
  type ControlSettingsPatch,
  type DesktopControlSettings,
  type SettingsResult,
} from '../../shared/control/settings';

export const CONTROL_SETTINGS_FILE = 'desktop-control.json';

export interface ControlSettingsStoreOptions {
  /** Full path of desktop-control.json; injected so tests never touch the real userData. */
  filePath: string;
  /**
   * Main-process internal hook (emergency stop, takeover, …): fired synchronously when
   * valid settings turn off or change scope, before the disk write is awaited.
   */
  onRevoke?: () => void;
}

export interface ControlSettingsStore {
  /** Replace the internal revoke hook (wiring to the real emergency stop happens elsewhere). */
  setRevokeHandler(handler: (() => void) | null): void;
  /** Read the confirmed settings; never rejects. */
  read(): Promise<SettingsResult>;
  /** Validate, merge, revoke if needed, then atomically write; never rejects. */
  patch(input: unknown): Promise<SettingsResult>;
}

export function createControlSettingsStore(options: ControlSettingsStoreOptions): ControlSettingsStore {
  const { filePath } = options;
  let revokeHandler: (() => void) | null = options.onRevoke ?? null;
  /** Last successfully confirmed value; null until the first successful read or write. */
  let last: DesktopControlSettings | null = null;
  let queue: Promise<unknown> = Promise.resolve();
  let tmpSeq = 0;

  function fireRevoke(): void {
    const handler = revokeHandler;
    if (!handler) return;
    try {
      handler();
    } catch {
      // A failing listener must never block saving.
    }
  }

  async function load(): Promise<SettingsResult> {
    if (last) return { ok: true, data: { ...last } };
    let raw: string;
    try {
      raw = await fs.readFile(filePath, 'utf8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        last = { ...DEFAULT_CONTROL };
        return { ok: true, data: { ...last } };
      }
      return { ok: false, code: 'IO' };
    }
    last = settingsFromStored(raw);
    return { ok: true, data: { ...last } };
  }

  async function writeAtomic(next: DesktopControlSettings): Promise<void> {
    const dir = dirname(filePath);
    const tmp = join(dir, `.${basename(filePath)}.${process.pid}.${++tmpSeq}.tmp`);
    const body = JSON.stringify({
      enabled: next.enabled,
      scope: next.scope,
      commandBarEnabled: next.commandBarEnabled,
      shortcut: next.shortcut,
    });
    try {
      await fs.mkdir(dir, { recursive: true });
      await fs.writeFile(tmp, body, 'utf8');
      await fs.rename(tmp, filePath);
    } catch (err) {
      await fs.rm(tmp, { force: true }).catch(() => {});
      throw err;
    }
  }

  function enqueue<T>(task: () => Promise<T>): Promise<T> {
    const run = queue.then(task, task);
    queue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  function read(): Promise<SettingsResult> {
    return enqueue(() => load());
  }

  function patch(input: unknown): Promise<SettingsResult> {
    const clean: ControlSettingsPatch | null = validateControlPatch(input);
    if (!clean) return Promise.resolve({ ok: false, code: 'INVALID' });
    // 校验通过后先按已确认值判断：已开启且将关闭或改变范围时同步撤销，不排在 I/O 后。
    let revoked = false;
    if (last && shouldRevokeControl(last, mergeControlSettings(last, clean))) {
      revoked = true;
      fireRevoke();
    }
    return enqueue(async () => {
      const before = await load();
      if (!before.ok) return before;
      const prev = before.data;
      const next = mergeControlSettings(prev, clean);
      // 队列执行时若前面尚未触发过（例如调用时还没有已确认值），再按最新值检查。
      if (!revoked && shouldRevokeControl(prev, next)) {
        revoked = true;
        fireRevoke();
      }
      try {
        await writeAtomic(next);
      } catch {
        return { ok: false, code: 'IO' };
      }
      last = next;
      return { ok: true, data: { ...next } };
    });
  }

  function setRevokeHandler(handler: (() => void) | null): void {
    revokeHandler = handler;
  }

  return { setRevokeHandler, read, patch };
}
