import { describe, expect, it } from 'vitest';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  createGeminiCatalogReader,
  parseAgyModels,
  type GeminiCatalogOptions,
} from '../src/main/geminiCatalog';

// Shape of `agy models` on this machine (2026-12): a notice line on stdout, then one
// `<id>\t<Display name>` line per model. Display names never matter; only the id before the tab.
const SAMPLE = [
  'Fetching available models...',
  'gemini-4-neon-high\tGemini Neon (High)',
  'gemini-4-neon-xhigh\tGemini Neon (XHigh)',
  'gemini-4-neon-medium\tGemini Neon (Medium)',
  'gemini-4-neon-low\tGemini Neon (Low)',
  'gemini-4-carbon-medium\tGemini Carbon (Medium)',
  'gemini-4-carbon-high\tGemini Carbon (High)',
  'gemini-4-carbon-low\tGemini Carbon (Low)',
  'gemini-helium-high\tGemini Helium (High)',
  'gemini-helium-xhigh\tGemini Helium (XHigh)',
  'gemini-helium-medium\tGemini Helium (Medium)',
  'gemini-helium-low\tGemini Helium (Low)',
  'gemini-4-hydrogen-high\tGemini Hydrogen (High)',
  'gemini-4-hydrogen-xhigh\tGemini Hydrogen (XHigh)',
  'gemini-4-hydrogen-medium\tGemini Hydrogen (Medium)',
  'gemini-4-hydrogen-low\tGemini Hydrogen (Low)',
  'gemini-pro-orchestrator-neon\tOrchestrator (Neon)',
  'gemini-pro-orchestrator\tOrchestrator (Carbon)',
  'claude-opus-5-5-low\tClaude Opus 5.5 (Low)',
  'claude-opus-5-5-medium\tClaude Opus 5.5 (Medium)',
  'claude-opus-5-5-high\tClaude Opus 5.5 (High)',
  'claude-sonnet-5-5-low\tClaude Sonnet 5.5 (Low)',
  'claude-sonnet-5-5-medium\tClaude Sonnet 5.5 (Medium)',
  'claude-sonnet-5-5-high\tClaude Sonnet 5.5 (High)',
].join('\n');

describe('parseAgyModels', () => {
  it('groups one id per level into families in CLI order, levels lowest first', () => {
    expect(parseAgyModels(SAMPLE)).toEqual({
      models: [
        { id: 'gemini-4-neon', efforts: ['low', 'medium', 'high', 'xhigh'] },
        { id: 'gemini-4-carbon', efforts: ['low', 'medium', 'high'] },
        { id: 'gemini-helium', efforts: ['low', 'medium', 'high', 'xhigh'] },
        { id: 'gemini-4-hydrogen', efforts: ['low', 'medium', 'high', 'xhigh'] },
        { id: 'claude-opus-5-5', efforts: ['low', 'medium', 'high'] },
        { id: 'claude-sonnet-5-5', efforts: ['low', 'medium', 'high'] },
      ],
    });
  });

  it('skips notices, orchestrator ids without a level, unsafe ids and duplicates', () => {
    const text = [
      'Fetching available models...',
      '',
      'gemini-helium-high\tGemini Helium (High)',
      'gemini-helium-high\tGemini Helium (High) again',
      'gemini-pro-orchestrator-neon\tOrchestrator (Neon)',
      'bad model;rm\tBad',
      '\tno id',
      'gemini-helium-max\tGemini Helium (Max)',
      'gemini-helium-low\tGemini Helium (Low)',
    ].join('\r\n');
    expect(parseAgyModels(text)).toEqual({
      models: [{ id: 'gemini-helium', efforts: ['low', 'high'] }],
    });
  });

  it('trims spaces around the id and returns null when nothing usable is listed', () => {
    expect(parseAgyModels('  gemini-4-neon-low \tNeon (Low)\n')).toEqual({
      models: [{ id: 'gemini-4-neon', efforts: ['low'] }],
    });
    expect(parseAgyModels('')).toBeNull();
    expect(parseAgyModels('Fetching available models...\n')).toBeNull();
    expect(parseAgyModels('gemini-pro-orchestrator\tOrchestrator\n')).toBeNull();
    expect(parseAgyModels(undefined as unknown as string)).toBeNull();
  });

  it('keeps a family whose id is only levels from the known set', () => {
    // `-max` is not one of the four levels the dispatcher can append.
    expect(parseAgyModels('gemini-helium-max\tHelium (Max)\n')).toBeNull();
  });
});

function setup(over: Partial<GeminiCatalogOptions> = {}) {
  let t = 1_000;
  const calls: string[] = [];
  const reader = createGeminiCatalogReader({
    exe: () => 'C:\\fake\\agy.exe',
    run: async (exe) => {
      calls.push(exe);
      return SAMPLE;
    },
    now: () => t,
    ttlMs: 1_000,
    ...over,
  });
  return { reader, calls, advance: (ms: number) => { t += ms; } };
}

describe('createGeminiCatalogReader', () => {
  it('runs `<exe> models` once and returns the grouped families', async () => {
    const { reader, calls } = setup();
    const catalog = await reader.read();
    expect(calls).toEqual(['C:\\fake\\agy.exe']);
    expect(catalog?.models.map((m) => m.id)).toEqual([
      'gemini-4-neon',
      'gemini-4-carbon',
      'gemini-helium',
      'gemini-4-hydrogen',
      'claude-opus-5-5',
      'claude-sonnet-5-5',
    ]);
  });

  it('returns null without running anything when the CLI is not configured', async () => {
    const { reader, calls } = setup({ exe: () => null });
    expect(await reader.read()).toBeNull();
    expect(calls).toEqual([]);
  });

  it('caches within the TTL and lists again after it', async () => {
    const { reader, calls, advance } = setup();
    await reader.read();
    advance(500);
    await reader.read();
    expect(calls).toHaveLength(1);
    advance(600);
    await reader.read();
    expect(calls).toHaveLength(2);
  });

  it('shares one listing between concurrent reads', async () => {
    let release: (v: string | null) => void = () => {};
    const gate = new Promise<string | null>((resolve) => { release = resolve; });
    const { reader, calls } = setup({ run: async (exe) => { calls.push(exe); return gate; } });
    const a = reader.read();
    const b = reader.read();
    release(SAMPLE);
    const [ra, rb] = await Promise.all([a, b]);
    expect(calls).toHaveLength(1);
    expect(ra?.models.length).toBe(6);
    expect(rb).toBe(ra);
  });

  it('returns null when the first listing fails (non-zero, throw, or junk output)', async () => {
    expect(await setup({ run: async () => null }).reader.read()).toBeNull();
    expect(await setup({ run: async () => { throw new Error('boom'); } }).reader.read()).toBeNull();
    expect(await setup({ run: async () => 'Fetching available models...\n' }).reader.read()).toBeNull();
  });

  it('keeps the last good listing across a transient failure and retries only after the TTL', async () => {
    let answer: string | null = SAMPLE;
    const calls: string[] = [];
    const { reader, advance } = setup({
      run: async (exe) => {
        calls.push(exe);
        return answer;
      },
    });
    const good = await reader.read();
    expect(good?.models).toHaveLength(6);
    answer = null;
    advance(2_000); // TTL expired -> one failed retry, the good list is kept
    const kept = await reader.read();
    expect(kept).toEqual(good);
    expect(calls).toHaveLength(2);
    advance(100); // failure is negatively cached: no new run
    await reader.read();
    expect(calls).toHaveLength(2);
    answer = 'gemini-helium-high\tHelium (High)\n';
    advance(2_000);
    const refreshed = await reader.read();
    expect(refreshed?.models).toEqual([{ id: 'gemini-helium', efforts: ['high'] }]);
  });

  it('default runner resolves null for a missing executable instead of rejecting', async () => {
    const reader = createGeminiCatalogReader({
      exe: () => join(tmpdir(), 'tellurion-no-such-dir-s308', 'agy.exe'),
      timeoutMs: 5_000,
    });
    expect(await reader.read()).toBeNull();
  });
});

it('never shares the old program cache or a late completion with a new executable', async () => {
  let finish!: (listing:string) => void;
  const first = new Promise<string>(resolve => {finish=resolve});
  let exe: string | null = 'A';
  const reader = createGeminiCatalogReader({exe:()=>exe,run:async path=>path==='A'?first:'next-low\tNext'});
  const old = reader.read();
  expect(reader.peek()).toBeNull();
  exe='B';
  expect(await reader.read('A')).toBeNull();
  expect(await reader.read('B')).toEqual({models:[{id:'next',efforts:['low']}]});
  finish(SAMPLE);
  expect(await old).toBeNull();
  expect(reader.peek()?.models[0]?.id).toBe('next');
  exe=null;
  expect(reader.peek()).toBeNull();
  expect(await reader.read()).toBeNull();
});

it('accepts only simple family ids and bounded listing output', () => {
  expect(parseAgyModels('--fast-low\tbad\nfoo/1-medium\tbad\ncmd:foo-high\tbad\nx;test-high\tbad')).toBeNull();
  expect(parseAgyModels('good-low\tvalid\n'+'x'.repeat(262144))).toBeNull();
});
