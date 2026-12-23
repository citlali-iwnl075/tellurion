// @vitest-environment node
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createProviderStore, scriptFromShim, usablePath, type Crypto } from '../src/main/providerStore';

// Reversible stand-in for safeStorage; real encryption is Windows DPAPI.
const crypto: Crypto = {
  available: () => true,
  encrypt: (t) => Buffer.from([...t].reverse().join(''), 'utf8'),
  decrypt: (b) => [...b.toString('utf8')].reverse().join(''),
};
const SHIM = '@ECHO off\r\nendLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\node_modules\\@openai\\codex\\bin\\codex.js" %*\r\n';

let dir: string;
let bin: string;
let npm: string;
let native: string;
let wrapper: string;
const make = (extra: Partial<Parameters<typeof createProviderStore>[0]> = {}) =>
  createProviderStore({ file: join(dir, 'providers.json'), crypto, platform: 'win32', env: { PATH: `${bin};${npm}`, USERPROFILE: dir }, ...extra });

describe('provider store', () => {
  beforeEach(async () => {
    const base = join(tmpdir(), 'tellurion-test');
    await mkdir(base, { recursive: true });
    dir = await mkdtemp(join(base, 'providers-'));
    bin = join(dir, 'bin');
    npm = join(dir, 'npm');
    await mkdir(bin, { recursive: true });
    await mkdir(join(npm, 'node_modules', '@openai', 'codex', 'bin'), { recursive: true });
    await writeFile(join(bin, 'claude.exe'), '');
    await writeFile(join(npm, 'codex.cmd'), SHIM);
    wrapper = join(npm, 'node_modules', '@openai', 'codex', 'bin', 'codex.js');
    await writeFile(wrapper, '');
    native = join(dirname(dirname(wrapper)), 'node_modules', '@openai', 'codex-win32-' + process.arch,
      'vendor', (process.arch === 'arm64' ? 'aarch64' : 'x86_64') + '-pc-windows-msvc', 'bin', 'codex.exe');
    await mkdir(dirname(native), { recursive: true });
    await writeFile(native, '');
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('finds an .exe on PATH and resolves the npm Codex shim to the native binary', () => {
    const s = make();
    const v = Object.fromEntries(s.views().map((x) => [x.id, x]));
    expect(v.claude).toMatchObject({ path: join(bin, 'claude.exe'), source: 'detected', kind: 'cli' });
    expect(v.codex).toMatchObject({ path: native, source: 'detected' });
    expect(s.providers.codex?.path).toBe(native);
    expect(v.gemini).toMatchObject({ path: null, source: null });
    expect(v.deepseek).toMatchObject({ kind: 'api', hasKey: false, billing: 'api' });
    expect(s.providers.claude).toEqual({ billing: 'subscription', path: join(bin, 'claude.exe') });
    expect(s.providers.gemini).toEqual({ billing: 'subscription' });
  });

  it('resolves saved codex.js without writing settings and never falls back to launching it', async () => {
    const file = join(dir, 'providers.json');
    const saved = JSON.stringify({ codex: { path: wrapper, model: 'gpt-6.3-astra', effort: 'persistent' } });
    await writeFile(file, saved);
    const s = make();
    expect(s.views().find(v => v.id === 'codex')).toMatchObject({ path: native, source: 'custom' });
    expect(s.providers.codex).toMatchObject({ path: native, effort: 'persistent' });
    expect(await readFile(file, 'utf8')).toBe(saved);
    await rm(native);
    const incomplete = make();
    expect(incomplete.providers.codex?.path).toBeUndefined();
    expect(incomplete.setPath('codex', wrapper)).toBe(false);
    expect(incomplete.setPath('codex', join(npm, 'codex.cmd'))).toBe(false);
    const standalone = join(bin, 'codex.exe');
    await writeFile(standalone, '');
    expect(make().providers.codex?.path).toBe(standalone);
  });

  it('accepts a picked program, never a .bat, and can go back to automatic', async () => {
    const s = make();
    const gemini = join(dir, 'tools', 'agy.EXE');
    await mkdir(join(dir, 'tools'));
    await writeFile(gemini, '');
    await writeFile(join(dir, 'tools', 'gemini.bat'), '');
    expect(s.setPath('gemini', join(dir, 'tools', 'gemini.bat'))).toBe(false);
    expect(s.setPath('gemini', join(dir, 'tools', 'missing.exe'))).toBe(false);
    expect(s.setPath('gemini', gemini)).toBe(true);
    expect(s.views().find((x) => x.id === 'gemini')).toMatchObject({ path: gemini, source: 'custom' });
    // A picked .cmd shim is stored as the script it runs.
    expect(s.setPath('codex', join(npm, 'codex.cmd'))).toBe(true);
    expect(s.providers.codex?.path).toBe(native);
    expect(make().providers.codex?.path).toBe(native);
    expect(s.views().find((x) => x.id === 'codex')!.source).toBe('custom');
    expect(s.setPath('gemini', null)).toBe(true);
    expect(s.views().find((x) => x.id === 'gemini')!.path).toBeNull();
    expect(s.setPath('deepseek', gemini)).toBe(false);
  });

  it('replaces legacy Gemini executables with Antigravity on PATH or in LocalAppData', async () => {
    const legacy = join(bin, 'gemini.exe');
    await writeFile(legacy, '');
    await writeFile(join(dir, 'providers.json'), JSON.stringify({ gemini: { path: legacy } }));
    expect(make().providers.gemini?.path).toBeUndefined();
    expect(make().setPath('gemini', legacy)).toBe(false);
    await writeFile(join(bin, 'agy.exe'), '');
    expect(make({ env: { PATH: bin } }).providers.gemini?.path).toBe(join(bin, 'agy.exe'));
    const install = join(dir, 'agy', 'bin');
    await mkdir(install, { recursive: true });
    await writeFile(join(install, 'agy.exe'), '');
    const s = make({ env: { PATH: bin, LOCALAPPDATA: dir } });
    expect(s.views().find(v => v.id === 'gemini')).toMatchObject({ path: join(install, 'agy.exe'), source: 'detected' });
    expect(s.providers.gemini?.path).toBe(join(install, 'agy.exe'));
  });

  it('stores the API key encrypted, hands it only to the dispatcher, and updates the same object', async () => {
    const s = make();
    const live = s.providers;
    expect(s.setApiKey('deepseek', 'short')).toBe(false);
    expect(s.setApiKey('claude', 'sk-0123456789abcdef')).toBe(false);
    expect(s.setApiKey('deepseek', '  sk-0123456789abcdef  ')).toBe(true);
    expect(s.providers).toBe(live);
    expect(live.deepseek).toMatchObject({ apiKey: 'sk-0123456789abcdef', billing: 'api' });
    expect(JSON.stringify(s.views())).not.toContain('sk-0123456789abcdef');
    const onDisk = await readFile(join(dir, 'providers.json'), 'utf8');
    expect(onDisk).not.toContain('sk-0123456789abcdef');
    // Survives a restart.
    expect(make().providers.deepseek!.apiKey).toBe('sk-0123456789abcdef');
    expect(s.setApiKey('deepseek', null)).toBe(true);
    expect(live.deepseek!.apiKey).toBeUndefined();
  });

  it('refuses to store a key when encryption is unavailable', () => {
    const s = make({ crypto: { ...crypto, available: () => false } });
    expect(s.setApiKey('deepseek', 'sk-0123456789abcdef')).toBe(false);
  });

  it.each(['max', 'ultra', 'persistent'])('persists the exact Codex effort %s across reloads', (effort) => {
    const s = make();
    const codex = { model: 'gpt-6.3-astra', effort };
    expect(s.setDefaults({ codex })).toBe(true);
    expect(s.providers.codex).toMatchObject(codex);
    expect(make().providers.codex).toMatchObject(codex);
    expect(s.setDefaults({ codex: { effort: 'unknown' } })).toBe(false);
    expect(s.setDefaults({ gemini: { effort: 'persistent' } })).toBe(false);
    expect(s.providers.codex).toMatchObject(codex);
  });

  it('persists ultracode for Claude only', () => {
    const s = make();
    const claude = { model: 'fable', effort: 'ultracode' };
    expect(s.setDefaults({ claude })).toBe(true);
    expect(make().providers.claude).toMatchObject(claude);
    for (const id of ['codex', 'gemini', 'deepseek']) {
      expect(s.setDefaults({ [id]: { effort: 'ultracode' } })).toBe(false);
    }
  });

  it('keeps default model and effort, validated like the dispatcher', () => {
    const s = make();
    expect(s.setDefaults({ claude: { model: 'opus', effort: 'high' }, deepseek: { model: 'deepseek-flash', effort: 'max' } })).toBe(true);
    expect(s.providers.claude).toMatchObject({ model: 'opus', effort: 'high' });
    expect(s.providers.deepseek).toMatchObject({ model: 'deepseek-flash', effort: 'max' });
    expect(s.setDefaults({ claude: { model: 'opus; rm -rf' } })).toBe(false);
    expect(s.setDefaults({ claude: { effort: 'ultra' } })).toBe(false);
    expect(s.providers.claude!.model).toBe('opus');
    expect(s.setDefaults({ claude: { model: null } })).toBe(true);
    expect(s.providers.claude!.model).toBeUndefined();
  });
});

describe('helpers', () => {
  it('reads the script out of an npm shim', () => {
    expect(scriptFromShim('C:\\npm\\codex.cmd', SHIM)).toBe(join('C:\\npm', 'node_modules\\@openai\\codex\\bin\\codex.js'));
    expect(scriptFromShim('C:\\npm\\x.cmd', '@echo hi')).toBeNull();
  });
  it('only allows what the dispatcher can start', () => {
    expect(usablePath('C:\\a\\claude.exe', 'win32')).toBe(true);
    expect(usablePath('C:\\a\\gemini.js', 'win32')).toBe(true);
    expect(usablePath('C:\\a\\codex.cmd', 'win32')).toBe(false);
    expect(usablePath('C:\\a\\run.ps1', 'win32')).toBe(false);
    expect(usablePath('relative\\claude.exe', 'win32')).toBe(false);
    expect(usablePath('/usr/local/bin/claude', 'linux')).toBe(true);
  });
});
