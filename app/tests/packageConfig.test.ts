// @vitest-environment node
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const require = createRequire(import.meta.url);
const packaging = require('../scripts/package-config.cjs');
const appDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// S90: package-win.cjs used to keep its own inline electron-builder config and drifted from
// electron-builder.yml when S41 added the knowledgeMcp entry. The yml is now the single source
// of truth; these tests fail if the script stops reading files / asarUnpack / extraResources
// from it, or if the yml changes without the expected translation.
describe('package-win.cjs shares its builder config with electron-builder.yml', () => {
  const yml = packaging.loadBuilderYml();
  const licenses = path.join(appDir, 'stage', 'THIRD_PARTY_LICENSES.txt');
  const inline = packaging.builderConfig({ output: path.join(appDir, 'dist-test'), licenses });

  it('uses the same files and asarUnpack lists', () => {
    expect(inline.files).toEqual(yml.files);
    expect(inline.asarUnpack).toEqual(yml.asarUnpack);
  });

  it('resolves every extraResources mapping from the yml and stages only the generated licenses', () => {
    const expected = yml.extraResources.map((item: { from: string; to: string }) => ({
      ...item,
      from: item.to === 'THIRD_PARTY_LICENSES.txt' ? licenses : path.resolve(appDir, item.from),
    }));
    expect(inline.extraResources).toEqual(expected);
  });

  it('ships the project license, notices and dependency texts exactly once', () => {
    const direct = packaging.builderConfig({ output: 'dist-test' });
    for (const name of ['LICENSE', 'THIRD_PARTY_NOTICES.md', 'THIRD_PARTY_LICENSES.txt']) {
      const from = name.endsWith('.txt') ? path.join(appDir, 'dist', name) : path.resolve(appDir, '..', name);
      const matching = (items: { to: string }[]) => items.filter(item => item.to === name);
      expect(matching(direct.extraResources)).toEqual([{ from, to: name }]);
      expect(matching(inline.extraResources)).toEqual([{ from: name.endsWith('.txt') ? licenses : from, to: name }]);
    }
  });

  it('includes runtime notices beyond top-level licenses and labels the MIT fallback', () => {
    const body = packaging.runtimeNotices().join('\n');
    for (const part of ['@capacitor/core', '@capacitor/android', '@capacitor/ios', 'tslib', 'electron-updater',
      'Vladimir Krivosheev', 'Drifty Co.', 'Paul Miller', 'Adobe Systems Incorporated', 'Mozilla Foundation',
      'react-dom', 'scheduler', 'Permission is hereby granted']) expect(body).toContain(part);
    expect(body).not.toMatch(/^npm \/ (?:@napi-rs\/canvas|@capacitor\/cli)/m);
  });

  it('does not substitute a copyright file for a missing license', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'license-'));
    try {
      writeFileSync(path.join(dir, 'CopyrightNotice.txt'), 'owner');
      const { documents } = require('../scripts/third-party-licenses.cjs');
      expect(() => documents(dir, 'fixture')).toThrow('Missing license for fixture');
      writeFileSync(path.join(dir, 'LICENSE'), 'terms');
      expect(documents(dir, 'fixture').join(' ')).toContain('owner');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('keeps the S41 knowledge MCP outputs in the shared config', () => {
    expect(yml.asarUnpack).toContain('out/main/chunks/*.js');
    expect(yml.extraResources).toEqual(expect.arrayContaining([
      { from: 'out/main/knowledgeMcp.js', to: 'mcp/knowledgeMcp.js' },
      { from: 'out/main/chunks', to: 'mcp/chunks' },
    ]));
    expect(inline.extraResources).toEqual(expect.arrayContaining([
      { from: path.join(appDir, 'out/main/knowledgeMcp.js'), to: 'mcp/knowledgeMcp.js' },
      { from: path.join(appDir, 'out/main/chunks'), to: 'mcp/chunks' },
    ]));
    expect(inline.extraResources).toEqual(expect.arrayContaining([
      { from: path.join(appDir, '..', 'service', 'target', 'release', 'tellurion-service.exe'), to: 'tellurion-service.exe' },
    ]));
  });
});

const verify = require('../scripts/package-verify.cjs');
const names = ['knowledgeMcp.js', 'teamStatusMcp.js', 'imageGenMcp.js', 'crossTeamMcp.js', 'teamDispatchMcp.js', 'appToolsMcp.js', 'videoGenMcp.js', 'mailCalendarMcp.js'];
const chunk = 'out/main/chunks/index-12345678.js';
const output = ['out/main/index.js', 'out/preload/index.js', 'out/renderer/index.html', ...names.map(n => 'out/main/' + n), chunk];
const resources = [...names.map(n => 'mcp/' + n), 'mcp/chunks/index-12345678.js'];

describe('portable package verification', () => {
  it('uses a native service and ad-hoc signed, unpublished Mac config without Windows-only resources', () => {
    const binary = path.resolve(appDir, 'native', 'tellurion-service');
    const cfg = packaging.macConfig({ output: 'mac', binary, licenses: 'notices' });
    expect(cfg.mac).toMatchObject({ identity: '-', hardenedRuntime: false, notarize: false });
    expect(cfg.publish).toBeNull();
    const paths = new Map(cfg.extraResources.map((r: { from: string; to: string }) => [r.to, r.from]));
    expect(paths.get('tellurion-service')).toBe(binary);
    expect(paths.has('app.png')).toBe(true);
    expect(paths.has('tellurion-service.exe')).toBe(false);
    expect(paths.has('src/main/stt/whisper_worker.py')).toBe(false);
    const data = JSON.stringify({ reason: 'compiler-artifact', target: { name: 'tellurion-service', kind: ['bin'] }, executable: binary });
    expect(verify.serviceArtifact(data, true)).toBe(binary);
    expect(() => verify.serviceArtifact(data)).toThrow();
  });

  it('accepts all six exact entries, including the resource mappings in the yml', () => {
    expect(output.every(file => verify.buildFile(file))).toBe(true);
    expect(verify.requiredChunks(new Set(output))).toEqual([chunk]);
    const mapped = packaging.loadBuilderYml().extraResources.map(({to}: {to: string}) => to)
      .filter((to: string) => to !== 'mcp/chunks');
    verify.verifyMcp([...mapped, resources.at(-1)], [chunk]);
  });

  it.each(names)('rejects a missing %s at either stage', name => {
    expect(() => verify.requiredChunks(new Set(output.filter(file => !file.endsWith(name))))).toThrow(/Missing/);
    expect(() => verify.verifyMcp(resources.filter(file => !file.endsWith(name)), [chunk])).toThrow(/Missing/);
  });

  it('rejects an extra script at either stage', () => {
    expect(verify.buildFile('out/main/otherMcp.js')).toBe(false);
    expect(() => verify.verifyMcp([...resources, 'mcp/otherMcp.js'], [chunk])).toThrow(/Unexpected/);
  });

  it('rejects missing shared chunks, including a partial copy', () => {
    expect(() => verify.requiredChunks(new Set(output.slice(0, -1)))).toThrow(/Missing/);
    expect(() => verify.verifyMcp(resources, [chunk, 'out/main/chunks/mcpServer-12345678.js'])).toThrow(/Missing/);
  });

  it('uses only the reported binary, including a custom Cargo target', () => {
    const exe = path.resolve(appDir, 'custom-target', 'release', 'tellurion-service.exe');
    const record = JSON.stringify({reason: 'compiler-artifact', target: {name: 'tellurion-service', kind: ['bin']}, executable: exe});
    expect(verify.serviceArtifact(record + '\n{"reason":"build-finished"}')).toBe(exe);
    expect(() => verify.serviceArtifact('{}')).toThrow(/Missing/);
    expect(() => verify.serviceArtifact(record + '\n' + record)).toThrow(/ambiguous/);
  });

  it('checks binary, UTF-16, notice and script contents without echoing private values', () => {
    for (const name of ['app.ico', 'tellurion-service.exe', 'THIRD_PARTY_LICENSES.txt', 'LICENSE', 'THIRD_PARTY_NOTICES.md', 'src/main/stt/whisper_worker.py']) {
      for (const enc of ['utf8', 'utf16le'] as const) {
        const bytes = Buffer.concat([Buffer.from([1]), Buffer.from('C:/Users/example', enc)]);
        expect(() => verify.checkText(bytes, name)).toThrow('Review content of ' + name);
      }
    }
  });

  it('rejects personal demo labels and build paths in the packaged output', () => {
    // Private labels stay out of this source too: build them from parts.
    const legacyName = String.fromCodePoint(0x5c0f, 0x831c);
    const escaped = '\\u5C0F\\u831C';
    const legacyMail = [String.fromCodePoint(0x78, 0x69, 0x61, 0x6f, 0x71, 0x69, 0x61, 0x6e), 'localhost'].join('@');
    const buildPath = ['D:', 'dev-cache', 'cargo', 'src'].join('/');
    for (const value of [legacyName, escaped, legacyMail, buildPath]) {
      expect(() => verify.checkText(Buffer.from(value), 'app.js')).toThrow('Review content of app.js');
    }
    expect(() => verify.checkText(Buffer.from(legacyName, 'utf16le'), 'app.js')).toThrow();
    expect(() => verify.checkText(Buffer.from('示例设备'), 'app.js')).not.toThrow();
  });

  it('remaps local source paths only for the release compiler and retains supplied flags', () => {
    const original = { CARGO_HOME: path.resolve(appDir, 'cargo dir'), RUSTFLAGS: '-C opt-level=2' };
    const flags = verify.releaseEnv(original, appDir).CARGO_ENCODED_RUSTFLAGS.split('\x1f');
    expect(flags).toEqual(['-C', 'opt-level=2', '--remap-path-prefix=' + appDir + '=/src',
      '--remap-path-prefix=' + original.CARGO_HOME + '=/cargo']);
    expect(original).not.toHaveProperty('CARGO_ENCODED_RUSTFLAGS');
    const encoded = { CARGO_ENCODED_RUSTFLAGS: '-C\x1fdebuginfo=0', RUSTFLAGS: '-C bad' };
    expect(verify.releaseEnv(encoded, appDir).CARGO_ENCODED_RUSTFLAGS.split('\x1f').slice(0, 2)).toEqual(['-C', 'debuginfo=0']);
  });

  it('detects a change between snapshot and copy and scans every extra resource', () => {
    const root = mkdtempSync(path.join(tmpdir(), 'tellurion-resources-'));
    try {
      const items = ['tellurion-service.exe', ...resources, 'notes.txt'].map(to => {
        const from = path.join(root, to);
        mkdirSync(path.dirname(from), { recursive: true });
        writeFileSync(from, to);
        return { from, to };
      });
      const serviceHash = verify.resourceHash(items[0].from, items[0].to);
      const hashes = verify.snapshotResources(items, [chunk], serviceHash);
      verify.verifyResources(root, hashes, [chunk]);
      writeFileSync(items[0].from, 'new build');
      expect(() => verify.verifyResources(root, hashes, [chunk])).toThrow(/mismatch/);
      expect(() => verify.snapshotResources(items, [chunk], serviceHash)).toThrow(/Service changed/);
      writeFileSync(path.join(root, 'notes.txt'), 'C:/Users/example');
      expect(() => verify.snapshotResources(items, [chunk], serviceHash)).toThrow('Review content of notes.txt');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
