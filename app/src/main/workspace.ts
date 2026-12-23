/**
 * S147: per-team workspace folder support for the main process.
 *
 * Two different things live here:
 *  - the app-wide "工作目录" root (stored in <userData>/workspace.json; packaged default
 *    is the "Tellurion 工作区" folder *next to* the installation folder, unless that
 *    place is forbidden (AppData / Program Files / userData...) or not writable, in
 *    which case — and for dev builds always — Documents\Tellurion 工作区 is used);
 *  - validation of user-picked folders (canonical realpath + system/install folder
 *    blacklist) and creation of a team sub-folder named after the team
 *    (Windows-safe name, "名字 (2)" style de-duplication).
 *
 * Everything is injectable (fs / realpath / env) so vitest can exercise it
 * without Electron; workspaceIpc.ts wires dialogs and IPC on top, and
 * service.ts uses the same instance for svc:createTeam / svc:setTeamWorkspace.
 */
import fs from 'node:fs';
import path from 'node:path';
import { errnoCode } from './fsRetry';

export type FilePolicy = 'ask' | 'auto-edit';
export const FILE_POLICIES: readonly FilePolicy[] = ['ask', 'auto-edit'];
export const WORKSPACE_ROOT_DIR_NAME = 'Tellurion 工作区';
export const WORKSPACE_SETTINGS_FILE = 'workspace.json';
export const MAX_DIR_BYTES = 4096;
export const MAX_FOLDER_CHARS = 60;

const RESERVED_NAME = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i;
const BAD_FOLDER_CHARS = /[<>:"/\\|?*\u0000-\u001f\u007f]/g;
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;

export interface WorkspaceEnv {
  isPackaged: boolean;
  /** app.getPath('exe') / process.execPath. */
  execPath: string;
  userData: string;
  documents: string;
  home: string;
}

export interface WorkspaceFs {
  existsSync(p: string): boolean;
  mkdirSync(p: string, options?: { recursive?: boolean }): unknown;
  statSync(p: string): { isDirectory(): boolean };
  writeFileSync(p: string, data: string): void;
  unlinkSync(p: string): void;
  readFileSync(p: string, encoding: 'utf8'): string;
  renameSync(a: string, b: string): void;
}

export interface WorkspaceOptions extends WorkspaceEnv {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  fs?: Partial<WorkspaceFs>;
  realpathSync?: (p: string) => string;
  randomSuffix?: () => string;
}

export interface DirGuard {
  platform: NodeJS.Platform;
  home: string;
  systemRoot?: string;
  programFiles?: string;
  programFilesX86?: string;
  programData?: string;
  installDir?: string;
  /** %APPDATA% (Roaming). */
  appData?: string;
  /** %LOCALAPPDATA%. */
  localAppData?: string;
  /** Tellurion's own userData directory (<userData>). */
  userData?: string;
}

export type WorkspaceDirError = 'INVALID_DIR' | 'NOT_FOUND' | 'NOT_DIR' | 'SYSTEM_DIR';
export type WorkspaceDirResult = { ok: true; path: string } | { ok: false; code: WorkspaceDirError };

export interface WorkspaceRootInfo {
  /** Effective root for new teams' default sub-folders (always absolute). */
  path: string;
  /** Built-in default before the Documents fallback (dev: same as `path`). */
  defaultPath: string;
  /** True when `path` is the user's saved custom root. */
  custom: boolean;
  /** True when the packaged install-side default was forbidden or not writable and Documents is used instead. */
  fallback: boolean;
}

export type WorkspaceSetRootResult =
  | { ok: true; info: WorkspaceRootInfo }
  | { ok: false; code: 'INVALID_DIR' | 'NOT_FOUND' | 'NOT_DIR' | 'SYSTEM_DIR' | 'NOT_WRITABLE' | 'STORAGE' };

export interface Workspace {
  info(): WorkspaceRootInfo;
  setRoot(input: unknown): WorkspaceSetRootResult;
  validateDir(input: unknown): WorkspaceDirResult;
  /** Create `<root>/<team name>[ (n)]` and return its absolute path; throws on fs errors. */
  createTeamFolder(teamName: string): string;
}

/** Pure default-root calculation (packaged -> next to install folder; dev -> Documents). */
export function defaultRoots(
  env: Pick<WorkspaceOptions, 'platform' | 'isPackaged' | 'execPath' | 'userData' | 'documents'>
): { defaultRoot: string; fallbackRoot: string } {
  const fallbackRoot = path.join(env.documents, WORKSPACE_ROOT_DIR_NAME);
  if ((env.platform ?? process.platform) === 'darwin') return { defaultRoot: fallbackRoot, fallbackRoot };
  if (env.isPackaged) {
    // <parent of install dir>/Tellurion 工作区, e.g. D:\Apps\Tellurion -> D:\Apps\Tellurion 工作区.
    // Never inside the install dir itself: the NSIS uninstaller does `RMDir /r $INSTDIR`
    // and the updater moves/removes the old install tree.
    const installDir = path.dirname(env.execPath);
    return { defaultRoot: path.join(path.dirname(installDir), WORKSPACE_ROOT_DIR_NAME), fallbackRoot };
  }
  // Dev builds have no install folder (execPath is node_modules/electron/dist/electron.exe):
  // use Documents\Tellurion 工作区 directly (never userData — that sits inside AppData).
  return { defaultRoot: fallbackRoot, fallbackRoot };
}

/** Windows-safe folder name derived from the team name (never empty, no path separators). */
export function sanitizeFolderName(name: string): string {
  let s = typeof name === 'string' ? name : '';
  s = s.replace(BAD_FOLDER_CHARS, '').trim().replace(/[. ]+$/g, '');
  if (!s) s = '团队';
  if (RESERVED_NAME.test(s)) s = `${s}_`;
  const chars = Array.from(s);
  if (chars.length > MAX_FOLDER_CHARS) {
    s = chars.slice(0, MAX_FOLDER_CHARS).join('').replace(/[. ]+$/g, '');
  }
  if (!s) s = '团队';
  return s;
}

/** "名字" for index 1, "名字 (2)", "名字 (3)"... keeping the 60-char ceiling. */
export function candidateFolderName(base: string, index: number): string {
  if (index <= 1) return base;
  const suffix = ` (${index})`;
  const keep = Math.max(1, MAX_FOLDER_CHARS - Array.from(suffix).length);
  const trimmed = Array.from(base).slice(0, keep).join('').replace(/[. ]+$/g, '');
  return `${trimmed || '团队'}${suffix}`;
}

export function buildGuard(opts: WorkspaceOptions): DirGuard {
  const env = opts.env ?? process.env;
  const platform = opts.platform ?? process.platform;
  return {
    platform,
    home: opts.home,
    systemRoot: env.SystemRoot ?? env.windir,
    programFiles: env.ProgramFiles ?? env.PROGRAMFILES,
    programFilesX86: env['ProgramFiles(x86)'] ?? env['PROGRAMFILES(X86)'],
    programData: env.ProgramData ?? env.PROGRAMDATA,
    appData: env.APPDATA ?? env.AppData,
    localAppData: env.LOCALAPPDATA ?? env.LocalAppData,
    installDir: opts.isPackaged ? path.dirname(opts.execPath) : undefined,
    userData: opts.userData,
  };
}

function normCompare(p: string, platform: NodeJS.Platform): string {
  let s = (platform === 'darwin' ? path.posix : path).resolve(p).replace(/[\\/]+$/, '');
  if (platform === 'win32' || platform === 'darwin') s = s.toLowerCase();
  return s;
}

/** True for UNC network paths (`\\server\share`, `//server/share`) and `\\?\` device paths. */
export function isUncPath(target: string): boolean {
  return typeof target === 'string' && /^[\\/]{2}/.test(target);
}

/**
 * Returns a reason code when `target` may not be used as a workspace folder:
 * drive root / system folder / install folder / home itself / Tellurion userData /
 * dot-prefixed folders under the user profile / Windows AppData / UNC network paths.
 */
export function forbiddenDirReason(target: string, guard: DirGuard): string | null {
  if (typeof target !== 'string' || !target.trim()) return 'INVALID';
  if (isUncPath(target)) return 'UNC_PATH';
  const platform = guard.platform;
  const win = platform === 'win32';
  const sep = win ? '\\' : '/';
  if (win) {
    if (/^[a-z]:[\\/]*$/i.test(target) || /^[a-z]:$/i.test(target)) return 'DRIVE_ROOT';
  } else if (target === '/') {
    return 'DRIVE_ROOT';
  }
  const t = normCompare(target, platform);
  if (platform === 'darwin' && !t) return 'DRIVE_ROOT';
  const inside = new Set<string>();
  const equalOnly = new Set<string>();
  const addInside = (p: string | undefined) => {
    if (!p) return;
    const n = normCompare(p, platform);
    if (n) inside.add(n);
  };
  const addEqual = (p: string | undefined) => {
    if (!p) return;
    const n = normCompare(p, platform);
    if (n) equalOnly.add(n);
  };
  const homeDir = guard.home;
  if (win) {
    const drive = (homeDir.match(/^[a-z]:/i) || ['C:'])[0];
    addInside(guard.systemRoot ?? path.join(drive, 'Windows'));
    addInside(path.join(drive + '\\', 'Windows'));
    addInside(guard.programFiles ?? path.join(drive, 'Program Files'));
    addInside(guard.programFilesX86 ?? path.join(drive, 'Program Files (x86)'));
    addInside(guard.programData ?? path.join(drive, 'ProgramData'));
    addInside(path.join(drive + '\\', 'Program Files'));
    addInside(path.join(drive + '\\', 'Program Files (x86)'));
    addInside(path.join(drive + '\\', 'ProgramData'));
    addInside(guard.installDir);
    // Sub-folders of the user profile (Documents, Desktop...) are fine; the profile root is not.
    addEqual(homeDir);
    addEqual(path.dirname(homeDir));
  } else {
    if (platform === 'darwin') {
      for (const p of ['/Applications', '/Library', '/private/etc', '/private/var', '/opt/homebrew',
        path.posix.join(homeDir, 'Library'), path.posix.join(homeDir, 'Applications')]) addInside(p);
      if (guard.installDir) addInside(guard.installDir.replace(/\.app\/Contents\/MacOS$/i, '.app'));
    }
    for (const p of ['/bin', '/boot', '/dev', '/etc', '/lib', '/lib32', '/lib64', '/proc', '/root', '/run', '/sbin', '/sys', '/usr', '/System']) {
      addInside(p);
    }
    addInside(guard.installDir);
    addEqual(homeDir);
    addEqual(path.dirname(homeDir));
  }
  if (equalOnly.has(t)) return 'HOME_DIR';
  // Tellurion's own userData (the default winOptions userData sits under AppData, so check it first).
  if (guard.userData) {
    const ud = normCompare(guard.userData, platform);
    if (ud && (t === ud || t.startsWith(ud + sep))) return 'USER_DATA';
  }
  // The whole Windows AppData tree: %APPDATA%, %LOCALAPPDATA%, LocalLow and any redirected roots.
  const appDataDirs = new Set<string>();
  const addAppData = (p: string | undefined) => {
    if (!p) return;
    const n = normCompare(p, platform);
    if (n) appDataDirs.add(n);
  };
  if (win) {
    addAppData(path.join(homeDir, 'AppData'));
    addAppData(path.join(homeDir, 'AppData', 'Roaming'));
    addAppData(path.join(homeDir, 'AppData', 'Local'));
  }
  addAppData(guard.appData);
  addAppData(guard.localAppData);
  for (const p of appDataDirs) {
    if (t === p || t.startsWith(p + sep)) return 'APP_DATA';
  }
  // Dot-prefixed folders anywhere under the user profile (.ssh, .claude, .codex, .dsh...) and their insides.
  const slashNorm = (p: string) => p.replace(/[\\/]+/g, '/').replace(/\/+$/, '');
  const homeP = slashNorm(normCompare(homeDir, platform));
  const targetP = slashNorm(t);
  if (homeP && targetP.startsWith(`${homeP}/`)) {
    const rel = targetP.slice(homeP.length + 1);
    if (rel.split('/').some((seg) => seg.startsWith('.'))) return 'HIDDEN_FOLDER';
  }
  for (const p of inside) {
    if (t === p || t.startsWith(p + sep)) return 'SYSTEM_DIR';
  }
  return null;
}

/** Syntactic checks shared by validateWorkspaceDir and stored custom roots. */
function syntacticallyAbsolute(input: unknown): string | null {
  if (typeof input !== 'string') return null;
  const raw = input;
  if (!raw || raw.length > MAX_DIR_BYTES || Buffer.byteLength(raw, 'utf8') > MAX_DIR_BYTES) return null;
  if (raw.trim() !== raw || CONTROL_CHARS.test(raw)) return null;
  if (!path.isAbsolute(raw)) return null;
  if (raw.split(/[\\/]/).some((seg) => seg === '.' || seg === '..')) return null;
  return raw;
}

export function validateWorkspaceDir(
  input: unknown,
  guard: DirGuard,
  realpath: (p: string) => string,
  isDirectory: (p: string) => boolean
): WorkspaceDirResult {
  const raw = syntacticallyAbsolute(input);
  if (!raw) return { ok: false, code: 'INVALID_DIR' };
  // Reject UNC paths before realpath: resolving a network share can block for seconds.
  if (isUncPath(raw)) return { ok: false, code: 'SYSTEM_DIR' };
  let real: string;
  try {
    real = realpath(raw);
  } catch (err) {
    const code = errnoCode(err);
    return { ok: false, code: code === 'ENOENT' || code === 'ENOTDIR' ? 'NOT_FOUND' : 'INVALID_DIR' };
  }
  if (!real || !path.isAbsolute(real)) return { ok: false, code: 'INVALID_DIR' };
  let dir = false;
  try {
    dir = isDirectory(real);
  } catch {
    return { ok: false, code: 'NOT_FOUND' };
  }
  if (!dir) return { ok: false, code: 'NOT_DIR' };
  if (forbiddenDirReason(real, guard)) return { ok: false, code: 'SYSTEM_DIR' };
  return { ok: true, path: real };
}

export type ResolveWorkspacePathCode = 'OUTSIDE_WORKSPACE' | 'BAD_PATH';
export type ResolveWorkspacePathResult =
  | { ok: true; rel: string; abs: string }
  | { ok: false; code: ResolveWorkspacePathCode };

export interface ResolveWorkspacePathOptions {
  platform?: NodeJS.Platform;
  realpathSync?: (p: string) => string;
  existsSync?: (p: string) => boolean;
  /** S160: dangling symlinks are detected with lstat + readlink (existsSync is false for them). */
  lstatSync?: (p: string) => { isSymbolicLink(): boolean };
  readlinkSync?: (p: string) => string;
}

/**
 * 1b (S146 path containment): resolve a tool-reported file path against the team's
 * canonical workspace folder. Only file-editing tools call this (Bash cannot be contained).
 *
 * Accepts relative paths (rooted at the workspace) and absolute paths; normalises `\` / `/`,
 * `..`, Windows case and symlinks/junctions (realpath of the nearest existing ancestor, then
 * compare). Rejects UNC / device paths and anything that resolves outside the workspace.
 * Returns the normalised relative path (`/` separated, NFC) used for approval-card summaries
 * and the #20 file_edit records.
 */
export function resolveWorkspacePath(
  workspaceRealDir: string,
  rawPath: unknown,
  opts: ResolveWorkspacePathOptions = {}
): ResolveWorkspacePathResult {
  if (typeof workspaceRealDir !== 'string' || !workspaceRealDir.trim()) return { ok: false, code: 'BAD_PATH' };
  if (typeof rawPath !== 'string') return { ok: false, code: 'BAD_PATH' };
  const raw = rawPath;
  if (!raw || raw.length > MAX_DIR_BYTES || Buffer.byteLength(raw, 'utf8') > MAX_DIR_BYTES) return { ok: false, code: 'BAD_PATH' };
  if (CONTROL_CHARS.test(raw)) return { ok: false, code: 'BAD_PATH' };
  if (isUncPath(raw)) return { ok: false, code: 'BAD_PATH' };

  const platform = opts.platform ?? process.platform;
  const win = platform === 'win32';
  const p = win ? path.win32 : path.posix;
  const realpath = opts.realpathSync ?? fs.realpathSync;
  const exists = opts.existsSync ?? fs.existsSync;
  const lstat = opts.lstatSync ?? fs.lstatSync;
  const readlink = opts.readlinkSync ?? fs.readlinkSync;

  if (!p.isAbsolute(workspaceRealDir)) return { ok: false, code: 'BAD_PATH' };
  let wsReal: string;
  try {
    wsReal = realpath(workspaceRealDir);
  } catch {
    return { ok: false, code: 'BAD_PATH' };
  }
  // The caller already pinned the canonical root when starting the run.
  if (!wsReal || !p.isAbsolute(wsReal) || p.relative(workspaceRealDir, wsReal) !== '') return { ok: false, code: 'BAD_PATH' };

  const candidate = p.isAbsolute(raw) ? p.resolve(raw) : p.resolve(wsReal, raw);
  // Realpath of the nearest existing ancestor (so a symlink/junction pointing outside is caught).
  // S160: a dangling symlink (existsSync is false because its target is missing) is NOT a plain
  // missing component — a write through it would create the target wherever the link points.
  // Follow the link (lstat + readlink) and re-resolve its target; fail closed on loops, unreadable
  // links or other lstat errors.
  const realish = (target: string, depth = 0): string | null => {
    if (depth > 40) return null;
    let cur = target;
    const tail: string[] = [];
    for (;;) {
      let present = false;
      try {
        present = exists(cur);
      } catch {
        present = false;
      }
      if (present) break;
      let link: string | null = null;
      try {
        if (lstat(cur).isSymbolicLink()) {
          try {
            link = readlink(cur);
          } catch {
            return null;
          }
        }
      } catch (err) {
        const code = errnoCode(err);
        if (code !== 'ENOENT' && code !== 'ENOTDIR') return null;
      }
      if (link !== null) {
        const next = p.resolve(p.dirname(cur), link);
        return realish(tail.length ? p.join(next, ...tail) : next, depth + 1);
      }
      const parent = p.dirname(cur);
      if (parent === cur) return null;
      tail.unshift(p.basename(cur));
      cur = parent;
    }
    let realCur: string;
    try {
      realCur = realpath(cur);
    } catch {
      return null;
    }
    return tail.length ? p.join(realCur, ...tail) : realCur;
  };
  const realTarget = realish(candidate);
  if (!realTarget) return { ok: false, code: 'BAD_PATH' };

  const slash = (s: string) => s.replace(/[\\/]+/g, '/').replace(/\/+$/, '');
  const cmp = (s: string) => {
    const x = slash(s);
    return win ? x.toLowerCase() : x;
  };
  const rootC = cmp(wsReal);
  const targetC = cmp(realTarget);
  if (targetC === rootC) return { ok: false, code: 'BAD_PATH' };
  if (!targetC.startsWith(rootC + '/')) return { ok: false, code: 'OUTSIDE_WORKSPACE' };

  const relRaw = p.relative(wsReal, realTarget).replace(/\\/g, '/').normalize('NFC');
  if (!relRaw || relRaw === '.' || relRaw === '..' || relRaw.startsWith('../') || p.isAbsolute(relRaw)) {
    return { ok: false, code: 'BAD_PATH' };
  }
  return { ok: true, rel: relRaw, abs: realTarget };
}

export function createWorkspace(opts: WorkspaceOptions): Workspace {
  const given = opts.fs ?? {};
  // Call injected fs methods through `given` (never detach them) so class-based
  // test doubles keep their `this` binding.
  const f: WorkspaceFs = {
    existsSync: (p) => (given.existsSync ? given.existsSync(p) : fs.existsSync(p)),
    mkdirSync: (p, o) => {
      if (given.mkdirSync) given.mkdirSync(p, o);
      else fs.mkdirSync(p, o);
    },
    statSync: (p) =>
      given.statSync ? given.statSync(p) : { isDirectory: () => fs.statSync(p).isDirectory() },
    writeFileSync: (p, data) => {
      if (given.writeFileSync) given.writeFileSync(p, data);
      else fs.writeFileSync(p, data, 'utf8');
    },
    unlinkSync: (p) => {
      if (given.unlinkSync) given.unlinkSync(p);
      else fs.unlinkSync(p);
    },
    readFileSync: (p, enc) =>
      given.readFileSync ? given.readFileSync(p, enc) : fs.readFileSync(p, enc),
    renameSync: (a, b) => {
      if (given.renameSync) given.renameSync(a, b);
      else fs.renameSync(a, b);
    },
  };
  const realpath =
    opts.realpathSync ??
    ((p: string) => (typeof fs.realpathSync.native === 'function' ? fs.realpathSync.native(p) : fs.realpathSync(p)));
  const guard = buildGuard(opts);
  const settingsPath = path.join(opts.userData, WORKSPACE_SETTINGS_FILE);
  const randomSuffix = opts.randomSuffix ?? (() => Math.random().toString(36).slice(2, 10));
  const { defaultRoot, fallbackRoot } = defaultRoots(opts);

  const validateDir = (input: unknown): WorkspaceDirResult =>
    validateWorkspaceDir(input, guard, realpath, (p) => f.statSync(p).isDirectory());

  function ensureWritableDir(dir: string): boolean {
    try {
      if (!f.existsSync(dir)) f.mkdirSync(dir, { recursive: true });
      else if (!f.statSync(dir).isDirectory()) return false;
      const probe = path.join(dir, `.tellurion-write-${process.pid}-${randomSuffix()}.tmp`);
      f.writeFileSync(probe, '');
      try {
        f.unlinkSync(probe);
      } catch {
        // best effort cleanup only
      }
      return true;
    } catch {
      return false;
    }
  }

  function readSettings(): { root: string | null } {
    try {
      const raw = JSON.parse(f.readFileSync(settingsPath, 'utf8')) as { version?: unknown; root?: unknown };
      if (!raw || typeof raw !== 'object' || raw.version !== 1) return { root: null };
      return { root: typeof raw.root === 'string' ? raw.root : null };
    } catch {
      // Missing or corrupt workspace.json is treated as "not set".
      return { root: null };
    }
  }

  function writeSettings(root: string | null): boolean {
    try {
      if (!f.existsSync(opts.userData)) f.mkdirSync(opts.userData, { recursive: true });
      const tmp = `${settingsPath}.${process.pid}.tmp`;
      f.writeFileSync(tmp, `${JSON.stringify({ version: 1, root }, null, 2)}\n`);
      try {
        f.renameSync(tmp, settingsPath);
      } catch (err) {
        if (errnoCode(err) === 'EPERM' || errnoCode(err) === 'EBUSY' || errnoCode(err) === 'EACCES') {
          f.writeFileSync(settingsPath, `${JSON.stringify({ version: 1, root }, null, 2)}\n`);
          try {
            f.unlinkSync(tmp);
          } catch {
            // ignore
          }
        } else {
          throw err;
        }
      }
      return true;
    } catch {
      return false;
    }
  }

  function info(): WorkspaceRootInfo {
    const saved = readSettings();
    if (saved.root) {
      const raw = syntacticallyAbsolute(saved.root);
      if (raw && !forbiddenDirReason(raw, guard) && ensureWritableDir(raw)) {
        return { path: path.resolve(raw), defaultPath: defaultRoot, custom: true, fallback: false };
      }
    }
    if (defaultRoot === fallbackRoot) {
      // Dev builds: Documents\Tellurion 工作区 is the default itself.
      ensureWritableDir(fallbackRoot);
      return { path: fallbackRoot, defaultPath: fallbackRoot, custom: false, fallback: false };
    }
    // "Next to the install folder" is only used when it is allowed and writable.
    // Per-user NSIS installs live under %LOCALAPPDATA%\Programs (inside AppData) and
    // Program Files / userData are forbidden, so those fall back to Documents\Tellurion 工作区
    // without ever attempting to write there.
    if (!forbiddenDirReason(defaultRoot, guard) && ensureWritableDir(defaultRoot)) {
      return { path: defaultRoot, defaultPath: defaultRoot, custom: false, fallback: false };
    }
    ensureWritableDir(fallbackRoot);
    return { path: fallbackRoot, defaultPath: defaultRoot, custom: false, fallback: true };
  }

  return {
    info,
    validateDir,
    setRoot(input: unknown): WorkspaceSetRootResult {
      if (input === null) {
        return writeSettings(null) ? { ok: true, info: info() } : { ok: false, code: 'STORAGE' };
      }
      const v = validateDir(input);
      if (!v.ok) return { ok: false, code: v.code };
      if (!ensureWritableDir(v.path)) return { ok: false, code: 'NOT_WRITABLE' };
      return writeSettings(v.path) ? { ok: true, info: info() } : { ok: false, code: 'STORAGE' };
    },
    createTeamFolder(teamName: string): string {
      const root = info();
      if (!ensureWritableDir(root.path)) {
        throw Object.assign(new Error('WORKSPACE_ROOT_UNWRITABLE'), { code: 'EACCES' });
      }
      const base = sanitizeFolderName(teamName);
      for (let n = 1; n <= 999; n++) {
        const full = path.join(root.path, candidateFolderName(base, n));
        try {
          f.mkdirSync(full);
          return full;
        } catch (err) {
          if (errnoCode(err) === 'EEXIST') continue;
          throw err;
        }
      }
      throw Object.assign(new Error('TEAM_FOLDER_NAME_EXHAUSTED'), { code: 'EEXIST' });
    },
  };
}
