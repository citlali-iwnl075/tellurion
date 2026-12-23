import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  buildGuard,
  candidateFolderName,
  createWorkspace,
  defaultRoots,
  forbiddenDirReason,
  isUncPath,
  resolveWorkspacePath,
  sanitizeFolderName,
  validateWorkspaceDir,
  WORKSPACE_ROOT_DIR_NAME,
  type WorkspaceFs,
  type WorkspaceOptions,
} from '../src/main/workspace';

const tempDirs: string[] = [];
function tempDir(prefix = 'tellurion-ws-'): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(d);
  return d;
}
afterEach(() => {
  for (const d of tempDirs.splice(0)) {
    try {
      fs.rmSync(d, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
});

const WIN_ENV = {
  SystemRoot: 'C:\\Windows',
  ProgramFiles: 'C:\\Program Files',
  'ProgramFiles(x86)': 'C:\\Program Files (x86)',
  ProgramData: 'C:\\ProgramData',
};
function winOptions(over: Partial<WorkspaceOptions> = {}): WorkspaceOptions {
  return {
    isPackaged: true,
    execPath: 'D:\\Apps\\Tellurion\\Tellurion.exe',
    userData: 'C:\\Users\\me\\AppData\\Roaming\\tellurion',
    documents: 'C:\\Users\\me\\Documents',
    home: 'C:\\Users\\me',
    platform: 'win32',
    env: WIN_ENV,
    ...over,
  };
}

// Tiny in-memory fs for the unwritable-install-folder fallback scenario.
class MemoryFs implements WorkspaceFs {
  dirs = new Set<string>();
  files = new Map<string, string>();
  failPrefix: string | null = null;
  private n(p: string): string {
    return path.resolve(p).toLowerCase();
  }
  existsSync(p: string): boolean {
    return this.dirs.has(this.n(p)) || this.files.has(this.n(p));
  }
  mkdirSync(p: string, o?: { recursive?: boolean }): unknown {
    const np = this.n(p);
    if (this.failPrefix && np.startsWith(this.n(this.failPrefix))) {
      throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
    }
    if (o?.recursive) {
      let cur = path.resolve(p);
      const parts: string[] = [];
      while (!this.dirs.has(this.n(cur))) {
        parts.push(cur);
        const up = path.dirname(cur);
        if (up === cur) break;
        cur = up;
      }
      for (const d of parts) this.dirs.add(this.n(d));
      return undefined;
    }
    if (this.dirs.has(np) || this.files.has(np)) throw Object.assign(new Error('EEXIST'), { code: 'EEXIST' });
    this.dirs.add(np);
    return undefined;
  }
  statSync(p: string): { isDirectory(): boolean } {
    const np = this.n(p);
    if (this.files.has(np)) return { isDirectory: () => false };
    if (this.dirs.has(np)) return { isDirectory: () => true };
    throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
  }
  writeFileSync(p: string, data: string): void {
    if (this.failPrefix && this.n(p).startsWith(this.n(this.failPrefix))) {
      throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
    }
    this.files.set(this.n(p), data);
  }
  unlinkSync(p: string): void {
    this.files.delete(this.n(p));
  }
  readFileSync(p: string, _enc: 'utf8'): string {
    const v = this.files.get(this.n(p));
    if (v === undefined) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    return v;
  }
  renameSync(a: string, b: string): void {
    const v = this.files.get(this.n(a));
    if (v === undefined) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    this.files.delete(this.n(a));
    this.files.set(this.n(b), v);
  }
}

describe('defaultRoots', () => {
  it('packaged: sibling of the install folder, fallback under Documents', () => {
    const roots = defaultRoots({
      isPackaged: true,
      execPath: 'D:\\Apps\\Tellurion\\Tellurion.exe',
      userData: 'C:\\Users\\me\\AppData\\Roaming\\tellurion',
      documents: 'C:\\Users\\me\\Documents',
    });
    expect(roots.defaultRoot).toBe(`D:\\Apps\\${WORKSPACE_ROOT_DIR_NAME}`);
    expect(roots.fallbackRoot).toBe(`C:\\Users\\me\\Documents\\${WORKSPACE_ROOT_DIR_NAME}`);
    // Never inside the installation folder (NSIS uninstall does RMDir /r $INSTDIR).
    expect(roots.defaultRoot.startsWith('D:\\Apps\\Tellurion\\')).toBe(false);
  });
  it('dev: no install folder, goes straight to Documents (never userData)', () => {
    const roots = defaultRoots({
      isPackaged: false,
      execPath: 'C:\\work\\tellurion\\app\\node_modules\\electron\\dist\\electron.exe',
      userData: 'C:\\Users\\me\\AppData\\Roaming\\tellurion',
      documents: 'C:\\Users\\me\\Documents',
    });
    expect(roots.defaultRoot).toBe(`C:\\Users\\me\\Documents\\${WORKSPACE_ROOT_DIR_NAME}`);
    expect(roots.fallbackRoot).toBe(`C:\\Users\\me\\Documents\\${WORKSPACE_ROOT_DIR_NAME}`);
    expect(roots.defaultRoot.startsWith('C:\\Users\\me\\AppData')).toBe(false);
  });
});

describe('sanitizeFolderName / candidateFolderName', () => {
  it('strips path-invalid chars and trailing dots/spaces', () => {
    expect(sanitizeFolderName('研发/团队: A*?')).toBe('研发团队 A');
    expect(sanitizeFolderName('  my team...  ')).toBe('my team');
    expect(sanitizeFolderName('a<b>c"d\\e|f?g*h')).toBe('abcdefgh');
    expect(sanitizeFolderName('line\nbreak\ttab')).toBe('linebreaktab');
  });
  it('empty / dots-only names fall back to 团队', () => {
    expect(sanitizeFolderName('')).toBe('团队');
    expect(sanitizeFolderName('...')).toBe('团队');
    expect(sanitizeFolderName('///')).toBe('团队');
    expect(sanitizeFolderName('   ')).toBe('团队');
  });
  it('Windows reserved device names get a suffix', () => {
    for (const name of ['CON', 'con', 'PRN', 'aux', 'NUL', 'COM1', 'com9', 'LPT1', 'con.txt']) {
      expect(sanitizeFolderName(name)).toBe(`${name}_`);
    }
    expect(sanitizeFolderName('CONSOLE')).toBe('CONSOLE');
    expect(sanitizeFolderName('COM10')).toBe('COM10');
  });
  it('caps at 60 characters without splitting surrogate pairs', () => {
    const long = '😀'.repeat(80);
    const out = sanitizeFolderName(long);
    expect(Array.from(out).length).toBe(60);
    expect(out).toBe('😀'.repeat(60));
    const trailing = `${'a'.repeat(59)}. `;
    expect(sanitizeFolderName(trailing).endsWith('.')).toBe(false);
  });
  it('dedupe suffixes keep total length <= 60', () => {
    expect(candidateFolderName('团队', 1)).toBe('团队');
    expect(candidateFolderName('团队', 2)).toBe('团队 (2)');
    expect(candidateFolderName('团队', 12)).toBe('团队 (12)');
    const long = 'a'.repeat(60);
    const second = candidateFolderName(long, 2);
    expect(Array.from(second).length).toBeLessThanOrEqual(60);
    expect(second.endsWith(' (2)')).toBe(true);
    expect(Array.from(candidateFolderName(long, 100)).length).toBeLessThanOrEqual(60);
  });
});

describe('validateWorkspaceDir / forbiddenDirReason', () => {
  const guard = buildGuard(winOptions());
  const okDir = (p: string) => ({ ok: true as const, path: p });
  const realpath = (p: string) => p;
  const isDir = () => true;

  it('accepts normal absolute folders (including the default sibling root)', () => {
    expect(validateWorkspaceDir('D:\\Work\\Team', guard, realpath, isDir)).toEqual(okDir('D:\\Work\\Team'));
    expect(validateWorkspaceDir('D:\\Apps\\Tellurion 工作区', guard, realpath, isDir)).toEqual(
      okDir('D:\\Apps\\Tellurion 工作区')
    );
    expect(validateWorkspaceDir('C:\\Users\\me\\Documents\\Tellurion 工作区', guard, realpath, isDir)).toEqual(
      okDir('C:\\Users\\me\\Documents\\Tellurion 工作区')
    );
  });
  it('rejects relative, dot segments, control chars, blanks, overlong and non-strings', () => {
    for (const bad of [
      '',
      'relative\\dir',
      'D:\\Work\\..\\Team',
      'D:\\Work\\.\\Team',
      ' D:\\Work\\Team',
      'D:\\Work\\Team ',
      'D:\\Work\nTeam',
      'D:\\Work\0Team',
      'D:\\' + 'a'.repeat(4095),
      null,
      undefined,
      42,
      {},
    ]) {
      expect(validateWorkspaceDir(bad, guard, realpath, isDir)).toEqual({ ok: false, code: 'INVALID_DIR' });
    }
  });
  it('maps missing / non-directory paths', () => {
    const missing = () => {
      throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    };
    expect(validateWorkspaceDir('D:\\Nope', guard, missing, isDir)).toEqual({ ok: false, code: 'NOT_FOUND' });
    expect(validateWorkspaceDir('D:\\File', guard, realpath, () => false)).toEqual({ ok: false, code: 'NOT_DIR' });
  });
  it('rejects system folders, drive roots, home itself and the install folder', () => {
    for (const p of [
      'D:\\',
      'C:\\',
      'C:\\Windows',
      'C:\\Windows\\System32',
      'C:\\Program Files',
      'C:\\Program Files\\Tellurion',
      'C:\\Program Files (x86)\\X',
      'C:\\ProgramData\\X',
      'C:\\Users\\me',
      'C:\\Users',
      'D:\\Apps\\Tellurion',
      'D:\\Apps\\Tellurion\\resources',
    ]) {
      expect(validateWorkspaceDir(p, guard, realpath, isDir), p).toEqual({ ok: false, code: 'SYSTEM_DIR' });
    }
  });
  it('resolves symlinks via realpath first, so a link into a system folder is rejected', () => {
    const link = 'D:\\Work\\innocent-link';
    const toWindows = (p: string) => (p === link ? 'C:\\Windows\\System32' : p);
    expect(validateWorkspaceDir(link, guard, toWindows, isDir)).toEqual({ ok: false, code: 'SYSTEM_DIR' });
    // A link pointing at a normal folder is accepted as its canonical target.
    const toWork = (p: string) => (p === link ? 'D:\\Work\\Real' : p);
    expect(validateWorkspaceDir(link, guard, toWork, isDir)).toEqual(okDir('D:\\Work\\Real'));
  });
  it('S147b: rejects dot-prefixed folders under the user profile (and everything inside them)', () => {
    for (const p of [
      'C:\\Users\\me\\.claude',
      'C:\\Users\\me\\.claude\\projects\\abc',
      'C:\\Users\\me\\.codex',
      'C:\\Users\\me\\.codex\\sessions\\x',
      'C:\\Users\\me\\.ssh',
      'C:\\Users\\me\\.ssh\\config',
      'C:\\Users\\me\\.dsh\\history',
      'C:\\Users\\me\\.config\\tellurion',
      'C:\\Users\\me\\Documents\\.hidden\\inner',
    ]) {
      expect(forbiddenDirReason(p, guard), p).toBe('HIDDEN_FOLDER');
      expect(validateWorkspaceDir(p, guard, realpath, isDir), p).toEqual({ ok: false, code: 'SYSTEM_DIR' });
    }
    // Dots that are not at the start of a segment, and normal profile folders, stay allowed.
    expect(forbiddenDirReason('C:\\Users\\me\\Documents\\my.folder', guard)).toBeNull();
    expect(forbiddenDirReason('C:\\Users\\me\\Documents\\v1.2 notes', guard)).toBeNull();
    expect(validateWorkspaceDir('C:\\Users\\me\\Documents\\my.folder', guard, realpath, isDir)).toEqual(
      okDir('C:\\Users\\me\\Documents\\my.folder')
    );
  });
  it('S147b: rejects the whole AppData tree (AppData / Roaming / Local / LocalLow)', () => {
    for (const p of [
      'C:\\Users\\me\\AppData',
      'C:\\Users\\me\\AppData\\Roaming',
      'C:\\Users\\me\\AppData\\Roaming\\SomeApp',
      'C:\\Users\\me\\AppData\\Local',
      'C:\\Users\\me\\AppData\\Local\\Temp',
      'C:\\Users\\me\\AppData\\LocalLow\\X',
    ]) {
      expect(forbiddenDirReason(p, guard), p).toBe('APP_DATA');
      expect(validateWorkspaceDir(p, guard, realpath, isDir), p).toEqual({ ok: false, code: 'SYSTEM_DIR' });
    }
  });
  it('S147b: honours APPDATA / LOCALAPPDATA env even when redirected outside home', () => {
    const redirected = buildGuard(
      winOptions({
        env: { ...WIN_ENV, APPDATA: 'E:\\Profiles\\me\\Roaming', LOCALAPPDATA: 'E:\\Profiles\\me\\Local' },
      })
    );
    expect(forbiddenDirReason('E:\\Profiles\\me\\Roaming\\App\\x', redirected)).toBe('APP_DATA');
    expect(forbiddenDirReason('E:\\Profiles\\me\\Local\\Temp', redirected)).toBe('APP_DATA');
    expect(forbiddenDirReason('E:\\Profiles\\me\\Projects', redirected)).toBeNull();
  });
  it('S147b: rejects Tellurion own userData (also when it lives outside AppData)', () => {
    expect(forbiddenDirReason('C:\\Users\\me\\AppData\\Roaming\\tellurion', guard)).toBe('USER_DATA');
    expect(forbiddenDirReason('C:\\Users\\me\\AppData\\Roaming\\tellurion\\Tellurion 工作区', guard)).toBe('USER_DATA');
    expect(validateWorkspaceDir('C:\\Users\\me\\AppData\\Roaming\\tellurion\\x', guard, realpath, isDir)).toEqual({
      ok: false,
      code: 'SYSTEM_DIR',
    });
    const custom = buildGuard(winOptions({ userData: 'D:\\TellurionData' }));
    expect(forbiddenDirReason('D:\\TellurionData', custom)).toBe('USER_DATA');
    expect(forbiddenDirReason('D:\\TellurionData\\Tellurion 工作区', custom)).toBe('USER_DATA');
    expect(forbiddenDirReason('D:\\TellurionData2', custom)).toBeNull();
  });
  it('S147b: rejects UNC network paths before realpath is called', () => {
    for (const p of ['\\\\server\\share', '\\\\server\\share\\folder', '//server/share', '//server/share/dir']) {
      expect(isUncPath(p), p).toBe(true);
      expect(forbiddenDirReason(p, guard), p).toBe('UNC_PATH');
    }
    expect(isUncPath('D:\\Work\\Team')).toBe(false);
    expect(isUncPath('\\\\?\\C:\\Work')).toBe(true);
    expect(forbiddenDirReason('\\\\?\\C:\\Work', guard)).toBe('UNC_PATH');

    let calls = 0;
    const spy = (p: string) => {
      calls += 1;
      return p;
    };
    expect(validateWorkspaceDir('\\\\server\\share\\team', guard, spy, isDir)).toEqual({ ok: false, code: 'SYSTEM_DIR' });
    expect(calls).toBe(0);
    // A local symlink whose realpath lands on a UNC share is rejected after resolution.
    const link = 'D:\\Work\\link-to-share';
    const toShare = (p: string) => (p === link ? '\\\\server\\share\\team' : p);
    expect(validateWorkspaceDir(link, guard, toShare, isDir)).toEqual({ ok: false, code: 'SYSTEM_DIR' });
  });
  it('dev builds have no install folder blacklist', () => {
    const dev = buildGuard(winOptions({ isPackaged: false, execPath: 'D:\\app\\node_modules\\electron\\dist\\electron.exe' }));
    expect(forbiddenDirReason('D:\\app\\node_modules\\electron\\dist', dev)).toBeNull();
  });
});

describe('createWorkspace: root info, fallback, workspace.json', () => {
  it('packaged default: creates the sibling 工作区 next to the install folder', () => {
    const base = tempDir();
    const installDir = path.join(base, 'Tellurion');
    fs.mkdirSync(installDir);
    const ws = createWorkspace({
      isPackaged: true,
      execPath: path.join(installDir, 'Tellurion.exe'),
      userData: path.join(base, 'userData'),
      documents: path.join(base, 'Documents'),
      home: base,
      env: WIN_ENV,
    });
    const info = ws.info();
    const expected = path.join(base, WORKSPACE_ROOT_DIR_NAME);
    expect(info.path).toBe(expected);
    expect(info.defaultPath).toBe(expected);
    expect(info.fallback).toBe(false);
    expect(info.custom).toBe(false);
    expect(fs.statSync(expected).isDirectory()).toBe(true);
    // The install folder itself is rejected even though it exists.
    expect(ws.validateDir(installDir)).toEqual({ ok: false, code: 'SYSTEM_DIR' });
    expect(ws.validateDir(expected)).toEqual({ ok: true, path: expected });
    // A team sub-folder created under this default root passes validateDir as well.
    const team = ws.createTeamFolder('研发团队');
    expect(team).toBe(path.join(expected, '研发团队'));
    expect(ws.validateDir(team)).toEqual({ ok: true, path: team });
  });

  it('falls back to Documents when the install-side folder is forbidden (Program Files)', () => {
    const mem = new MemoryFs();
    const ws = createWorkspace(
      winOptions({
        execPath: 'C:\\Program Files\\Tellurion\\Tellurion.exe',
        env: WIN_ENV,
        fs: mem,
        realpathSync: (p) => p,
      })
    );
    mem.dirs.add(path.resolve('C:\\Program Files').toLowerCase());
    mem.failPrefix = 'C:\\Program Files\\Tellurion 工作区';
    const info = ws.info();
    expect(info.defaultPath).toBe('C:\\Program Files\\Tellurion 工作区');
    expect(info.path).toBe(`C:\\Users\\me\\Documents\\${WORKSPACE_ROOT_DIR_NAME}`);
    expect(info.fallback).toBe(true);
    expect(info.custom).toBe(false);
    expect(mem.dirs.has(path.resolve(info.path).toLowerCase())).toBe(true);
    // Forbidden means "never even try there": no folder is created next to Program Files.
    expect(mem.dirs.has(path.resolve('C:\\Program Files\\Tellurion 工作区').toLowerCase())).toBe(false);
    expect(mem.files.size).toBe(0);
  });

  it('falls back to Documents when the install-side sibling exists but is not writable', () => {
    const mem = new MemoryFs();
    const ws = createWorkspace(winOptions({ env: WIN_ENV, fs: mem, realpathSync: (p) => p }));
    mem.failPrefix = 'D:\\Apps\\Tellurion 工作区';
    const info = ws.info();
    expect(info.defaultPath).toBe('D:\\Apps\\Tellurion 工作区');
    expect(info.path).toBe(`C:\\Users\\me\\Documents\\${WORKSPACE_ROOT_DIR_NAME}`);
    expect(info.fallback).toBe(true);
    expect(info.custom).toBe(false);
  });

  it('per-user NSIS install under %LOCALAPPDATA%\\Programs falls back to Documents', () => {
    const mem = new MemoryFs();
    const localAppData = 'C:\\Users\\me\\AppData\\Local';
    const env = { ...WIN_ENV, APPDATA: 'C:\\Users\\me\\AppData\\Roaming', LOCALAPPDATA: localAppData };
    const ws = createWorkspace(
      winOptions({
        execPath: `${localAppData}\\Programs\\Tellurion\\Tellurion.exe`,
        env,
        fs: mem,
        realpathSync: (p) => p,
      })
    );
    const info = ws.info();
    expect(info.defaultPath).toBe(`${localAppData}\\Programs\\Tellurion 工作区`);
    expect(info.path).toBe(`C:\\Users\\me\\Documents\\${WORKSPACE_ROOT_DIR_NAME}`);
    expect(info.fallback).toBe(true);
    expect(info.custom).toBe(false);
    expect(mem.dirs.has(path.resolve(info.path).toLowerCase())).toBe(true);
    expect(mem.dirs.has(path.resolve(`${localAppData}\\Programs\\Tellurion 工作区`).toLowerCase())).toBe(false);
    const team = ws.createTeamFolder('研发团队');
    expect(team).toBe(`${info.path}\\研发团队`);
  });

  it('dev default root is Documents\\Tellurion 工作区 (not userData)', () => {
    const mem = new MemoryFs();
    const userData = 'C:\\Users\\me\\AppData\\Roaming\\tellurion';
    const ws = createWorkspace(
      winOptions({
        isPackaged: false,
        execPath: 'D:\\app\\node_modules\\electron\\dist\\electron.exe',
        userData,
        env: WIN_ENV,
        fs: mem,
        realpathSync: (p) => p,
      })
    );
    const info = ws.info();
    expect(info.path).toBe(`C:\\Users\\me\\Documents\\${WORKSPACE_ROOT_DIR_NAME}`);
    expect(info.defaultPath).toBe(info.path);
    expect(info.fallback).toBe(false);
    expect(info.custom).toBe(false);
    expect(mem.dirs.has(path.resolve(`${userData}\\${WORKSPACE_ROOT_DIR_NAME}`).toLowerCase())).toBe(false);
    expect(ws.validateDir(info.path)).toEqual({ ok: true, path: info.path });
  });

  it('team folders auto-created under every default root pass validateDir', () => {
    const mem = new MemoryFs();
    // 1) install-side sibling (D:\Apps\Tellurion -> D:\Apps\Tellurion 工作区)
    const packaged = createWorkspace(winOptions({ env: WIN_ENV, fs: mem, realpathSync: (p) => p }));
    const rootA = packaged.info().path;
    expect(rootA).toBe(`D:\\Apps\\${WORKSPACE_ROOT_DIR_NAME}`);
    expect(packaged.info().fallback).toBe(false);
    const folderA = packaged.createTeamFolder('研发团队');
    expect(folderA).toBe(`${rootA}\\研发团队`);
    expect(packaged.validateDir(folderA)).toEqual({ ok: true, path: folderA });

    // 2) Documents fallback (Program Files install)
    const mem2 = new MemoryFs();
    const docsWs = createWorkspace(
      winOptions({
        execPath: 'C:\\Program Files\\Tellurion\\Tellurion.exe',
        env: WIN_ENV,
        fs: mem2,
        realpathSync: (p) => p,
      })
    );
    const rootB = docsWs.info().path;
    expect(rootB).toBe(`C:\\Users\\me\\Documents\\${WORKSPACE_ROOT_DIR_NAME}`);
    expect(docsWs.info().fallback).toBe(true);
    const folderB = docsWs.createTeamFolder('研发团队');
    expect(folderB).toBe(`${rootB}\\研发团队`);
    expect(docsWs.validateDir(folderB)).toEqual({ ok: true, path: folderB });

    // 3) dev default (Documents)
    const mem3 = new MemoryFs();
    const devWs = createWorkspace(
      winOptions({ isPackaged: false, execPath: 'D:\\app\\electron.exe', env: WIN_ENV, fs: mem3, realpathSync: (p) => p })
    );
    expect(devWs.info().path).toBe(rootB);
    const folderC = devWs.createTeamFolder('研发团队');
    expect(devWs.validateDir(folderC)).toEqual({ ok: true, path: folderC });
  });

  it('setRoot persists to workspace.json, survives reload, recreates deleted root, resets with null', () => {
    const base = tempDir();
    const userData = path.join(base, 'userData');
    const opts: WorkspaceOptions = {
      isPackaged: false,
      execPath: path.join(base, 'electron.exe'),
      userData,
      documents: path.join(base, 'Documents'),
      home: base,
      env: WIN_ENV,
    };
    const custom = path.join(base, 'MyWork');
    const defaultRoot = path.join(base, 'Documents', WORKSPACE_ROOT_DIR_NAME);
    fs.mkdirSync(custom);
    const ws = createWorkspace(opts);
    expect(ws.info().path).toBe(defaultRoot);

    const set = ws.setRoot(custom);
    expect(set.ok).toBe(true);
    if (set.ok) {
      expect(set.info.path).toBe(custom);
      expect(set.info.custom).toBe(true);
      expect(set.info.fallback).toBe(false);
    }
    const saved = JSON.parse(fs.readFileSync(path.join(userData, 'workspace.json'), 'utf8'));
    expect(saved).toEqual({ version: 1, root: custom });

    // A fresh instance reads the custom root back.
    const ws2 = createWorkspace(opts);
    expect(ws2.info().path).toBe(custom);
    expect(ws2.info().custom).toBe(true);

    // If the saved folder was deleted it gets recreated on demand.
    fs.rmSync(custom, { recursive: true, force: true });
    expect(ws2.info().path).toBe(custom);
    expect(fs.statSync(custom).isDirectory()).toBe(true);

    // Corrupt workspace.json is treated as "not set" (default root).
    fs.writeFileSync(path.join(userData, 'workspace.json'), '{not json');
    expect(ws2.info().path).toBe(defaultRoot);
    expect(ws2.info().custom).toBe(false);

    // Reset to default writes root:null.
    fs.writeFileSync(path.join(userData, 'workspace.json'), JSON.stringify({ version: 1, root: custom }));
    const reset = ws2.setRoot(null);
    expect(reset.ok).toBe(true);
    expect(ws2.info().custom).toBe(false);
    expect(ws2.info().path).toBe(defaultRoot);
    expect(JSON.parse(fs.readFileSync(path.join(userData, 'workspace.json'), 'utf8')).root).toBeNull();

    // Invalid / forbidden roots are rejected and the setting is untouched.
    if (process.platform === 'win32') {
      expect(ws2.setRoot('C:\\Windows')).toEqual({ ok: false, code: 'SYSTEM_DIR' });
    }
    expect(ws2.setRoot('relative')).toEqual({ ok: false, code: 'INVALID_DIR' });
    expect(ws2.setRoot(123)).toEqual({ ok: false, code: 'INVALID_DIR' });
    expect(ws2.setRoot(path.join(base, 'missing-dir'))).toEqual({ ok: false, code: 'NOT_FOUND' });

    // S147b: dot-prefixed folders under home, the AppData tree, Tellurion userData and UNC are rejected too.
    const hidden = path.join(base, '.hidden-folder');
    fs.mkdirSync(hidden);
    expect(ws2.setRoot(hidden)).toEqual({ ok: false, code: 'SYSTEM_DIR' });
    const appData = path.join(base, 'AppData', 'Roaming');
    fs.mkdirSync(appData, { recursive: true });
    expect(ws2.setRoot(appData)).toEqual({ ok: false, code: 'SYSTEM_DIR' });
    const ownUserData = path.join(userData, WORKSPACE_ROOT_DIR_NAME);
    fs.mkdirSync(ownUserData, { recursive: true });
    expect(ws2.setRoot(ownUserData)).toEqual({ ok: false, code: 'SYSTEM_DIR' });
    if (process.platform === 'win32') {
      expect(ws2.setRoot('\\\\server\\share\\team')).toEqual({ ok: false, code: 'SYSTEM_DIR' });
    }
    expect(ws2.info().custom).toBe(false);
    expect(JSON.parse(fs.readFileSync(path.join(userData, 'workspace.json'), 'utf8')).root).toBeNull();
  });

  it('createTeamFolder: sanitizes, dedupes with (2) (3) and treats existing files as taken', () => {
    const base = tempDir();
    const userData = path.join(base, 'userData');
    const ws = createWorkspace({
      isPackaged: false,
      execPath: path.join(base, 'electron.exe'),
      userData,
      documents: path.join(base, 'Documents'),
      home: base,
      env: WIN_ENV,
    });
    const root = ws.info().path;
    const first = ws.createTeamFolder('研发/团队');
    expect(first).toBe(path.join(root, '研发团队'));
    expect(fs.statSync(first).isDirectory()).toBe(true);
    const second = ws.createTeamFolder('研发/团队');
    expect(second).toBe(path.join(root, '研发团队 (2)'));
    expect(fs.statSync(second).isDirectory()).toBe(true);
    const third = ws.createTeamFolder('研发/团队');
    expect(third).toBe(path.join(root, '研发团队 (3)'));
    // An existing plain file with the target name also forces the next suffix.
    fs.writeFileSync(path.join(root, '名字'), 'x');
    expect(ws.createTeamFolder('名字')).toBe(path.join(root, '名字 (2)'));
    // Reserved Windows device name.
    expect(ws.createTeamFolder('CON')).toBe(path.join(root, 'CON_'));
    // Empty name -> 团队.
    expect(ws.createTeamFolder('')).toBe(path.join(root, '团队'));
  });

  it('createTeamFolder throws when the root cannot be created/written', () => {
    const mem = new MemoryFs();
    const ws = createWorkspace(
      winOptions({
        execPath: 'C:\\Program Files\\Tellurion\\Tellurion.exe',
        env: WIN_ENV,
        fs: mem,
        realpathSync: (p) => p,
      })
    );
    mem.failPrefix = 'C:\\Program Files\\Tellurion 工作区';
    mem.dirs.add(path.resolve('C:\\Program Files').toLowerCase());
    // Fallback root under Documents is writable, so creation lands there.
    const folder = ws.createTeamFolder('实验室');
    expect(folder).toBe(`C:\\Users\\me\\Documents\\${WORKSPACE_ROOT_DIR_NAME}\\实验室`);
    // When even the fallback fails, creation throws instead of writing into Program Files.
    mem.failPrefix = 'C:\\';
    expect(() => ws.createTeamFolder('实验室')).toThrow();
    expect(mem.dirs.has(path.resolve('C:\\Program Files\\Tellurion 工作区').toLowerCase())).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// S160: direct unit tests for resolveWorkspacePath (before this there was no
// direct coverage of the path fence; only providersWorkspaceStream/real CLI).
// ---------------------------------------------------------------------------
describe('resolveWorkspacePath', () => {
  it('rejects an unreadable or replaced canonical root', () => {
    for (const realpathSync of [() => { throw Error('unreadable'); }, () => '/other']) {
      expect(resolveWorkspacePath('/ws', 'a', { platform: 'linux', realpathSync })).toEqual({ ok: false, code: 'BAD_PATH' });
    }
  });

  interface FakeFsEntries {
    existing?: string[];
    links?: Record<string, string>;
    real?: Record<string, string>;
    readlinkErrors?: string[];
    caseInsensitive?: boolean;
  }
  function fakeFs(entries: FakeFsEntries) {
    const ci = entries.caseInsensitive === true;
    const k = (s: string) => (ci ? s.toLowerCase() : s);
    const existing = new Set((entries.existing ?? []).map(k));
    const links = new Map(Object.entries(entries.links ?? {}).map(([a, b]) => [k(a), b]));
    const real = new Map(Object.entries(entries.real ?? {}).map(([a, b]) => [k(a), b]));
    return {
      realpathSync: (p: string) => real.get(k(p)) ?? p,
      existsSync: (p: string) => existing.has(k(p)),
      lstatSync: (p: string) => ({ isSymbolicLink: () => links.has(k(p)) }),
      readlinkSync: (p: string) => {
        if ((entries.readlinkErrors ?? []).some((e) => k(e) === k(p))) {
          throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
        }
        const t = links.get(k(p));
        if (t === undefined) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
        return t;
      },
    };
  }
  const posixBase = () =>
    fakeFs({ existing: ['/', '/ws'], real: { '/': '/', '/ws': '/ws' } });

  it('accepts relative and absolute paths inside the root', () => {
    const o = posixBase();
    expect(resolveWorkspacePath('/ws', 'docs/plan.md', { platform: 'linux', ...o })).toEqual({
      ok: true,
      rel: 'docs/plan.md',
      abs: '/ws/docs/plan.md',
    });
    expect(resolveWorkspacePath('/ws', '/ws/lib/a.ts', { platform: 'linux', ...o })).toEqual({
      ok: true,
      rel: 'lib/a.ts',
      abs: '/ws/lib/a.ts',
    });
  });

  it('folds ".." only when it stays inside the root; leaves otherwise', () => {
    const o = posixBase();
    expect(resolveWorkspacePath('/ws', 'docs/../src/a.ts', { platform: 'linux', ...o })).toMatchObject({
      ok: true,
      rel: 'src/a.ts',
    });
    expect(resolveWorkspacePath('/ws', '../outside.txt', { platform: 'linux', ...o })).toEqual({
      ok: false,
      code: 'OUTSIDE_WORKSPACE',
    });
    expect(resolveWorkspacePath('/ws', 'docs/../../outside.txt', { platform: 'linux', ...o })).toEqual({
      ok: false,
      code: 'OUTSIDE_WORKSPACE',
    });
  });

  it('rejects absolute paths outside, sibling prefixes, the root itself, UNC and bad input', () => {
    const o = posixBase();
    const run = (raw: unknown) => resolveWorkspacePath('/ws', raw, { platform: 'linux', ...o });
    expect(run('/etc/passwd')).toEqual({ ok: false, code: 'OUTSIDE_WORKSPACE' });
    expect(run('/ws2/a.md')).toEqual({ ok: false, code: 'OUTSIDE_WORKSPACE' });
    expect(run('.')).toEqual({ ok: false, code: 'BAD_PATH' });
    expect(run('')).toEqual({ ok: false, code: 'BAD_PATH' });
    expect(run('a\u0000b')).toEqual({ ok: false, code: 'BAD_PATH' });
    expect(run('//server/share/x')).toEqual({ ok: false, code: 'BAD_PATH' });
    expect(run('\\\\server\\share\\x')).toEqual({ ok: false, code: 'BAD_PATH' });
    expect(run(42)).toEqual({ ok: false, code: 'BAD_PATH' });
    expect(run('a'.repeat(5000))).toEqual({ ok: false, code: 'BAD_PATH' });
    expect(resolveWorkspacePath('relative/root', 'a.md', { platform: 'linux', ...o })).toEqual({
      ok: false,
      code: 'BAD_PATH',
    });
  });

  it('rejects an existing symlink whose realpath is outside the root', () => {
    const o = fakeFs({
      existing: ['/ws', '/ws/link'],
      real: { '/ws': '/ws', '/ws/link': '/outside/secret.txt' },
    });
    expect(resolveWorkspacePath('/ws', 'link', { platform: 'linux', ...o })).toEqual({
      ok: false,
      code: 'OUTSIDE_WORKSPACE',
    });
  });

  it('S160: rejects a dangling symlink pointing outside (a write would follow it)', () => {
    // Before S160 existsSync('/ws/escape') was false -> nearest existing ancestor '/ws' ->
    // '/ws/escape' passed the prefix check (ok:true). Now the link target is resolved.
    const o = fakeFs({
      existing: ['/ws', '/outside'],
      real: { '/ws': '/ws', '/outside': '/outside' },
      links: { '/ws/escape': '/outside/new.txt' },
    });
    expect(resolveWorkspacePath('/ws', 'escape', { platform: 'linux', ...o })).toEqual({
      ok: false,
      code: 'OUTSIDE_WORKSPACE',
    });
    // Same when the reported path is a missing child hanging off the dangling link.
    expect(resolveWorkspacePath('/ws', 'escape/sub/file.txt', { platform: 'linux', ...o })).toEqual({
      ok: false,
      code: 'OUTSIDE_WORKSPACE',
    });
  });

  it('S160: follows relative and chained dangling links', () => {
    const inside = fakeFs({
      existing: ['/ws'],
      real: { '/ws': '/ws' },
      links: { '/ws/link': 'docs/new.md' },
    });
    expect(resolveWorkspacePath('/ws', 'link', { platform: 'linux', ...inside })).toEqual({
      ok: true,
      rel: 'docs/new.md',
      abs: '/ws/docs/new.md',
    });
    const outside = fakeFs({
      existing: ['/ws', '/outside'],
      real: { '/ws': '/ws', '/outside': '/outside' },
      links: { '/ws/a': '/ws/b', '/ws/b': '/outside/x.txt' },
    });
    expect(resolveWorkspacePath('/ws', 'a', { platform: 'linux', ...outside })).toEqual({
      ok: false,
      code: 'OUTSIDE_WORKSPACE',
    });
  });

  it('S160: fails closed on symlink loops and unreadable links', () => {
    const loop = fakeFs({
      existing: ['/ws'],
      real: { '/ws': '/ws' },
      links: { '/ws/a': '/ws/b', '/ws/b': '/ws/a' },
    });
    expect(resolveWorkspacePath('/ws', 'a', { platform: 'linux', ...loop })).toEqual({
      ok: false,
      code: 'BAD_PATH',
    });
    const unreadable = fakeFs({
      existing: ['/ws'],
      real: { '/ws': '/ws' },
      links: { '/ws/a': '/ws/b' },
      readlinkErrors: ['/ws/a'],
    });
    expect(resolveWorkspacePath('/ws', 'a', { platform: 'linux', ...unreadable })).toEqual({
      ok: false,
      code: 'BAD_PATH',
    });
  });

  it('normalises Unicode to NFC for the rel path', () => {
    const o = posixBase();
    expect(resolveWorkspacePath('/ws', 'docs/cafe\u0301.md', { platform: 'linux', ...o })).toMatchObject({
      ok: true,
      rel: 'docs/caf\u00e9.md',
    });
  });

  it('Windows: case-insensitive containment, sibling prefix, UNC and links to outside', () => {
    const root = 'C:\\Work\\Team';
    const o = fakeFs({
      existing: ['C:\\', root, 'C:\\Work\\Team\\j', 'D:\\Other'],
      real: {
        'C:\\': 'C:\\',
        [root]: root,
        'C:\\Work\\Team\\j': 'D:\\Other\\x.txt',
        'D:\\Other': 'D:\\Other',
      },
      links: { 'C:\\Work\\Team\\dangling': 'D:\\Other\\new.txt' },
      caseInsensitive: true,
    });
    const opts = { platform: 'win32' as const, ...o };
    expect(resolveWorkspacePath(root, 'Docs\\Plan.MD', opts)).toEqual({
      ok: true,
      rel: 'Docs/Plan.MD',
      abs: 'C:\\Work\\Team\\Docs\\Plan.MD',
    });
    expect(resolveWorkspacePath(root, 'c:\\WORK\\team\\sub\\a.md', opts)).toEqual({
      ok: true,
      rel: 'sub/a.md',
      abs: 'C:\\Work\\Team\\sub\\a.md',
    });
    expect(resolveWorkspacePath(root, '..\\Team2\\x.txt', opts)).toEqual({ ok: false, code: 'OUTSIDE_WORKSPACE' });
    expect(resolveWorkspacePath(root, 'C:\\Work\\Team2\\x.txt', opts)).toEqual({ ok: false, code: 'OUTSIDE_WORKSPACE' });
    expect(resolveWorkspacePath(root, '\\\\server\\share\\x', opts)).toEqual({ ok: false, code: 'BAD_PATH' });
    // Existing junction to an outside file, and dangling junction to an outside file.
    expect(resolveWorkspacePath(root, 'j', opts)).toEqual({ ok: false, code: 'OUTSIDE_WORKSPACE' });
    expect(resolveWorkspacePath(root, 'dangling', opts)).toEqual({ ok: false, code: 'OUTSIDE_WORKSPACE' });
  });
});
