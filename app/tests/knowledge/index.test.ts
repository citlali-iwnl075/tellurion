// @vitest-environment node
import { afterEach, describe, expect, it } from 'vitest';
import * as fsp from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chunks, createKnowledgeIndex, tokens } from '../../src/main/knowledge/index';
import { MAX_FILE_BYTES, MAX_OFFICE_BYTES } from '../../src/main/knowledge/extract';
import type { KnowledgeFs, KnowledgeProgress } from '../../src/shared/knowledge/types';
import { sampleDocx, samplePptx, sampleXlsx, makeZip } from './fixtures';

const created: string[] = [];

async function makeTemp(prefix = 'tellurion-ki-'): Promise<string> {
  const dir = await fsp.mkdtemp(join(tmpdir(), prefix));
  created.push(dir);
  return dir;
}

afterEach(async () => {
  for (const dir of created.splice(0)) {
    await fsp
      .rm(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 })
      .catch((): undefined => undefined);
  }
});

function cacheFileName(userDataPath: string, dir: string): Promise<string> {
  return fsp.realpath(dir).then((real) => join(userDataPath, 'knowledge', createHash('sha256').update(real).digest('hex') + '.json'));
}

describe('knowledge tokenizer and chunks', () => {
  it('splits CJK into overlapping bigrams and keeps Latin/digit runs whole', () => {
    expect(tokens('市場部 런치 テスト CoDe 2027')).toEqual(['市場', '場部', '런치', 'テス', 'スト', 'code', '2027']);
    expect(tokens('   ')).toEqual([]);
    expect(tokens('书')).toEqual(['书']);
  });

  it('splits long sections into ~800-character chunks and keeps locators', () => {
    const parts = chunks({ text: 'A'.repeat(1601), locator: { page: 4 } });
    expect(parts).toHaveLength(3);
    expect(parts[0].locator).toEqual({ page: 4 });
    expect(parts.map((p) => p.text.length)).toEqual([800, 800, 1]);
  });
});

describe('knowledge index search', () => {
  it('ranks with BM25, returns citations without absolute paths, and reads the section back', async () => {
    const root = await makeTemp();
    const userData = await makeTemp();
    await fsp.writeFile(join(root, 'a.md'), '上文\n市场部预算 128 预算 预算', 'utf8');
    await fsp.writeFile(join(root, 'b.txt'), '预算 1 ' + 'long '.repeat(200), 'utf8');
    const index = createKnowledgeIndex({ userDataPath: userData });

    const result = await index.search([{ pe_id: 'p1', dir: root }], '预算', 1);
    expect(result.hits).toHaveLength(1);
    const hit = result.hits[0];
    expect(hit.pe_id).toBe('p1');
    expect(hit.relative_path).toBe('a.md');
    expect(hit.name).toBe('a.md');
    expect(hit.locator).toEqual({ line: 2 });
    expect(hit.score).toBeGreaterThan(0);
    expect(JSON.stringify(hit)).not.toContain(root);

    const sections = await index.readSection(root, join(root, 'a.md'), { line: 2 });
    expect(sections).toHaveLength(1);
    expect(sections[0].text).toContain('上文');
    expect(sections[0].locator).toEqual({ line: 1 });
  });

  it('writes one cache per root under <userDataPath>/knowledge and reuses unchanged files', async () => {
    const root = await makeTemp();
    const userData = await makeTemp();
    await fsp.writeFile(join(root, 'a.md'), '上文\n市场部预算 128 预算 预算', 'utf8');
    await fsp.writeFile(join(root, 'b.txt'), '预算 1 ' + 'long '.repeat(200), 'utf8');
    const index = createKnowledgeIndex({ userDataPath: userData });
    const cacheFile = await cacheFileName(userData, root);

    await index.search([{ pe_id: 'p1', dir: root }], '预算', 5);
    const saved = JSON.parse(await fsp.readFile(cacheFile, 'utf8')) as { version: number; entries: [string, unknown][] };
    // S433: bumped to 2 (Office extraction output changed).
    expect(saved.version).toBe(2);
    expect(saved.entries.map(([name]) => name).sort()).toEqual(['a.md', 'b.txt']);
    const first = await fsp.stat(cacheFile);

    await new Promise((resolve) => setTimeout(resolve, 25));
    await index.search([{ pe_id: 'p1', dir: root }], '预算', 5);
    const second = await fsp.stat(cacheFile);
    expect(second.mtimeMs).toBe(first.mtimeMs);

    // Modifying a file re-extracts it; old terms stop matching it, new terms do.
    await fsp.writeFile(join(root, 'a.md'), '全新的主题 新词', 'utf8');
    const future = new Date(Date.now() + 2000);
    await fsp.utimes(join(root, 'a.md'), future, future);
    const oldTerm = await index.search([{ pe_id: 'p1', dir: root }], '预算', 5);
    expect(oldTerm.hits.map((hit) => hit.relative_path)).not.toContain('a.md');
    const newTerm = await index.search([{ pe_id: 'p1', dir: root }], '新词', 5);
    expect(newTerm.hits.map((hit) => hit.relative_path)).toEqual(['a.md']);

    // Deleting a file removes it from results and from skipped.
    await fsp.rm(join(root, 'b.txt'));
    const afterDelete = await index.search([{ pe_id: 'p1', dir: root }], 'long', 5);
    expect(afterDelete.hits).toEqual([]);

    // A corrupted cache is rebuilt instead of failing the search.
    await fsp.writeFile(cacheFile, 'not json', 'utf8');
    const rebuilt = await index.search([{ pe_id: 'p1', dir: root }], '新词', 5);
    expect(rebuilt.hits.map((hit) => hit.relative_path)).toEqual(['a.md']);
  });

  it('filters hidden/ignored/unsupported files and reports skip reasons', async () => {
    const root = await makeTemp();
    const userData = await makeTemp();
    await fsp.writeFile(join(root, 'a.md'), 'alpha', 'utf8');
    await fsp.writeFile(join(root, 'b.txt'), 'beta', 'utf8');
    await fsp.writeFile(join(root, 'c.json'), '{"key":"gamma"}', 'utf8');
    await fsp.writeFile(join(root, '.secret.txt'), 'hidden', 'utf8');
    await fsp.writeFile(join(root, 'credentials.json'), 'cred', 'utf8');
    await fsp.writeFile(join(root, '~$skip.docx'), 'temp', 'utf8');
    await fsp.writeFile(join(root, 'photo.png'), 'png', 'utf8');
    await fsp.mkdir(join(root, 'node_modules'));
    await fsp.writeFile(join(root, 'node_modules', 'pkg.md'), 'ignored', 'utf8');
    await fsp.mkdir(join(root, '.git'));
    await fsp.writeFile(join(root, '.git', 'config.md'), 'ignored', 'utf8');
    await fsp.writeFile(join(root, 'empty.txt'), '', 'utf8');
    await fsp.writeFile(join(root, 'binary.txt'), Buffer.from([0x61, 0x00, 0x62]));
    const large = join(root, 'large.txt');
    await fsp.writeFile(large, '');
    await fsp.truncate(large, MAX_FILE_BYTES + 1);
    await fsp.writeFile(
      join(root, 'bomb.docx'),
      makeZip([{ name: 'word/document.xml', data: '<w:document/>', declaredSize: MAX_OFFICE_BYTES + 1 }])
    );
    await fsp.writeFile(join(root, 'broken.docx'), 'not a zip');

    const index = createKnowledgeIndex({ userDataPath: userData });
    const events: KnowledgeProgress[] = [];
    const result = await index.search([{ pe_id: 'p1', dir: root }], 'alpha beta gamma', 10, (progress) =>
      events.push(progress)
    );

    expect(result.hits.map((hit) => hit.relative_path).sort()).toEqual(['a.md', 'b.txt', 'c.json']);
    expect(events.at(-1)).toEqual({ done: 8, total: 8 });
    expect(
      (result.skipped ?? [])
        .map((skip) => [skip.relative_path, skip.reason])
        .sort((a, b) => String(a[0]).localeCompare(String(b[0])))
    ).toEqual([
      ['binary.txt', 'unreadable'],
      ['bomb.docx', 'too-large'],
      ['broken.docx', 'office-corrupt'],
      ['empty.txt', 'no-text'],
      ['large.txt', 'too-large'],
    ]);
    expect(result.skipped?.every((skip) => skip.pe_id === 'p1')).toBe(true);
    const hidden = await index.search([{ pe_id: 'p1', dir: root }], 'hidden cred ignored', 10);
    expect(hidden.hits).toEqual([]);
  });

  it('does not descend into hidden or ignored folders', async () => {
    const root = await makeTemp();
    const userData = await makeTemp();
    await fsp.mkdir(join(root, 'sub'));
    await fsp.writeFile(join(root, 'sub', 'visible.md'), 'findme', 'utf8');
    await fsp.writeFile(join(root, 'sub', '.hidden.md'), 'findme', 'utf8');
    await fsp.mkdir(join(root, '.hidden'));
    await fsp.writeFile(join(root, '.hidden', 'a.md'), 'findme', 'utf8');
    await fsp.mkdir(join(root, 'node_modules'));
    await fsp.writeFile(join(root, 'node_modules', 'a.md'), 'findme', 'utf8');
    const index = createKnowledgeIndex({ userDataPath: userData });

    const result = await index.search([{ pe_id: 'p1', dir: root }], 'findme', 10);
    expect(result.hits.map((hit) => hit.relative_path)).toEqual(['sub/visible.md']);
    expect(result.skipped ?? []).toEqual([]);
  });

  it('enforces per-file and total size limits', async () => {
    const root = await makeTemp();
    const userData = await makeTemp();
    await fsp.writeFile(join(root, 'a.txt'), 'abcd', 'utf8'); // 4 bytes
    await fsp.writeFile(join(root, 'b.txt'), 'efgh', 'utf8'); // 4 bytes
    await fsp.writeFile(join(root, 'c.txt'), 'ijkl', 'utf8'); // 4 bytes
    const index = createKnowledgeIndex({ userDataPath: userData, maxTotalBytes: 5 });
    const total = await index.search([{ pe_id: 'p1', dir: root }], 'abcd efgh ijkl', 10);
    expect(total.hits.map((hit) => hit.relative_path)).toEqual(['a.txt']);
    expect((total.skipped ?? []).map((skip) => [skip.relative_path, skip.reason])).toEqual([
      ['b.txt', 'too-large'],
      ['c.txt', 'too-large'],
    ]);

    const perFile = createKnowledgeIndex({ userDataPath: userData, maxFileBytes: 3 });
    const limited = await perFile.search([{ pe_id: 'p1', dir: root }], 'abcd', 10);
    expect(limited.hits).toEqual([]);
    expect((limited.skipped ?? []).map((skip) => [skip.relative_path, skip.reason])).toEqual([
      ['a.txt', 'too-large'],
      ['b.txt', 'too-large'],
      ['c.txt', 'too-large'],
    ]);
  });

  it('does not follow symlinked folders and readSection refuses paths through them', async () => {
    const root = await makeTemp();
    const outside = await makeTemp();
    const userData = await makeTemp();
    await fsp.writeFile(join(root, 'real.md'), 'visible term', 'utf8');
    await fsp.writeFile(join(outside, 'outside.md'), 'secret term', 'utf8');
    await fsp.symlink(outside, join(root, 'linkdir'), process.platform === 'win32' ? 'junction' : 'dir');

    const index = createKnowledgeIndex({ userDataPath: userData });
    const result = await index.search([{ pe_id: 'p1', dir: root }], 'secret', 10);
    expect(result.hits).toEqual([]);
    expect(result.skipped ?? []).toEqual([]);
    const visible = await index.search([{ pe_id: 'p1', dir: root }], 'visible', 10);
    expect(visible.hits.map((hit) => hit.relative_path)).toEqual(['real.md']);

    await expect(index.readSection(root, join(root, 'linkdir', 'outside.md'), { line: 1 })).rejects.toThrow(
      'Symbolic link not allowed'
    );
  });

  it('only searches roots explicitly passed in, and rejects bad roots', async () => {
    const rootA = await makeTemp();
    const rootB = await makeTemp();
    const rootC = await makeTemp();
    const userData = await makeTemp();
    await fsp.writeFile(join(rootA, 'a.md'), 'sharedterm', 'utf8');
    await fsp.writeFile(join(rootB, 'b.md'), 'sharedterm', 'utf8');
    await fsp.writeFile(join(rootC, 'c.md'), 'sharedterm uniqueterm', 'utf8');
    const index = createKnowledgeIndex({ userDataPath: userData });

    const onlyA = await index.search([{ pe_id: 'pa', dir: rootA }], 'sharedterm', 10);
    expect(onlyA.hits.map((hit) => [hit.pe_id, hit.relative_path])).toEqual([['pa', 'a.md']]);

    const both = await index.search(
      [
        { pe_id: 'pa', dir: rootA },
        { pe_id: 'pb', dir: rootB },
      ],
      'sharedterm',
      10
    );
    expect(both.hits.map((hit) => [hit.pe_id, hit.relative_path]).sort()).toEqual([
      ['pa', 'a.md'],
      ['pb', 'b.md'],
    ]);

    expect((await index.search([], 'sharedterm', 10)).hits).toEqual([]);
    expect((await index.search([{ pe_id: 'pa', dir: rootA }], '   ', 10)).hits).toEqual([]);
    await expect(index.search([{ pe_id: 'px', dir: 'relative/dir' }], 'term', 10)).rejects.toThrow(
      'Local project required'
    );
  });

  it('cites docx line, xlsx sheet and pptx slide positions', async () => {
    const root = await makeTemp();
    const userData = await makeTemp();
    await fsp.writeFile(join(root, 'doc.docx'), sampleDocx());
    await fsp.writeFile(join(root, 'book.xlsx'), sampleXlsx());
    await fsp.writeFile(join(root, 'deck.pptx'), samplePptx([2, 1]));
    const index = createKnowledgeIndex({ userDataPath: userData });

    const docHit = (await index.search([{ pe_id: 'p1', dir: root }], '白皮书', 10)).hits[0];
    expect(docHit.relative_path).toBe('doc.docx');
    expect(docHit.locator).toEqual({ line: 1 });
    expect(docHit.snippet).toContain('第一段 预算 白皮书');

    const docLine2 = (await index.search([{ pe_id: 'p1', dir: root }], '标签', 10)).hits[0];
    expect(docLine2.relative_path).toBe('doc.docx');
    expect(docLine2.locator).toEqual({ line: 2 });
    expect(docLine2.snippet).toContain('拆成两个 run');

    const sheetHit = (await index.search([{ pe_id: 'p1', dir: root }], 'hello', 10)).hits[0];
    expect(sheetHit.relative_path).toBe('book.xlsx');
    expect(sheetHit.locator).toEqual({ sheet: '预算表' });
    expect(sheetHit.snippet).toContain('Hello World');
    const summary = (await index.search([{ pe_id: 'p1', dir: root }], '42', 10)).hits[0];
    expect(summary.locator).toEqual({ sheet: 'Summary' });

    const slideHit = (await index.search([{ pe_id: 'p1', dir: root }], '议程', 10)).hits[0];
    expect(slideHit.relative_path).toBe('deck.pptx');
    expect(slideHit.locator).toEqual({ slide: 1 });
    expect(slideHit.snippet).toContain('第二张 议程');

    const sheetSections = await index.readSection(root, join(root, 'book.xlsx'), { sheet: 'Summary' });
    expect(sheetSections.map((section) => section.locator)).toEqual([{ sheet: '预算表' }, { sheet: 'Summary' }]);
    const slideSections = await index.readSection(root, join(root, 'deck.pptx'), { slide: 2 });
    expect(slideSections.map((section) => section.locator)).toEqual([{ slide: 1 }, { slide: 2 }]);

    await expect(index.readSection(root, join(root, 'book.xlsx'), { sheet: 'Missing' })).rejects.toThrow(
      'Unknown section'
    );
    await expect(index.readSection(root, join(root, 'doc.docx'), { line: 99 })).rejects.toThrow('Unknown line');
    await expect(index.readSection(root, join(root, '..', 'outside.md'), { line: 1 })).rejects.toThrow('Invalid file');
    await fsp.writeFile(join(root, 'photo.png'), 'png', 'utf8');
    await expect(index.readSection(root, join(root, 'photo.png'), { line: 1 })).rejects.toThrow('Invalid file');
    await fsp.writeFile(join(root, '.hidden.md'), 'hidden', 'utf8');
    await expect(index.readSection(root, join(root, '.hidden.md'), { line: 1 })).rejects.toThrow('Excluded file');
  });

  it('honours injected fs, userDataPath and clock', async () => {
    const root = await makeTemp();
    const userData = await makeTemp();
    await fsp.writeFile(join(root, 'a.md'), 'needle one', 'utf8');
    await fsp.writeFile(join(root, 'b.md'), 'needle two', 'utf8');

    const real = fsp as unknown as KnowledgeFs;
    let readdirCalls = 0;
    const written: string[] = [];
    const renamed: Array<[string, string]> = [];
    const wrapped: KnowledgeFs = {
      lstat: (path) => real.lstat(path),
      realpath: (path) => real.realpath(path),
      readdir: (path, options) => {
        readdirCalls++;
        return real.readdir(path, options);
      },
      readFile: ((path: string, encoding?: BufferEncoding) =>
        encoding ? real.readFile(path, encoding) : real.readFile(path)) as KnowledgeFs['readFile'],
      writeFile: (path, data, options) => {
        written.push(path);
        return real.writeFile(path, data, options);
      },
      mkdir: (path, options) => real.mkdir(path, options),
      rename: (from, to) => {
        renamed.push([from, to]);
        return real.rename(from, to);
      },
      rm: (path, options) => real.rm(path, options),
    };

    let clockCalls = 0;
    const index = createKnowledgeIndex({
      userDataPath: userData,
      fs: wrapped,
      clock: {
        now: () => {
          clockCalls++;
          return 0;
        },
      },
    });
    expect(index.cacheDir).toBe(join(userData, 'knowledge'));
    const events: KnowledgeProgress[] = [];
    const result = await index.search([{ pe_id: 'p1', dir: root }], 'needle', 10, (progress) =>
      events.push(progress)
    );

    expect(result.hits).toHaveLength(2);
    expect(readdirCalls).toBeGreaterThan(0);
    expect(clockCalls).toBeGreaterThan(0);
    expect(events).toEqual([
      { done: 0, total: 2 },
      { done: 2, total: 2 },
    ]);
    expect(written.some((path) => path.startsWith(join(userData, 'knowledge')))).toBe(true);
    expect(renamed.some(([, to]) => to.startsWith(join(userData, 'knowledge')) && to.endsWith('.json'))).toBe(true);
  });
});
