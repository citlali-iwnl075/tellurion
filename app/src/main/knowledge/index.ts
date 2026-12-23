import { createHash, randomUUID } from 'node:crypto';
import { basename, join, relative, resolve, sep } from 'node:path';
import type {
  KnowledgeFile,
  KnowledgeFs,
  KnowledgeIndex,
  KnowledgeIndexOptions,
  KnowledgeLocator,
  KnowledgeProgressCallback,
  KnowledgeRoot,
  KnowledgeSearchResult,
  KnowledgeSection,
  KnowledgeSkippedFile,
} from '../../shared/knowledge/types';
import { renameWithRetry } from '../fsRetry';
import { MAX_FILE_BYTES, OfficeExtractError, PdfExtractError, extract, supported } from './extract';
import type { PdfExtractOptions } from './pdf';
import { existingChild, inside, localPath, nodeKnowledgeFs, rootPath } from './paths';

/**
 * Local knowledge index (ported from the old app's
 * `process/knowledge/index.ts`).
 *
 *  - Index files live under `<userDataPath>/knowledge/<sha256(root)>.json`.
 *  - Only roots explicitly passed to `search()` are walked; nothing is
 *    discovered automatically.
 *  - Hidden / ignored folders and files are skipped, symlinks are never
 *    followed, each file is capped at `maxFileBytes` (50 MiB default) and the
 *    corpus is capped at `maxTotalBytes`.
 *  - Per-file sections are cached by (mtimeMs, size), so unchanged files are
 *    not re-extracted.
 */

export const KNOWLEDGE_DIR_NAME = 'knowledge';
export const MAX_TOTAL_BYTES = 256 * 1024 * 1024;
// S433: bumped from 1 — Office extraction output changed (worker thread, DOCX
// headings/tables, PPTX notes) so old cache entries must not be reused.
export const CACHE_VERSION = 2;

type Skip =
  | 'too-large'
  | 'unreadable'
  | 'no-text'
  | 'pdf-encrypted'
  | 'pdf-corrupt'
  | 'pdf-no-text'
  | 'office-encrypted'
  | 'office-corrupt';
type Entry = { mtimeMs: number; size: number; sections: KnowledgeSection[]; reason?: Skip };
type Index = Map<string, Entry>;

const ignored = new Set([
  'node_modules',
  'target',
  'dist',
  'build',
  'out',
  '__pycache__',
  'vendor',
  'coverage',
  'bower_components',
]);

function allowed(name: string): boolean {
  return (
    !name.startsWith('.') &&
    !name.startsWith('~$') &&
    !ignored.has(name.toLowerCase()) &&
    !/^(credentials|secrets?|service[-_]account|package-lock|tsconfig\.tsbuildinfo)(\.|$)/i.test(name)
  );
}

/** Same hidden/ignored name rules as the index walker (for the file list). */
export function allowedKnowledgeName(name: string): boolean {
  return allowed(name);
}

/** Per-root JSON index filename (`<cacheDir>/<sha256(root)>.json`). */
export function knowledgeCacheFile(cacheDir: string, root: string): string {
  return join(cacheDir, createHash('sha256').update(root).digest('hex') + '.json');
}

/** Split a section into ~800-character chunks, preferring line boundaries. */
export function chunks(section: KnowledgeSection): KnowledgeSection[] {
  const result: KnowledgeSection[] = [];
  let line = section.locator.line;
  for (let start = 0; start < section.text.length; ) {
    let end = Math.min(start + 800, section.text.length);
    if (end < section.text.length) {
      const split = section.text.lastIndexOf('\n', end - 1);
      if (split > start + 400) end = split + 1;
    }
    const text = section.text.slice(start, end);
    if (text.trim()) result.push({ text, locator: line ? { line } : section.locator });
    if (line) line += text.split('\n').length - 1;
    start = end;
  }
  return result;
}

/**
 * Tokenizer copied from the old app: Latin/digit runs stay whole; CJK runs
 * (Han, Hiragana, Katakana, Hangul) become overlapping bigrams; single
 * characters stay single.
 */
export function tokens(input: string): string[] {
  const words: string[] = [];
  for (const m of input
    .toLowerCase()
    .matchAll(/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]+|[\p{Script=Latin}\p{N}]+/gu)) {
    const term = m[0];
    if (term.length === 1 || /^[\p{Script=Latin}\p{N}]/u.test(term)) words.push(term);
    else for (let i = 1; i < term.length; i++) words.push(term.slice(i - 1, i + 1));
  }
  return words;
}

export function createKnowledgeIndex(options: KnowledgeIndexOptions): KnowledgeIndex {
  if (!options || typeof options.userDataPath !== 'string' || !options.userDataPath.trim()) {
    throw new TypeError('userDataPath is required');
  }
  const fsImpl: KnowledgeFs = options.fs ?? nodeKnowledgeFs;
  const clock = options.clock ?? { now: () => Date.now() };
  const maxFileBytes = options.maxFileBytes ?? MAX_FILE_BYTES;
  const maxTotalBytes = options.maxTotalBytes ?? MAX_TOTAL_BYTES;
  const cacheDir = resolve(options.userDataPath, KNOWLEDGE_DIR_NAME);
  const pdfOptions: PdfExtractOptions | undefined = options.pdfjsDir ? { pdfjsDir: options.pdfjsDir } : undefined;

  async function files(root: string): Promise<string[]> {
    const result: string[] = [];
    async function walk(dir: string) {
      const entries = await fsImpl.readdir(dir, { withFileTypes: true });
      entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
      for (const item of entries) {
        if (item.isSymbolicLink() || !allowed(item.name)) continue;
        const file = join(dir, item.name);
        if (file === cacheDir) continue;
        if (item.isDirectory()) await walk(file).catch((): undefined => undefined);
        else if (item.isFile() && supported(file)) result.push(relative(root, file).split(sep).join('/'));
      }
    }
    await walk(root);
    return result;
  }

  async function refresh(root: string, paths: string[], advance: () => void): Promise<Index> {
    const filename = knowledgeCacheFile(cacheDir, root);
    let previous: Index = new Map();
    try {
      const saved: unknown = JSON.parse(await fsImpl.readFile(filename, 'utf8'));
      if (
        saved &&
        typeof saved === 'object' &&
        (saved as { version?: unknown }).version === CACHE_VERSION &&
        Array.isArray((saved as { entries?: unknown }).entries)
      ) {
        previous = new Map((saved as { entries: [string, Entry][] }).entries);
      }
    } catch {
      /* Missing or incomplete cache is rebuilt. */
    }
    const next: Index = new Map();
    let changed = false;
    let totalBytes = 0;
    for (const relativePath of paths) {
      try {
        const file = await existingChild(root, relativePath, fsImpl);
        const stat = await fsImpl.lstat(file);
        if (!stat.isFile()) throw new Error('Not a file');
        const { mtimeMs, size } = stat;
        if (size > maxFileBytes) throw new RangeError('Document too large');
        if (totalBytes + size > maxTotalBytes) throw new RangeError('Index quota exceeded');
        totalBytes += size;
        const old = previous.get(relativePath);
        if (old && old.size === size && old.mtimeMs === mtimeMs && old.reason !== 'unreadable') {
          next.set(relativePath, old);
          continue;
        }
        changed = true;
        const sections = (await extract(file, { fs: fsImpl, maxBytes: maxFileBytes, pdf: pdfOptions })).flatMap(chunks);
        next.set(relativePath, { mtimeMs, size, sections, reason: sections.length ? undefined : 'no-text' });
      } catch (e) {
        changed = true;
        next.set(relativePath, {
          mtimeMs: -1,
          size: -1,
          sections: [],
          reason:
            e instanceof RangeError
              ? 'too-large'
              : e instanceof PdfExtractError
                ? (e.skipReason as Skip)
                : e instanceof OfficeExtractError
                  ? (e.skipReason as Skip)
                  : 'unreadable',
        });
      } finally {
        advance();
      }
    }
    if (changed || next.size !== previous.size) {
      const tmp = filename + '.' + randomUUID() + '.tmp';
      try {
        await fsImpl.mkdir(cacheDir, { recursive: true, mode: 0o700 });
        await fsImpl.writeFile(tmp, JSON.stringify({ version: CACHE_VERSION, entries: [...next] }), {
          mode: 0o600,
          flag: 'wx',
        });
        await renameWithRetry(fsImpl, tmp, filename);
      } catch {
        await fsImpl.rm(tmp, { force: true }).catch((): undefined => undefined);
      }
    }
    return next;
  }

  async function search(
    roots: readonly KnowledgeRoot[],
    query: string,
    limit = 10,
    progress: KnowledgeProgressCallback = () => {}
  ): Promise<KnowledgeSearchResult> {
    const terms = [...new Set(tokens(query.trim().slice(0, 512)))];
    if (!terms.length) return { hits: [] };
    const data = await Promise.all(
      roots.map(async (root) => {
        const dir = await rootPath(root.dir, fsImpl);
        return { dir, pe_id: root.pe_id, paths: await files(dir) };
      })
    );
    const total = data.reduce((n, r) => n + r.paths.length, 0);
    let done = 0;
    let last = 0;
    progress({ done, total });
    const advance = () => {
      done++;
      if (done === total || clock.now() - last >= 120) {
        last = clock.now();
        progress({ done, total });
      }
    };
    const skipped: KnowledgeSkippedFile[] = [];
    const matches: {
      entry: KnowledgeFile;
      section: KnowledgeSection;
      length: number;
      counts: Map<string, number>;
    }[] = [];
    // Build postings only for requested terms. Avoid keeping a second full copy
    // of a codebase in RAM.
    const df = new Map(terms.map((t) => [t, 0]));
    let count = 0;
    let lengthSum = 0;
    for (const { dir, pe_id, paths } of data) {
      const index = await refresh(dir, paths, advance);
      for (const [relativePath, file] of index) {
        const entry: KnowledgeFile = { pe_id, relative_path: relativePath, name: basename(relativePath) };
        if (file.reason) skipped.push({ ...entry, reason: file.reason });
        for (const section of file.sections) {
          const words = tokens(section.text);
          count++;
          lengthSum += words.length;
          const counts = new Map<string, number>();
          for (const word of words) if (df.has(word)) counts.set(word, (counts.get(word) ?? 0) + 1);
          for (const t of terms) if (t.length === 1 && !counts.has(t) && section.text.includes(t)) counts.set(t, 1);
          for (const t of counts.keys()) df.set(t, (df.get(t) ?? 0) + 1);
          if (counts.size) matches.push({ entry, section, length: words.length, counts });
        }
      }
    }
    const avg = Math.max(1, lengthSum / (count || 1));
    const hits = matches
      .map(({ entry, section, length, counts }) => {
        let score = 0;
        let best = 0;
        let at = 0;
        for (const [term, freq] of counts) {
          const n = df.get(term) ?? 0;
          const weight =
            (Math.log(1 + (count - n + 0.5) / (n + 0.5)) * freq * 2.2) / (freq + 1.2 * (0.25 + (0.75 * length) / avg));
          score += weight;
          if (weight > best) {
            best = weight;
            at = section.text.toLowerCase().indexOf(term);
          }
        }
        const start = Math.max(0, at - 80);
        const locator = { ...section.locator };
        if (locator.line) locator.line += section.text.slice(0, at).split('\n').length - 1;
        return {
          name: entry.name,
          pe_id: entry.pe_id,
          relative_path: entry.relative_path,
          locator,
          snippet: section.text.slice(start, start + 240).trim(),
          score,
        };
      })
      .sort((a, b) => b.score - a.score)
      .slice(0, Math.max(1, Math.min(50, limit)));
    return { hits, skipped };
  }

  async function readSection(
    root: string,
    file: string,
    locator: KnowledgeLocator
  ): Promise<KnowledgeSection[]> {
    if (!localPath(root)) throw new Error('Local project required');
    const dir = await rootPath(root, fsImpl);
    if (!inside(dir, file) || !supported(file)) throw new Error('Invalid file');
    const relativePath = relative(dir, file);
    if (!relativePath.split(sep).every(allowed)) throw new Error('Excluded file');
    const target = await existingChild(dir, relativePath, fsImpl);
    const sections = await extract(target, { fs: fsImpl, maxBytes: maxFileBytes, pdf: pdfOptions });
    if (locator.line && sections[0]?.locator.line) {
      const lines = sections[0].text.split('\n');
      if (locator.line > lines.length) throw new Error('Unknown line');
      const start = Math.max(0, locator.line - 21);
      return [{ locator: { line: start + 1 }, text: lines.slice(start, locator.line + 20).join('\n') }];
    }
    const i = sections.findIndex(
      (s) =>
        s.locator.page === locator.page &&
        s.locator.slide === locator.slide &&
        s.locator.sheet === locator.sheet &&
        s.locator.line === locator.line
    );
    if (i < 0) throw new Error('Unknown section');
    return sections.slice(Math.max(i - 1, 0), i + 2);
  }

  return { cacheDir, search, readSection };
}
