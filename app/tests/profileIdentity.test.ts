// S175: display name must read "Tellurion" while userData stays pinned to %APPDATA%\tellurion-app
// (never the old fork's %APPDATA%\Tellurion, which is what Electron's default would pick once the
// app is named Tellurion). Pure helper tests + a source-order check on src/main/index.ts.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  APP_DISPLAY_NAME,
  USER_DATA_FOLDER,
  applyProfileIdentity,
  resolveUserDataDir,
} from '../src/main/profileIdentity';

const APP_DATA = join('C:', 'Users', 'me', 'AppData', 'Roaming');

function fakeApp() {
  const calls: Array<[string, ...unknown[]]> = [];
  return {
    calls,
    setName: vi.fn((name: string) => { calls.push(['setName', name]); }),
    getPath: vi.fn((name: string) => { calls.push(['getPath', name]); return APP_DATA; }),
    setPath: vi.fn((name: string, path: string) => { calls.push(['setPath', name, path]); }),
  };
}

describe('profile identity constants (S175)', () => {
  it('uses the display name Tellurion and the userData folder tellurion-app', () => {
    expect(APP_DISPLAY_NAME).toBe('Tellurion');
    expect(USER_DATA_FOLDER).toBe('tellurion-app');
  });

  it('never reuses the old fork / AionUi / Housemates data folder names', () => {
    const lower = USER_DATA_FOLDER.toLowerCase();
    expect(lower).not.toBe('tellurion');
    expect(lower).not.toBe('housemates');
    expect(lower).not.toBe('aionui');
    expect(USER_DATA_FOLDER).toContain('-app');
  });
});

describe('resolveUserDataDir', () => {
  it('defaults to <appData>/tellurion-app', () => {
    const dir = resolveUserDataDir(APP_DATA);
    expect(dir).toBe(join(APP_DATA, 'tellurion-app'));
    expect(dir.toLowerCase()).not.toBe(join(APP_DATA, 'tellurion').toLowerCase());
  });

  it('honours an absolute TELLURION_USERDATA override', () => {
    const override = join(process.cwd(), 'tmp-ud');
    expect(resolveUserDataDir(APP_DATA, override)).toBe(override);
  });

  it('ignores blank or relative overrides', () => {
    for (const bad of ['', '   ', 'relative/userdata', './ud']) {
      expect(resolveUserDataDir(APP_DATA, bad)).toBe(join(APP_DATA, USER_DATA_FOLDER));
    }
  });
});

describe('applyProfileIdentity', () => {
  it('sets the display name to Tellurion and pins userData to <appData>/tellurion-app', () => {
    const app = fakeApp();
    const dir = applyProfileIdentity(app, {});
    expect(dir).toBe(join(APP_DATA, 'tellurion-app'));
    expect(app.setName).toHaveBeenCalledTimes(1);
    expect(app.setName).toHaveBeenCalledWith('Tellurion');
    expect(app.setPath).toHaveBeenCalledTimes(1);
    expect(app.setPath).toHaveBeenCalledWith('userData', join(APP_DATA, 'tellurion-app'));
    // setName must happen in the same step as setPath (before it), never on its own.
    expect(app.calls[0]).toEqual(['setName', 'Tellurion']);
    expect(app.calls).toContainEqual(['setPath', 'userData', join(APP_DATA, 'tellurion-app')]);
    expect(app.calls.findIndex((c) => c[0] === 'setName')).toBeLessThan(app.calls.findIndex((c) => c[0] === 'setPath'));
  });

  it('lets an absolute TELLURION_USERDATA win while keeping the Tellurion display name', () => {
    const app = fakeApp();
    const override = join(process.cwd(), 'elsewhere');
    const dir = applyProfileIdentity(app, { TELLURION_USERDATA: override });
    expect(dir).toBe(override);
    expect(app.setName).toHaveBeenCalledWith('Tellurion');
    expect(app.setPath).toHaveBeenCalledWith('userData', override);
    expect(app.getPath).not.toHaveBeenCalled();
  });

  it('falls back to tellurion-app when TELLURION_USERDATA is relative or missing', () => {
    for (const env of [{}, { TELLURION_USERDATA: '' }, { TELLURION_USERDATA: 'relative\\ud' }]) {
      const app = fakeApp();
      expect(applyProfileIdentity(app, env)).toBe(join(APP_DATA, 'tellurion-app'));
      expect(app.setPath).toHaveBeenCalledWith('userData', join(APP_DATA, 'tellurion-app'));
    }
  });
});

describe('main/index.ts wiring (S175)', () => {
  const src = readFileSync(join(process.cwd(), 'src', 'main', 'index.ts'), 'utf8');

  it('imports and calls applyProfileIdentity before the single-instance lock and before ready', () => {
    expect(src).toContain("from './profileIdentity'");
    const call = src.indexOf('applyProfileIdentity(app)');
    expect(call).toBeGreaterThan(-1);
    expect(call).toBeLessThan(src.indexOf('app.requestSingleInstanceLock()'));
    expect(call).toBeLessThan(src.indexOf('app.whenReady()'));
  });

  it('does not call app.setPath(userData)/app.setName directly anywhere else in main/index.ts', () => {
    expect(src).not.toContain("setPath('userData'");
    expect(src).not.toContain('app.setName(');
  });
});
