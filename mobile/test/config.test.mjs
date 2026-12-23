import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { before, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';

const mobileRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const configPath = join(mobileRoot, 'capacitor.config.json');
const config = JSON.parse(readFileSync(configPath, 'utf8'));

describe('capacitor.config.json', () => {
  test('appId is Tellurion\'s own, not the old Housemates id', () => {
    assert.equal(config.appId, 'app.tellurion.mobile');
    assert.notEqual(config.appId, 'app.housemates.mobile');
  });

  test('webDir is www, the folder the shared page is built into', () => {
    assert.equal(config.webDir, 'www');
    assert.equal(config.appName, 'Tellurion');
  });

  test('does not load a remote start page', () => {
    assert.equal(config.server?.url, undefined);
    assert.equal(config.url, undefined);
    assert.equal(config.server?.androidScheme, 'https');
  });

  test('no cleartext, mixed content or bridge payload logs', () => {
    assert.equal(config.server?.cleartext, false);
    assert.equal(config.android?.allowMixedContent, false);
    assert.equal(config.loggingBehavior, 'none');
  });
});

describe('built page in www/', () => {
  before(() => {
    execFileSync(process.execPath, [join(mobileRoot, 'scripts', 'build.mjs')], {
      cwd: mobileRoot,
      stdio: 'pipe',
    });
  });

  test('www/index.html exists after the build', () => {
    assert.equal(existsSync(join(mobileRoot, 'www', 'index.html')), true);
  });

  test('ships the mode picker instead of the desktop preview, including on tablet', () => {
    const html = readFileSync(join(mobileRoot, 'www', 'index.html'), 'utf8');
    assert.match(html, /data-device="mobile"/);
    assert.match(html, /viewport-fit=cover/);
    assert.match(html, /connect-src 'self'/);
    const entry = html.match(/<script\b[^>]*src="(\.\/[^"]+\.js)"/)?.[1];
    assert.ok(entry);
    const script = readFileSync(join(mobileRoot, 'www', entry), 'utf8');
    assert.match(script, /mobile-options/);
    assert.match(script, /Tailscale/);
    assert.doesNotMatch(script, /peerDemo|remoteDemo|sttDemo|summaryDemo|device-demo/);
  });

  test('every script and stylesheet is referenced by a relative ./ path', () => {
    const html = readFileSync(join(mobileRoot, 'www', 'index.html'), 'utf8');
    const refs = [...html.matchAll(/<(?:script|link)\b[^>]*\b(?:src|href)="([^"]+)"/g)].map((m) => m[1]);
    assert.ok(refs.length > 0, 'index.html should reference at least one built asset');
    for (const ref of refs) {
      assert.ok(ref.startsWith('./'), `asset must start with ./: ${ref}`);
      assert.notEqual(ref.startsWith('/'), true, `asset must not be root-absolute: ${ref}`);
      assert.equal(/^[a-z][a-z0-9+.-]*:/i.test(ref), false, `asset must not be an absolute URL: ${ref}`);
      assert.equal(existsSync(resolve(mobileRoot, 'www', ref)), true, `referenced file is missing: ${ref}`);
    }
  });

  test('index.html does not reference anything from /assets or the dev server', () => {
    const html = readFileSync(join(mobileRoot, 'www', 'index.html'), 'utf8');
    assert.equal(html.includes('src="/'), false);
    assert.equal(html.includes('href="/'), false);
    assert.equal(html.includes('localhost'), false);
  });
});
