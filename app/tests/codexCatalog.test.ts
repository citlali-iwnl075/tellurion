// @vitest-environment node
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  MAX_CACHE_BYTES,
  compareSemver,
  createCodexCatalogReader,
  parseCodexCache,
  parseSemver,
} from '../src/main/codexCatalog';

const fixtures = join(process.cwd(), 'tests', 'codex', 'fixtures');
const fixture = (name: string) => join(fixtures, name);

const ULTRA = ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'];
const levels = (efforts: string[]) => efforts.map((effort) => ({ effort, description: `${effort} level` }));
const model = (slug: string, priority: number, efforts: string[], visibility = 'list') => ({
  slug,
  display_name: slug,
  visibility,
  priority,
  supported_reasoning_levels: levels(efforts),
});
const cache = (clientVersion: string, fetchedAt: string, models: unknown[]) => ({
  client_version: clientVersion,
  fetched_at: fetchedAt,
  models,
});

let dirs: string[] = [];
function tempDir(): string {
  const base = join(tmpdir(), 'tellurion-test');
  mkdirSync(base, { recursive: true });
  const dir = mkdtempSync(join(base, 'codex-catalog-'));
  dirs.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
  dirs = [];
});

describe('codexCatalog — picks the newest cache file', () => {
  it('takes the highest client_version over a newer fetched_at and never merges files', async () => {
    const got = await createCodexCatalogReader({ dir: fixtures }).read();
    expect(got).not.toBeNull();
    // 0.177.1 beats 0.167.0 even though the 0.167.0 fixture has the newer fetched_at.
    expect(got!.version).toBe('0.177.1');
    // visibility=list only, sorted by priority (luna 2 before sol 3), then the known levels.
    expect(got!.models).toEqual([
      { id: 'gpt-6.3-astra', efforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent'] },
      { id: 'gpt-6-luna', efforts: ['low', 'medium', 'high', 'xhigh', 'max'] },
      { id: 'gpt-6.2-sol', efforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'] },
    ]);
    // gpt-reserve is visibility=hide; the other two only exist in the 0.167.0 file.
    const ids = got!.models.map((m) => m.id);
    expect(ids).not.toContain('gpt-reserve');
    expect(ids).not.toContain('gpt-6.2-astra');
    expect(ids).not.toContain('gpt-5.6-luna');
  });

  it('uses the 0.167.0 fixture when it is the only cache (no persistent for astra)', async () => {
    const dir = tempDir();
    copyFileSync(fixture('models_cache.0.167.0.json'), join(dir, 'models_cache.json'));
    const got = await createCodexCatalogReader({ dir }).read();
    expect(got!.version).toBe('0.167.0');
    expect(got!.models).toEqual([
      { id: 'gpt-6.3-astra', efforts: ULTRA },
      { id: 'gpt-6.2-astra', efforts: ULTRA },
      { id: 'gpt-5.6-luna', efforts: ['low', 'medium', 'high', 'xhigh', 'max'] },
    ]);
  });

  it('breaks a client_version tie with the newer fetched_at', async () => {
    const dir = tempDir();
    writeFileSync(
      join(dir, 'models_cache.a.json'),
      JSON.stringify(cache('0.177.1', '2026-12-01T00:00:00Z', [model('older-tie', 1, ULTRA)])),
    );
    writeFileSync(
      join(dir, 'models_cache.b.json'),
      JSON.stringify(cache('0.177.1', '2026-12-10T00:00:00Z', [model('newer-tie', 1, ULTRA)])),
    );
    const got = await createCodexCatalogReader({ dir }).read();
    expect(got!.models.map((m) => m.id)).toEqual(['newer-tie']);
  });

  it('keeps only visibility=list, sorts by priority and filters levels the dispatcher would reject', async () => {
    const dir = tempDir();
    writeFileSync(
      join(dir, 'models_cache.json'),
      JSON.stringify(
        cache('0.177.1', '2026-12-18T00:00:00Z', [
          model('z-model', 5, ULTRA),
          model('hidden-model', 0, ULTRA, 'hide'),
          model('bad slug', 1, ULTRA),
          model('a-model', 2, ['low', 'ludicrous', 'high', 'low', 'persistent', 'ultracode']),
          model('no-levels', 3, []),
        ]),
      ),
    );
    const got = await createCodexCatalogReader({ dir }).read();
    expect(got!.models).toEqual([
      { id: 'a-model', efforts: ['low', 'high', 'persistent'] },
      { id: 'no-levels', efforts: [] },
      { id: 'z-model', efforts: ULTRA },
    ]);
  });
});

describe('codexCatalog — the cache folder', () => {
  it('honours %CODEX_HOME% and otherwise reads ~/.codex', async () => {
    const home = tempDir();
    mkdirSync(join(home, '.codex'));
    copyFileSync(fixture('models_cache.0.167.0.json'), join(home, '.codex', 'models_cache.json'));

    const byHome = await createCodexCatalogReader({ env: {}, home: () => home }).read();
    expect(byHome!.version).toBe('0.167.0');

    const custom = tempDir();
    copyFileSync(fixture('models_cache.0.177.1.json'), join(custom, 'models_cache.json'));
    const byEnv = await createCodexCatalogReader({
      env: { CODEX_HOME: custom },
      home: () => join(home, 'not-used'),
    }).read();
    expect(byEnv!.version).toBe('0.177.1');

    // A blank CODEX_HOME falls back to ~/.codex like unset.
    const blank = await createCodexCatalogReader({ env: { CODEX_HOME: '   ' }, home: () => home }).read();
    expect(blank!.version).toBe('0.167.0');
  });

  it('returns null for a missing or empty folder', async () => {
    expect(await createCodexCatalogReader({ dir: join(tempDir(), 'missing') }).read()).toBeNull();
    const empty = tempDir();
    writeFileSync(join(empty, 'models_cache.json.bak'), '{}');
    writeFileSync(join(empty, 'other.json'), '{}');
    expect(await createCodexCatalogReader({ dir: empty }).read()).toBeNull();
  });

  it('caches by mtime: a rewrite that keeps mtime/size is not re-read, a new mtime is', async () => {
    const dir = tempDir();
    const file = join(dir, 'models_cache.json');
    const v1 = JSON.stringify(cache('0.177.1', '2026-12-18T00:00:00Z', [model('model-aaaa', 1, ULTRA)]));
    const v2 = JSON.stringify(cache('0.177.1', '2026-12-18T00:00:00Z', [model('model-bbbb', 1, ULTRA)]));
    expect(v2.length).toBe(v1.length);
    writeFileSync(file, v1);
    const past = new Date(Date.now() - 60_000);
    utimesSync(file, past, past);
    const reader = createCodexCatalogReader({ dir });
    expect((await reader.read())!.models[0]!.id).toBe('model-aaaa');
    // Same size and same mtime: the cached parse answers, not the new bytes.
    writeFileSync(file, v2);
    utimesSync(file, past, past);
    expect((await reader.read())!.models[0]!.id).toBe('model-aaaa');
    // A newer mtime invalidates the cached parse and the new bytes win.
    const later = new Date(Date.now() + 60_000);
    utimesSync(file, later, later);
    expect((await reader.read())!.models[0]!.id).toBe('model-bbbb');
  });
});

describe('codexCatalog — bad files fall away', () => {
  it('skips a broken file and still uses the next valid one', async () => {
    const dir = tempDir();
    writeFileSync(join(dir, 'models_cache.json'), '{not json');
    writeFileSync(
      join(dir, 'models_cache.old.json'),
      JSON.stringify(cache('0.167.0', '2026-01-01T00:00:00Z', [model('gpt-6.3-astra', 1, ULTRA)])),
    );
    const got = await createCodexCatalogReader({ dir }).read();
    expect(got).toEqual({ version: '0.167.0', models: [{ id: 'gpt-6.3-astra', efforts: ULTRA }] });
  });

  it('returns null when every file is malformed or shaped wrong', async () => {
    const bodies = [
      '{not json',
      '[]',
      'null',
      JSON.stringify({ client_version: '0.177.1', models: {} }),
      JSON.stringify({ client_version: '0.177.1', models: [] }),
      JSON.stringify(cache('nightly', '2026-12-18T00:00:00Z', [model('gpt-6.3-astra', 1, ULTRA)])),
      JSON.stringify(cache('0.177.1', '2026-12-18T00:00:00Z', [model('only-hidden', 1, ULTRA, 'hide')])),
    ];
    for (const body of bodies) {
      const dir = tempDir();
      writeFileSync(join(dir, 'models_cache.json'), body);
      expect(await createCodexCatalogReader({ dir }).read(), body).toBeNull();
    }
  });

  it('skips a file larger than 4 MiB even when its JSON is valid', async () => {
    const dir = tempDir();
    const big = { ...cache('9.9.9', '2026-12-18T00:00:00Z', [model('gpt-6.3-astra', 1, ULTRA)]), filler: 'x'.repeat(MAX_CACHE_BYTES) };
    const text = JSON.stringify(big);
    expect(text.length).toBeGreaterThan(MAX_CACHE_BYTES);
    writeFileSync(join(dir, 'models_cache.big.json'), text);
    writeFileSync(
      join(dir, 'models_cache.json'),
      JSON.stringify(cache('0.167.0', '2026-12-18T00:00:00Z', [model('gpt-6.3-astra', 1, ULTRA)])),
    );
    const got = await createCodexCatalogReader({ dir }).read();
    expect(got!.version).toBe('0.167.0');

    const only = tempDir();
    writeFileSync(join(only, 'models_cache.big.json'), text);
    expect(await createCodexCatalogReader({ dir: only }).read()).toBeNull();
  });

  it('parseCodexCache keeps a valid file and rejects junk', () => {
    const text = readFileSync(fixture('models_cache.0.167.0.json'), 'utf8');
    const parsed = parseCodexCache(text);
    expect(parsed!.version).toBe('0.167.0');
    expect(parsed!.fetchedAt).toBe(Date.parse('2026-12-18T04:19:47.010389Z'));
    expect(parseCodexCache('not json')).toBeNull();
  });
});

describe('codexCatalog — semver order', () => {
  it('orders by numeric core then pre-release', () => {
    expect(compareSemver('0.177.1', '0.167.0')).toBeGreaterThan(0);
    expect(compareSemver('0.100.0', '0.99.9')).toBeGreaterThan(0);
    expect(compareSemver('1.0.0', '1.0.0-rc.1')).toBeGreaterThan(0);
    expect(compareSemver('1.0.0-rc.1', '1.0.0-rc.2')).toBeLessThan(0);
    expect(compareSemver('1.0.0-alpha', '1.0.0-alpha.1')).toBeLessThan(0);
    expect(compareSemver('1.0.0-beta.2', '1.0.0-beta.11')).toBeLessThan(0);
    expect(compareSemver('1.2.3+build.5', '1.2.3')).toBe(0);
    expect(parseSemver('nightly')).toBeNull();
    expect(compareSemver('nightly', '1.0.0')).toBe(0);
  });
});
