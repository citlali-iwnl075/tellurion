// @vitest-environment node
import fs from 'node:fs';
import { mkdtemp, mkdir, readFile, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cacheFilePath, createLocalUsage, pathKey, type LocalUsageService } from '../src/main/usage/usageLocal';
import type { LocalUsageData } from '../src/shared/usageLocal/types';

const tempDirs: string[] = [];
const services: LocalUsageService[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  for (const s of services.splice(0)) s.dispose();
  for (const d of tempDirs.splice(0)) await rm(d, { recursive: true, force: true });
});

async function makeRoot(): Promise<{ root: string; home: string; userData: string }> {
  const root = await mkdtemp(join(tmpdir(), 'tellurion-usage-gd-'));
  tempDirs.push(root);
  return { root, home: join(root, 'home'), userData: join(root, 'userData') };
}

async function writeLines(file: string, lines: string[]): Promise<void> {
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, lines.join('\n') + '\n', 'utf8');
}

function makeService(
  root: { home: string; userData: string },
  overrides: Partial<Parameters<typeof createLocalUsage>[0]> = {},
): LocalUsageService {
  const svc = createLocalUsage({
    userDataPath: root.userData,
    homeDir: root.home,
    env: {},
    limits: { refreshMs: 60_000 },
    ...overrides,
  });
  services.push(svc);
  return svc;
}

const tsOf = (y: number, m: number, d: number, h = 10, mi = 0): string => new Date(y, m - 1, d, h, mi, 0, 0).toISOString();

async function scanAll(svc: LocalUsageService, maxPasses = 60): Promise<{ data: LocalUsageData; passes: number }> {
  let passes = 0;
  for (let i = 0; i < maxPasses; i++) {
    const r = await svc.scan({ budgetMs: 60_000 });
    passes++;
    if (!r.ok) throw new Error(`scan failed: ${r.code}`);
    if (!r.data.scanning) return { data: r.data, passes };
  }
  throw new Error('scan did not finish within maxPasses');
}

async function referenceData(root: { root: string; home: string }): Promise<LocalUsageData> {
  const ref = makeService({ home: root.home, userData: join(root.root, 'ref-userdata') });
  const r = await ref.scan({ budgetMs: 60_000 });
  if (!r.ok) throw new Error(`reference scan failed: ${r.code}`);
  return r.data;
}

// ---------------------------------------------------------------------------
// Gemini / Antigravity fixtures
// ---------------------------------------------------------------------------

function geminiPath(
  home: string,
  product: 'antigravity' | 'antigravity-cli',
  conversationId: string,
  name = 'transcript.jsonl',
): string {
  return join(home, '.gemini', product, 'brain', conversationId, '.system_generated', 'logs', name);
}

interface GeminiLineOpts {
  ts: string;
  step?: number;
  type?: string;
  model?: string | null;
  input?: number;
  output?: number;
  cacheRead?: number;
  text?: string;
}

function geminiLine(o: GeminiLineOpts): string {
  return JSON.stringify({
    step_index: o.step ?? 1,
    source: 'MODEL',
    type: o.type ?? 'PLANNER_RESPONSE',
    status: 'DONE',
    created_at: o.ts,
    ...(o.model === null ? {} : { model: o.model ?? 'gemini-3-pro' }),
    input_tokens: o.input ?? 100,
    output_tokens: o.output ?? 20,
    cache_read_tokens: o.cacheRead ?? 0,
    content: o.text ?? 'TOP SECRET GEMINI CHAT TEXT',
  });
}

function geminiUserLine(ts: string, step: number, text = 'TOP SECRET USER PROMPT'): string {
  return JSON.stringify({ step_index: step, source: 'USER', type: 'USER_INPUT', status: 'DONE', created_at: ts, content: text });
}

// ---------------------------------------------------------------------------
// DeepSeek dsh ledger fixtures
// ---------------------------------------------------------------------------

function ledgerPath(home: string): string {
  return join(home, '.dsh', 'dsh-usage', 'usage-ledger.json');
}

async function writeLedger(home: string, doc: unknown): Promise<void> {
  const file = ledgerPath(home);
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, JSON.stringify(doc), 'utf8');
}

async function snapshotTree(dir: string): Promise<string[]> {
  const out: string[] = [];
  const walk = async (d: string): Promise<void> => {
    const entries = await fs.promises.readdir(d, { withFileTypes: true });
    for (const e of entries) {
      const full = join(d, e.name);
      if (e.isDirectory()) {
        out.push(`D ${full}`);
        await walk(full);
      } else {
        const st = await stat(full);
        out.push(`F ${full} ${st.size} ${st.mtimeMs}`);
      }
    }
  };
  if (!fs.existsSync(dir)) return out;
  await walk(dir);
  return out.sort();
}

describe('Gemini Antigravity / agy transcripts', () => {
  it('reads antigravity and antigravity-cli transcripts, folds cache into input, and ignores duplicate jsonl copies', async () => {
    const root = await makeRoot();
    const d15 = tsOf(2026, 12, 15, 10);
    const d15b = tsOf(2026, 12, 15, 10, 5);
    const d14 = tsOf(2026, 12, 14, 9);
    const convA = 'conv-secret-uuid-a';
    const convB = 'conv-secret-uuid-b';
    const planner1 = geminiLine({ ts: d15, step: 1, input: 100, output: 20, cacheRead: 50 });
    const linesA = [
      geminiUserLine(d15, 0),
      planner1,
      geminiLine({ ts: d15, step: 2, input: 30, output: 5 }),
      geminiLine({ ts: d15b, step: 3, type: 'CHECKPOINT', model: null, input: 200, output: 40, cacheRead: 10 }),
      // Repeated line: same step / type / timestamp / numbers -> counted once.
      planner1,
      '{not json',
      JSON.stringify({ type: 'PLANNER_RESPONSE', created_at: 'not-a-date', input_tokens: 5, output_tokens: 1 }),
      JSON.stringify({ type: 'PLANNER_RESPONSE', created_at: d15, step_index: 9, input_tokens: 0, output_tokens: 0 }),
      JSON.stringify({ type: 'PLANNER_RESPONSE', created_at: d15, step_index: 10, model: 'gemini-3-pro', input_tokens: 'oops', output_tokens: -4 }),
    ];
    const transcriptA = geminiPath(root.home, 'antigravity', convA);
    await writeLines(transcriptA, linesA);
    // Same directory holds derived copies that duplicate the same token lines:
    await writeLines(geminiPath(root.home, 'antigravity', convA, 'transcript_full.jsonl'), linesA);
    await writeLines(join(dirname(transcriptA), 'chunks', '00000001.jsonl'), linesA);
    await writeLines(join(dirname(transcriptA), 'other.jsonl'), linesA);
    // Second CLI root:
    await writeLines(geminiPath(root.home, 'antigravity-cli', convB), [
      geminiUserLine(d14, 0),
      geminiLine({ ts: d14, step: 1, model: 'gemini-3-flash', input: 10, output: 2 }),
    ]);

    const svc = makeService(root);
    const r = await svc.scan();
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const data = r.data;
    expect(data.scanning).toBe(false);
    expect(data.skipped).toEqual({ tooLarge: 0, unreadable: 0, pending: 0 });
    expect(data.rows).toEqual([
      { partner: 'gemini', day: '2026-12-15', model: 'gemini-3-pro', input: 180, output: 25, cacheRead: 50, cacheWrite: 0, requests: 2 },
      { partner: 'gemini', day: '2026-12-15', model: 'unknown', input: 210, output: 40, cacheRead: 10, cacheWrite: 0, requests: 1 },
      { partner: 'gemini', day: '2026-12-14', model: 'gemini-3-flash', input: 10, output: 2, cacheRead: 0, cacheWrite: 0, requests: 1 },
    ]);
    expect(data.totals).toEqual({ input: 400, output: 67, cacheRead: 60, cacheWrite: 0, requests: 4 });

    // Only numbers leave: no chat text, no conversation uuid, no path in result or cache.
    const serialized = JSON.stringify(data);
    const cacheText = await readFile(cacheFilePath(root.userData), 'utf8');
    for (const secret of ['TOP SECRET', convA, convB, 'antigravity', 'transcript.jsonl', root.root]) {
      expect(serialized).not.toContain(secret);
      expect(cacheText).not.toContain(secret);
    }
    const cache = JSON.parse(cacheText) as { files: Record<string, { partner: string; records: unknown[][] }> };
    const geminiFiles = Object.values(cache.files).filter((f) => f.partner === 'gemini');
    // Only the two canonical transcript.jsonl files were read (not transcript_full / chunks / other).
    expect(geminiFiles).toHaveLength(2);
    for (const f of geminiFiles) {
      for (const rec of f.records) expect(String(rec[0])).toMatch(/^[0-9a-f]{16}$/);
    }
  });

  it('resumes a byte-capped transcript from its offset and dedupes a line repeated across passes', async () => {
    const root = await makeRoot();
    const ts = tsOf(2026, 12, 15, 10);
    const big = 'x'.repeat(200);
    const first = geminiLine({ ts, step: 1, input: 40, output: 8, cacheRead: 5, text: big });
    await writeLines(geminiPath(root.home, 'antigravity-cli', 'conv-resume'), [
      geminiUserLine(ts, 0, big),
      first,
      geminiLine({ ts, step: 2, input: 7, output: 1, text: big }),
      first,
    ]);
    const expected = await referenceData(root);
    expect(expected.totals).toEqual({ input: 52, output: 9, cacheRead: 5, cacheWrite: 0, requests: 2 });

    const svc = makeService(root, { limits: { maxFileBytes: 300 } });
    const r0 = await svc.scan({ budgetMs: 60_000 });
    expect(r0.ok).toBe(true);
    if (!r0.ok) return;
    expect(r0.data.scanning).toBe(true);
    expect(r0.data.skipped.pending).toBe(1);
    const { data, passes } = await scanAll(svc);
    expect(passes).toBeGreaterThan(1);
    expect(data.scanning).toBe(false);
    expect(data.rows).toEqual(expected.rows);
    expect(data.totals).toEqual(expected.totals);
  });

  it('restarts a truncated transcript from byte 0', async () => {
    const root = await makeRoot();
    const ts = tsOf(2026, 12, 15, 10);
    const file = geminiPath(root.home, 'antigravity', 'conv-trunc');
    await writeLines(file, [geminiLine({ ts, step: 1, input: 100, output: 10 })]);
    const svc = makeService(root);
    const r1 = await svc.scan();
    expect(r1.ok && r1.data.totals).toEqual({ input: 100, output: 10, cacheRead: 0, cacheWrite: 0, requests: 1 });

    await writeLines(file, [geminiLine({ ts, step: 5, input: 7, output: 2 })]);
    const r2 = await svc.scan();
    expect(r2.ok && r2.data.totals).toEqual({ input: 7, output: 2, cacheRead: 0, cacheWrite: 0, requests: 1 });
  });
});

describe('DeepSeek dsh usage ledger', () => {
  it('reads days / providers / models from the read-only ~/.dsh ledger and never writes under ~/.dsh', async () => {
    const root = await makeRoot();
    await writeLedger(root.home, {
      version: 1,
      note: 'TOP SECRET LEDGER NOTE',
      days: {
        '2026-12-10': {
          'deepseek-account': {
            'deepseek-v4-pro': {
              inputTokens: 100,
              outputTokens: 20,
              cacheReadTokens: 1000,
              cacheWriteTokens: 50,
              reasoningTokens: 5,
              calls: 3,
              cost: 1.25,
            },
          },
        },
        '2026-12-11': {
          'deepseek-account': {
            'deepseek-flash': { inputTokens: 10, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0, calls: 1, cost: 0.01 },
          },
          otherproxy: { 'some-model': { inputTokens: 999, outputTokens: 999, calls: 9 } },
        },
        'not-a-day': { 'deepseek-account': { 'deepseek-v4-pro': { inputTokens: 1, outputTokens: 1, calls: 1 } } },
      },
    });
    const dshDir = join(root.home, '.dsh');
    const before = await snapshotTree(dshDir);

    const svc = makeService(root);
    const r = await svc.scan();
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const data = r.data;
    expect(data.scanning).toBe(false);
    expect(data.skipped).toEqual({ tooLarge: 0, unreadable: 0, pending: 0 });
    // input includes cache (inputTokens + cacheReadTokens + cacheWriteTokens); requests = calls.
    expect(data.rows).toEqual([
      { partner: 'deepseek', day: '2026-12-11', model: 'deepseek-flash', input: 10, output: 5, cacheRead: 0, cacheWrite: 0, requests: 1 },
      { partner: 'deepseek', day: '2026-12-10', model: 'deepseek-v4-pro', input: 1150, output: 20, cacheRead: 1000, cacheWrite: 50, requests: 3 },
    ]);
    expect(data.totals).toEqual({ input: 1160, output: 25, cacheRead: 1000, cacheWrite: 50, requests: 4 });

    // Read-only: nothing under ~/.dsh was created, changed or touched.
    expect(await snapshotTree(dshDir)).toEqual(before);
    // Cache / result never carry the ledger note, provider credential name or paths.
    const serialized = JSON.stringify(data);
    const cacheText = await readFile(cacheFilePath(root.userData), 'utf8');
    for (const secret of ['TOP SECRET', 'deepseek-account', 'otherproxy', root.root, '.dsh']) {
      expect(serialized).not.toContain(secret);
      expect(cacheText).not.toContain(secret);
    }
  });

  it('adds usage carried over from an earlier app to the dsh ledger (S495)', async () => {
    const root = await makeRoot();
    const entry = (inputTokens: number) => ({ 'deepseek-flash': { inputTokens, outputTokens: 1, cacheReadTokens: 10, calls: 0 } });
    await writeLedger(root.home, { version: 1, days: { '2026-12-15': { 'deepseek-account': entry(5) } } });
    const file = join(dirname(cacheFilePath(root.userData)), 'imported-deepseek.json');
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, JSON.stringify({ version: 1, days: {
      '2026-12-15': { 'old-deepseek': entry(20) }, '2026-12-16': { 'old-deepseek': entry(30) },
    } }), 'utf8');
    const r = await makeService(root).scan();
    expect(r.ok && r.data.rows.map((x) => [x.day, x.input, x.output, x.cacheRead])).toEqual([
      ['2026-12-16', 40, 1, 10], ['2026-12-15', 45, 2, 20],
    ]);
  });

  it('keeps a missing imported ledger but replaces its tally when a corrected copy returns', async () => {
    const root = await makeRoot();
    const dir = dirname(cacheFilePath(root.userData));
    await mkdir(dir, { recursive: true });
    const file = join(dir, 'imported-deepseek-2.json');
    const write = (inputTokens: number) => writeFile(file, JSON.stringify({
      version: 1, days: { '2026-12-15': { 'old-deepseek': { 'deepseek-flash': { inputTokens } } } },
    }));
    let svc = makeService(root);
    const total = async () => {
      const r = await svc.scan();
      return r.ok && r.data.totals.input;
    };
    await write(20);
    expect(await total()).toBe(20);
    await rm(file);
    expect(await total()).toBe(20);
    svc.dispose();
    svc = makeService(root);
    await writeFile(file, '{ broken');
    expect(await total()).toBe(20);
    await write(35);
    expect(await total()).toBe(35);
    expect(await total()).toBe(35);
  });

  it('splits usage by the project names in imported-projects.json, and picks up changes to that file (S500)', async () => {
    const root = await makeRoot();
    const dir = dirname(cacheFilePath(root.userData));
    await mkdir(dir, { recursive: true });
    const one = join(dir, 'imported-deepseek.json');
    const two = join(dir, 'imported-deepseek-2.json');
    const ledger = (provider: string, inputTokens: number) =>
      JSON.stringify({ version: 1, days: { '2026-12-15': { [provider]: { 'deepseek-flash': { inputTokens, outputTokens: 0, calls: 1 } } } } });
    await writeFile(one, ledger('old-deepseek', 20), 'utf8');
    await writeFile(two, ledger('old-deepseek-2', 30), 'utf8');
    await writeFile(join(dir, 'imported-deepseek.json.bak'), ledger('old-deepseek-3', 99), 'utf8');
    const names = join(dir, 'imported-projects.json');
    await writeFile(names, JSON.stringify({ version: 1, files: { [pathKey(one)]: ' Site ', nope: 'Other' } }), 'utf8');
    const svc = makeService(root);
    const rows = async () => {
      const r = await svc.scan();
      return r.ok ? r.data.rows.map((x) => [x.project, x.input]) : null;
    };
    expect(await rows()).toEqual([[undefined, 30], ['Site', 20]]);
    await writeFile(names, JSON.stringify({ version: 1, files: { [pathKey(one)]: 'A', [pathKey(two)]: 'A' } }), 'utf8');
    expect(await rows()).toEqual([['A', 50]]);
    await writeFile(names, '{ broken', 'utf8');
    expect(await rows()).toEqual([['A', 50]]);
    await writeFile(names, JSON.stringify({ version: 1, files: [] }), 'utf8');
    expect(await rows()).toEqual([['A', 50]]);
    await rm(names);
    expect(await rows()).toEqual([[undefined, 50]]);
    expect(await readFile(cacheFilePath(root.userData), 'utf8')).not.toContain('Site');
  });

  it('sorts rows per day partner ASC (deepseek before gemini) and model ASC', async () => {
    const root = await makeRoot();
    const ts = tsOf(2026, 12, 15, 10);
    await writeLedger(root.home, {
      version: 1,
      days: { '2026-12-15': { 'deepseek-account': { 'deepseek-v4-pro': { inputTokens: 5, outputTokens: 1, calls: 1 } } } },
    });
    await writeLines(geminiPath(root.home, 'antigravity', 'conv-order'), [geminiLine({ ts, step: 1, input: 3, output: 1 })]);
    const svc = makeService(root);
    const r = await svc.scan();
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.data.rows.map((row) => `${row.day}|${row.partner}|${row.model}`)).toEqual([
      '2026-12-15|deepseek|deepseek-v4-pro',
      '2026-12-15|gemini|gemini-3-pro',
    ]);
  });

  it('reuses the cached ledger while mtime+size are unchanged, restarts from 0 when it changes, and tolerates bad JSON', async () => {
    const root = await makeRoot();
    const file = ledgerPath(root.home);
    const docV1 = { version: 1, days: { '2026-12-10': { 'deepseek-account': { 'deepseek-v4-pro': { inputTokens: 10, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0, calls: 2 } } } } };
    await writeLedger(root.home, docV1);
    // Pin an exact whole-millisecond mtime so it can be restored bit-for-bit below.
    const pinned = new Date(2026, 11, 10, 0, 0, 0);
    await utimes(file, pinned, pinned);
    const svc = makeService(root);
    const r1 = await svc.scan();
    expect(r1.ok && r1.data.totals).toEqual({ input: 10, output: 1, cacheRead: 0, cacheWrite: 0, requests: 2 });

    // Rewrite the same number of bytes and restore the exact mtime: treated as unchanged, cache reused.
    const st = await stat(file);
    expect(st.mtimeMs).toBe(pinned.getTime());
    const v1Text = JSON.stringify(docV1);
    const v2Text = v1Text.replace('"inputTokens":10', '"inputTokens":20');
    expect(v2Text.length).toBe(v1Text.length);
    await writeFile(file, v2Text, 'utf8');
    await utimes(file, pinned, pinned);
    const reStat = await stat(file);
    expect(reStat.mtimeMs).toBe(st.mtimeMs);
    expect(reStat.size).toBe(st.size);
    const r2 = await svc.scan();
    expect(r2.ok && r2.data.totals).toEqual({ input: 10, output: 1, cacheRead: 0, cacheWrite: 0, requests: 2 });

    // Now the file really changes (new mtime, new size): restart from 0 and pick up the new numbers.
    await writeLedger(root.home, {
      version: 1,
      days: { '2026-12-10': { 'deepseek-account': { 'deepseek-v4-pro': { inputTokens: 20, outputTokens: 2, calls: 5 } } } },
    });
    const r3 = await svc.scan();
    expect(r3.ok && r3.data.totals).toEqual({ input: 20, output: 2, cacheRead: 0, cacheWrite: 0, requests: 5 });

    // Broken JSON: counted as unreadable (not fatal); the previous tally stays in place while the ledger is unreadable (S165)...
    await writeFile(file, '{definitely not json', 'utf8');
    const r4 = await svc.scan();
    expect(r4.ok).toBe(true);
    if (!r4.ok) return;
    expect(r4.data.totals).toEqual({ input: 20, output: 2, cacheRead: 0, cacheWrite: 0, requests: 5 });
    expect(r4.data.skipped.unreadable).toBe(1);
    expect(r4.data.partial).toBe(true);

    // ...and the next good ledger is read again from 0.
    await writeLedger(root.home, {
      version: 1,
      days: { '2026-12-12': { 'deepseek-account': { 'deepseek-flash': { inputTokens: 4, outputTokens: 1, calls: 1 } } } },
    });
    const r5 = await svc.scan();
    expect(r5.ok && r5.data.totals).toEqual({ input: 4, output: 1, cacheRead: 0, cacheWrite: 0, requests: 1 });
    expect(r5.ok && r5.data.skipped.unreadable).toBe(0);
  });
});
