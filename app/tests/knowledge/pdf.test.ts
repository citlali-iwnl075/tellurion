// @vitest-environment node
import { copyFile, cp, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Worker } from 'node:worker_threads';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  PDF_MAX_BYTES,
  PDF_MAX_PAGES,
  PDF_MAX_TEXT_BYTES,
  PDF_PARTIAL_MARKER,
  PDF_TIMEOUT_MS,
  extractPdf,
  resolvePdfjsAssets,
  type PdfWorkerHandle,
  type PdfWorkerSpawner,
} from '../../src/main/knowledge/pdf';
import {
  PDF_ERROR_MESSAGES,
  PdfExtractError,
  extract,
  supported,
} from '../../src/main/knowledge/extract';
import { createKnowledgeIndex } from '../../src/main/knowledge/index';
import { createKnowledgeMcp, formatKnowledgeLocator } from '../../src/main/knowledge/mcpServer';
import { blankTextPdf, buildPdf, garbage, truncatedPdf } from './pdfFixtures';

/** Controllable worker stand-in; records what extractPdf does to it. */
class FakeWorker implements PdfWorkerHandle {
  readonly posted: Array<{ message: unknown; transfer?: unknown[] }> = [];
  terminateCalls = 0;
  private readonly messageListeners: Array<(message: unknown) => void> = [];
  private readonly errorListeners: Array<(error: Error) => void> = [];
  private readonly exitListeners: Array<(code: number) => void> = [];
  /** Called synchronously when extractPdf posts its run message. */
  onPost: ((worker: FakeWorker, message: unknown) => void) | null = null;

  postMessage(message: unknown, transfer?: unknown[]): void {
    this.posted.push({ message, transfer });
    this.onPost?.(this, message);
  }
  onMessage(listener: (message: unknown) => void): void {
    this.messageListeners.push(listener);
  }
  onError(listener: (error: Error) => void): void {
    this.errorListeners.push(listener);
  }
  onExit(listener: (code: number) => void): void {
    this.exitListeners.push(listener);
  }
  terminate(): Promise<number> {
    this.terminateCalls += 1;
    return Promise.resolve(1);
  }
  emitMessage(value: unknown): void {
    for (const listener of this.messageListeners) listener(value);
  }
  emitError(error: Error): void {
    for (const listener of this.errorListeners) listener(error);
  }
  emitExit(code: number): void {
    for (const listener of this.exitListeners) listener(code);
  }
}

function fakeSpawner(worker: FakeWorker): PdfWorkerSpawner {
  return () => worker;
}

let scratch = '';

beforeAll(async () => {
  scratch = await mkdtemp(join(tmpdir(), 'tellurion-pdf-'));
});

afterAll(async () => {
  if (scratch) await rm(scratch, { recursive: true, force: true });
});

describe('pdf support surface', () => {
  it('marks .pdf as supported (case-insensitive)', () => {
    expect(supported('report.pdf')).toBe(true);
    expect(supported('REPORT.PDF')).toBe(true);
    expect(supported('report.png')).toBe(false);
  });

  it('pins the public limit constants', () => {
    expect(PDF_MAX_BYTES).toBe(30 * 1024 * 1024);
    expect(PDF_MAX_PAGES).toBe(500);
    expect(PDF_MAX_TEXT_BYTES).toBe(2 * 1024 * 1024);
    expect(PDF_TIMEOUT_MS).toBe(20_000);
    expect(PDF_PARTIAL_MARKER).toBe('[PDF 只读了前面一部分]');
    expect(PDF_ERROR_MESSAGES.PDF_ENCRYPTED).toBe('Encrypted PDF');
    expect(PDF_ERROR_MESSAGES.PDF_CORRUPT).toBe('Invalid PDF');
    expect(PDF_ERROR_MESSAGES.PDF_NO_TEXT).toBe('PDF has no text');
    expect(PDF_ERROR_MESSAGES.PDF_UNAVAILABLE).toBe('PDF support unavailable');
  });

  it('resolves the installed pdfjs-dist legacy build and its bundled assets', () => {
    const assets = resolvePdfjsAssets();
    expect(assets).not.toBeNull();
    expect(assets!.entry.replace(/\\/g, '/')).toMatch(/\/pdfjs-dist\/legacy\/build\/pdf\.mjs$/);
    expect(assets!.worker.replace(/\\/g, '/')).toMatch(/\/pdfjs-dist\/legacy\/build\/pdf\.worker\.mjs$/);
    expect(assets!.cMapDir.replace(/\\/g, '/')).toMatch(/\/pdfjs-dist\/cmaps$/);
    expect(assets!.standardFontDataDir).not.toBeNull();
  });

  it('treats an explicit pdfjs dir as a strict override', () => {
    expect(resolvePdfjsAssets(join(scratch, 'missing-pdfjs'))).toBeNull();
  });

  it('accepts a flat packaged layout (pdf.mjs next to pdf.worker.mjs + cmaps)', async () => {
    const flat = join(scratch, 'flat-pdfjs');
    await mkdir(join(flat, 'cmaps'), { recursive: true });
    await writeFile(join(flat, 'pdf.mjs'), '// stub\n');
    await writeFile(join(flat, 'pdf.worker.mjs'), '// stub\n');
    const assets = resolvePdfjsAssets(flat);
    expect(assets).not.toBeNull();
    expect(assets!.entry).toBe(join(flat, 'pdf.mjs'));
    expect(assets!.worker).toBe(join(flat, 'pdf.worker.mjs'));
    expect(assets!.cMapDir).toBe(join(flat, 'cmaps'));
    expect(assets!.standardFontDataDir).toBeNull();
  });

  it('rejects a layout that is missing cmaps or the worker', async () => {
    const noCmaps = join(scratch, 'flat-no-cmaps');
    await mkdir(noCmaps, { recursive: true });
    await writeFile(join(noCmaps, 'pdf.mjs'), '// stub\n');
    await writeFile(join(noCmaps, 'pdf.worker.mjs'), '// stub\n');
    expect(resolvePdfjsAssets(noCmaps)).toBeNull();

    const noWorker = join(scratch, 'flat-no-worker');
    await mkdir(join(noWorker, 'cmaps'), { recursive: true });
    await writeFile(join(noWorker, 'pdf.mjs'), '// stub\n');
    expect(resolvePdfjsAssets(noWorker)).toBeNull();
  });
});

describe('extractPdf with the real pdfjs legacy build', () => {
  it('extracts Latin text from a single page', async () => {
    const pdf = buildPdf([{ lines: ['Hello Tellurion', 'Second line'] }]);
    const result = await extractPdf(pdf);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.partial).toBe(false);
    expect(result.partialReason).toBeNull();
    expect(result.totalPages).toBe(1);
    expect(result.pages).toHaveLength(1);
    expect(result.pages[0].page).toBe(1);
    expect(result.pages[0].text).toContain('Hello Tellurion');
    expect(result.pages[0].text).toContain('Second line');
  }, 30000);

  it('keeps page numbers across multiple pages and omits blank pages', async () => {
    const pdf = buildPdf([
      { lines: ['Alpha page'] },
      { lines: [] },
      { lines: ['Gamma page'] },
    ]);
    const result = await extractPdf(pdf);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.totalPages).toBe(3);
    expect(result.pages.map((p) => p.page)).toEqual([1, 3]);
    expect(result.pages[0].text).toContain('Alpha page');
    expect(result.pages[1].text).toContain('Gamma page');
  }, 30000);

  it('extracts Chinese text through the bundled UniGB-UCS2-H CMap', async () => {
    const pdf = buildPdf([{ chinese: ['你好，世界'], lines: ['Chinese page'] }]);
    const result = await extractPdf(pdf);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.pages[0].text).toContain('你好，世界');
    expect(result.pages[0].text).toContain('Chinese page');
  }, 30000);

  it('works from the packaged flat layout without standard_fonts (pdf.mjs + pdf.worker.mjs + cmaps only)', async () => {
    const real = resolvePdfjsAssets();
    expect(real).not.toBeNull();
    const flat = join(scratch, 'pdfjs-packaged');
    await mkdir(flat, { recursive: true });
    await copyFile(real!.entry, join(flat, 'pdf.mjs'));
    await copyFile(real!.worker, join(flat, 'pdf.worker.mjs'));
    await cp(real!.cMapDir, join(flat, 'cmaps'), { recursive: true });
    const assets = resolvePdfjsAssets(flat);
    expect(assets).not.toBeNull();
    expect(assets!.standardFontDataDir).toBeNull();
    const pdf = buildPdf([{ lines: ['packaged latin'], chinese: ['打包后中文'] }]);
    const result = await extractPdf(pdf, { pdfjsDir: flat });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.pages[0].text).toContain('packaged latin');
    expect(result.pages[0].text).toContain('打包后中文');
  }, 30000);

  it('cannot read Chinese when the CMap directory is empty, proving the bundled CMap file is loaded', async () => {
    const real = resolvePdfjsAssets();
    expect(real).not.toBeNull();
    const fake = join(scratch, 'pdfjs-no-cmaps');
    await mkdir(join(fake, 'cmaps'), { recursive: true });
    await copyFile(real!.entry, join(fake, 'pdf.mjs'));
    await copyFile(real!.worker, join(fake, 'pdf.worker.mjs'));
    const pdf = buildPdf([{ chinese: ['你好'] }]);
    const withCm = await extractPdf(pdf);
    expect(withCm.ok).toBe(true);
    if (withCm.ok) expect(withCm.pages[0].text).toContain('你好');
    const withoutCm = await extractPdf(pdf, { pdfjsDir: fake });
    expect(withoutCm.ok).toBe(false);
    if (withoutCm.ok) return;
    expect(withoutCm.code).toBe('PDF_NO_TEXT');
  }, 30000);

  it('reports encrypted PDFs with a fixed code without throwing', async () => {
    const pdf = buildPdf([{ lines: ['top secret'] }], { encrypt: { user: 'secret', owner: 'owner' } });
    const result = await extractPdf(pdf);
    expect(result).toEqual({ ok: false, code: 'PDF_ENCRYPTED' });
  }, 30000);

  it('reports corrupt PDFs (truncated and garbage) with a fixed code', async () => {
    const a = await extractPdf(truncatedPdf());
    expect(a).toEqual({ ok: false, code: 'PDF_CORRUPT' });
    const b = await extractPdf(garbage());
    expect(b).toEqual({ ok: false, code: 'PDF_CORRUPT' });
    const c = await extractPdf(new Uint8Array(0));
    expect(c).toEqual({ ok: false, code: 'PDF_CORRUPT' });
  }, 30000);

  it('reports a valid PDF without any text layer as PDF_NO_TEXT', async () => {
    const result = await extractPdf(blankTextPdf());
    expect(result).toEqual({ ok: false, code: 'PDF_NO_TEXT' });
  }, 30000);

  it('rejects input above the 30 MB limit before spawning a worker', async () => {
    let spawned = 0;
    const spawn: PdfWorkerSpawner = () => {
      spawned += 1;
      return new FakeWorker();
    };
    const result = await extractPdf(new Uint8Array(PDF_MAX_BYTES + 1), { spawn });
    expect(result).toEqual({ ok: false, code: 'PDF_TOO_LARGE' });
    expect(spawned).toBe(0);
    const custom = await extractPdf(new Uint8Array(100), { maxBytes: 50, spawn });
    expect(custom).toEqual({ ok: false, code: 'PDF_TOO_LARGE' });
    expect(spawned).toBe(0);
  });

  it('reports PDF_UNAVAILABLE when the explicit pdfjs directory does not exist', async () => {
    const result = await extractPdf(buildPdf([{ lines: ['x'] }]), { pdfjsDir: join(scratch, 'nope') });
    expect(result).toEqual({ ok: false, code: 'PDF_UNAVAILABLE' });
  });

  it('stops at maxPages and marks the output as partial', async () => {
    const pdf = buildPdf([
      { lines: ['page one'] },
      { lines: ['page two'] },
      { lines: ['page three'] },
      { lines: ['page four'] },
    ]);
    const result = await extractPdf(pdf, { maxPages: 2 });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.partial).toBe(true);
    expect(result.partialReason).toBe('pages');
    expect(result.totalPages).toBe(4);
    expect(result.pages.map((p) => p.page)).toEqual([1, 2]);
    expect(result.pages[0].text).not.toContain(PDF_PARTIAL_MARKER);
    expect(result.pages[1].text.endsWith(PDF_PARTIAL_MARKER)).toBe(true);
  }, 30000);

  it('stops when the extracted text budget is exceeded and marks the output as partial', async () => {
    const pdf = buildPdf([
      { lines: ['aaaa bbbb cccc dddd eeee'] },
      { lines: ['ffff gggg hhhh iiii jjjj'] },
      { lines: ['kkkk llll mmmm nnnn oooo'] },
    ]);
    const result = await extractPdf(pdf, { maxTextBytes: 20 });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.partial).toBe(true);
    expect(result.partialReason).toBe('text');
    const textBytes = result.pages.reduce((n, p) => n + Buffer.byteLength(p.text, 'utf8'), 0);
    // 20 bytes of kept text plus the marker (and its newline).
    expect(textBytes).toBeLessThanOrEqual(20 + Buffer.byteLength(`\n${PDF_PARTIAL_MARKER}`, 'utf8'));
    expect(result.pages[result.pages.length - 1].text.endsWith(PDF_PARTIAL_MARKER)).toBe(true);
    expect(result.pages.map((p) => p.page)).toEqual([1]);
  }, 30000);
});

describe('extractPdf worker limits and failures (injected worker)', () => {
  it('sends the asset URLs, limits and transferred bytes to the worker', async () => {
    const worker = new FakeWorker();
    worker.onPost = (w, message) => {
      const msg = message as { type: string; data: Uint8Array };
      expect(msg.type).toBe('run');
      expect(msg.data.byteLength).toBe(10);
      w.emitMessage({ type: 'done', partial: false, reason: null, totalPages: 1 });
    };
    const input = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    const result = await extractPdf(input, { spawn: fakeSpawner(worker), maxPages: 7, maxTextBytes: 123 });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    // No text pages came back, so the result is PDF_NO_TEXT.
    expect(result.code).toBe('PDF_NO_TEXT');
    expect(worker.posted).toHaveLength(1);
    const transfer = worker.posted[0].transfer;
    expect(transfer).toEqual([expect.any(ArrayBuffer)]);
    // The caller's buffer must stay intact after the transfer.
    expect(Array.from(input)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    expect(worker.terminateCalls).toBe(1);
  });

  it('settles at timeout even if worker shutdown is delayed', async () => {
    const worker = new FakeWorker();
    worker.terminate = () => new Promise<number>(() => {});
    const result = await extractPdf(buildPdf([{ lines: ['x'] }]), {
      spawn: fakeSpawner(worker), timeoutMs: 25,
    });
    expect(result).toMatchObject({ ok: true, partialReason: 'timeout' });
  }, 2000);

  it('times out with a stub worker that never answers and terminates it', async () => {
    const worker = new FakeWorker();
    const started = Date.now();
    const result = await extractPdf(buildPdf([{ lines: ['x'] }]), {
      spawn: fakeSpawner(worker),
      timeoutMs: 40,
    });
    expect(Date.now() - started).toBeGreaterThanOrEqual(30);
    expect(worker.terminateCalls).toBe(1);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.partial).toBe(true);
    expect(result.partialReason).toBe('timeout');
    expect(result.pages).toEqual([{ page: 1, text: PDF_PARTIAL_MARKER }]);
  });

  it('really terminates a worker thread that is stuck in an infinite loop', async () => {
    let stuck: Worker | null = null;
    let exitPromise: Promise<number> | null = null;
    const spawn: PdfWorkerSpawner = () => {
      const w = new Worker('while (true) {}', { eval: true });
      stuck = w;
      exitPromise = new Promise<number>((resolve) => w.on('exit', (code) => resolve(code)));
      return {
        postMessage: () => undefined,
        onMessage: () => undefined,
        onError: () => undefined,
        onExit: () => undefined,
        terminate: () => w.terminate(),
      };
    };
    const started = Date.now();
    const result = await extractPdf(buildPdf([{ lines: ['x'] }]), { spawn, timeoutMs: 80 });
    expect(Date.now() - started).toBeLessThan(5000);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.partialReason).toBe('timeout');
    // The stuck thread must actually have exited because terminate() killed it.
    const code = await Promise.race([
      exitPromise!,
      new Promise<number>((_, reject) => setTimeout(() => reject(new Error('worker still alive')), 3000)),
    ]);
    expect(code).toBe(1);
    expect(stuck).not.toBeNull();
  });

  it('returns PDF_CORRUPT when spawning throws', async () => {
    const spawn: PdfWorkerSpawner = () => {
      throw new Error('cannot spawn');
    };
    const result = await extractPdf(buildPdf([{ lines: ['x'] }]), { spawn });
    expect(result).toEqual({ ok: false, code: 'PDF_CORRUPT' });
  });

  it('returns PDF_CORRUPT when the worker errors or exits before sending anything', async () => {
    const w1 = new FakeWorker();
    w1.onPost = (w) => queueMicrotask(() => w.emitError(new Error('boom')));
    expect(await extractPdf(buildPdf([{ lines: ['x'] }]), { spawn: fakeSpawner(w1) })).toEqual({
      ok: false,
      code: 'PDF_CORRUPT',
    });
    expect(w1.terminateCalls).toBe(1);

    const w2 = new FakeWorker();
    w2.onPost = (w) => queueMicrotask(() => w.emitExit(1));
    expect(await extractPdf(buildPdf([{ lines: ['x'] }]), { spawn: fakeSpawner(w2) })).toEqual({
      ok: false,
      code: 'PDF_CORRUPT',
    });
    expect(w2.terminateCalls).toBe(1);
  });

  it('keeps pages already received when the worker dies mid-way', async () => {
    const worker = new FakeWorker();
    worker.onPost = (w) => {
      w.emitMessage({ type: 'page', page: 1, text: 'first page' });
      w.emitMessage({ type: 'page', page: 2, text: 'second page' });
      w.emitExit(1);
    };
    const result = await extractPdf(buildPdf([{ lines: ['x'] }]), { spawn: fakeSpawner(worker) });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.partial).toBe(true);
    expect(result.partialReason).toBe('worker');
    expect(result.pages).toHaveLength(2);
    expect(result.pages[1].text).toBe(`second page\n${PDF_PARTIAL_MARKER}`);
  });

  it('clips an oversized page on the main side when the worker ignores its budget', async () => {
    const worker = new FakeWorker();
    worker.onPost = (w) => {
      w.emitMessage({ type: 'page', page: 1, text: '0123456789'.repeat(3) });
      w.emitMessage({ type: 'done', partial: false, reason: null, totalPages: 2 });
    };
    const result = await extractPdf(buildPdf([{ lines: ['x'] }]), {
      spawn: fakeSpawner(worker),
      maxTextBytes: 10,
    });
    expect(worker.terminateCalls).toBe(1);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.partial).toBe(true);
    expect(result.partialReason).toBe('text');
    expect(result.pages).toHaveLength(1);
    expect(result.pages[0].text.startsWith('0123456789\n')).toBe(true);
    expect(result.pages[0].text.endsWith(PDF_PARTIAL_MARKER)).toBe(true);
  });

  it('passes through fixed error codes from the worker (unknown codes become PDF_CORRUPT)', async () => {
    const cases: Array<[unknown, string]> = [
      ['PDF_ENCRYPTED', 'PDF_ENCRYPTED'],
      ['PDF_NO_TEXT', 'PDF_NO_TEXT'],
      ['PDF_CORRUPT', 'PDF_CORRUPT'],
      ['PDF_TOO_LARGE', 'PDF_CORRUPT'],
      ['anything else', 'PDF_CORRUPT'],
    ];
    for (const [code, expected] of cases) {
      const worker = new FakeWorker();
      worker.onPost = (w) => w.emitMessage({ type: 'error', code });
      const result = await extractPdf(buildPdf([{ lines: ['x'] }]), { spawn: fakeSpawner(worker) });
      expect(result).toEqual({ ok: false, code: expected });
      expect(worker.terminateCalls).toBe(1);
    }
  });

  it('treats a partial done without a usable reason as a worker-side partial', async () => {
    const worker = new FakeWorker();
    worker.onPost = (w) => {
      w.emitMessage({ type: 'page', page: 1, text: 'first' });
      w.emitMessage({ type: 'done', partial: true, reason: 'mystery', totalPages: 3 });
    };
    const result = await extractPdf(buildPdf([{ lines: ['x'] }]), { spawn: fakeSpawner(worker) });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.partial).toBe(true);
    expect(result.partialReason).toBe('worker');
    expect(result.totalPages).toBe(3);
    expect(result.pages[0].text).toBe(`first\n${PDF_PARTIAL_MARKER}`);
  });

  it('ignores malformed page messages and never throws on junk', async () => {
    const worker = new FakeWorker();
    worker.onPost = (w) => {
      w.emitMessage(null);
      w.emitMessage('nope');
      w.emitMessage({ type: 'page', page: 0, text: 'zero' });
      w.emitMessage({ type: 'page', page: 1.5, text: 'fraction' });
      w.emitMessage({ type: 'page', page: 1, text: 42 });
      w.emitMessage({ type: 'page', page: 1, text: '  ' });
      w.emitMessage({ type: 'unknown' });
      w.emitMessage({ type: 'done', partial: false, reason: null, totalPages: 1 });
    };
    const result = await extractPdf(buildPdf([{ lines: ['x'] }]), { spawn: fakeSpawner(worker) });
    expect(result).toEqual({ ok: false, code: 'PDF_NO_TEXT' });
  });

  it('works with ArrayBuffer input as well as Uint8Array', async () => {
    const worker = new FakeWorker();
    worker.onPost = (w) => {
      w.emitMessage({ type: 'page', page: 1, text: 'from arraybuffer' });
      w.emitMessage({ type: 'done', partial: false, reason: null, totalPages: 1 });
    };
    const bytes = new Uint8Array(buildPdf([{ lines: ['x'] }]));
    const result = await extractPdf(bytes.buffer as ArrayBuffer, { spawn: fakeSpawner(worker) });
    expect(result).toMatchObject({ ok: true, partial: false });
    if (result.ok) expect(result.pages[0].text).toBe('from arraybuffer');
  });
});

describe('extract() integration with the pdf path', () => {
  async function writeTemp(name: string, data: Buffer): Promise<string> {
    const dir = await mkdtemp(join(scratch, 'case-'));
    const file = join(dir, name);
    await writeFile(file, data);
    return file;
  }

  it('returns one section per page with a page locator', async () => {
    const file = await writeTemp(
      'multi.pdf',
      buildPdf([{ lines: ['Intro page'] }, { chinese: ['第二页'], lines: ['Second page'] }])
    );
    const sections = await extract(file);
    expect(sections).toHaveLength(2);
    expect(sections[0].locator).toEqual({ page: 1 });
    expect(sections[0].text).toContain('Intro page');
    expect(sections[1].locator).toEqual({ page: 2 });
    expect(sections[1].text).toContain('Second page');
    expect(sections[1].text).toContain('第二页');
  }, 30000);

  it('maps encrypted, corrupt and text-less PDFs to PdfExtractError with skip reasons', async () => {
    const encrypted = await writeTemp(
      'enc.pdf',
      buildPdf([{ lines: ['secret'] }], { encrypt: { user: 'pw', owner: 'owner' } })
    );
    await expect(extract(encrypted)).rejects.toMatchObject({
      name: 'PdfExtractError',
      code: 'PDF_ENCRYPTED',
      skipReason: 'pdf-encrypted',
      message: 'Encrypted PDF',
    });

    const corrupt = await writeTemp('bad.pdf', truncatedPdf());
    await expect(extract(corrupt)).rejects.toMatchObject({
      code: 'PDF_CORRUPT',
      skipReason: 'pdf-corrupt',
      message: 'Invalid PDF',
    });

    const blank = await writeTemp('scan.pdf', blankTextPdf());
    await expect(extract(blank)).rejects.toMatchObject({
      code: 'PDF_NO_TEXT',
      skipReason: 'pdf-no-text',
      message: 'PDF has no text',
    });
  }, 30000);

  it('reports an over-limit PDF as too large (RangeError, skip reason too-large)', async () => {
    const file = await writeTemp('big.pdf', buildPdf([{ lines: ['hello world hello world'] }]));
    await expect(extract(file, { maxBytes: 100 })).rejects.toBeInstanceOf(RangeError);
    await expect(extract(file, { maxBytes: 100 })).rejects.toThrow(/too large/i);
  }, 30000);

  it('reports PDF_UNAVAILABLE through extract when the pdfjs dir is broken', async () => {
    const file = await writeTemp('ok.pdf', buildPdf([{ lines: ['hello'] }]));
    const error = await extract(file, { pdf: { pdfjsDir: join(scratch, 'missing') } }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(PdfExtractError);
    expect((error as PdfExtractError).code).toBe('PDF_UNAVAILABLE');
    expect((error as PdfExtractError).skipReason).toBe('unreadable');
  });

  it('leaves extraction of non-pdf files untouched', async () => {
    const file = await writeTemp('note.txt', Buffer.from('plain text line\n', 'utf8'));
    const sections = await extract(file);
    expect(sections[0].locator).toEqual({ line: 1 });
    expect(sections[0].text).toContain('plain text line');
  });
});

describe('knowledge index and MCP with PDF files', () => {
  it('indexes PDF text with page locators and reports fixed skip reasons', async () => {
    const rootDir = await mkdtemp(join(scratch, 'root-'));
    const userDataPath = await mkdtemp(join(scratch, 'userdata-'));
    await writeFile(join(rootDir, 'report.pdf'), buildPdf([{ lines: ['quarterly revenue summary'] }, { chinese: ['年度报告'] }]));
    await writeFile(
      join(rootDir, 'locked.pdf'),
      buildPdf([{ lines: ['locked content'] }], { encrypt: { user: 'pw', owner: 'owner' } })
    );
    await writeFile(join(rootDir, 'broken.pdf'), truncatedPdf());
    await writeFile(join(rootDir, 'scan.pdf'), blankTextPdf());
    await writeFile(join(rootDir, 'note.txt'), 'quarterly notes\n');

    const index = createKnowledgeIndex({ userDataPath });
    const result = await index.search([{ pe_id: 'pe1', dir: rootDir }], 'quarterly', 10);
    expect(result.hits.some((h) => h.relative_path === 'report.pdf' && h.locator?.page === 1)).toBe(true);
    expect(result.hits.some((h) => h.relative_path === 'note.txt')).toBe(true);

    const chineseHit = await index.search([{ pe_id: 'pe1', dir: rootDir }], '年度报告', 10);
    expect(chineseHit.hits.some((h) => h.relative_path === 'report.pdf' && h.locator?.page === 2)).toBe(true);

    const reasonsByFile = Object.fromEntries(
      (result.skipped ?? []).map((entry) => [entry.relative_path, entry.reason])
    );
    expect(reasonsByFile['locked.pdf']).toBe('pdf-encrypted');
    expect(reasonsByFile['broken.pdf']).toBe('pdf-corrupt');
    expect(reasonsByFile['scan.pdf']).toBe('pdf-no-text');

    const sections = await index.readSection(rootDir, join(rootDir, 'report.pdf'), { page: 2 });
    expect(sections.some((s) => s.locator.page === 2 && s.text.includes('年度报告'))).toBe(true);
  }, 45000);

  it('exposes PDF page locators through the MCP tools and maps PDF errors to safe text', async () => {
    const rootDir = await mkdtemp(join(scratch, 'mcp-root-'));
    const userDataPath = await mkdtemp(join(scratch, 'mcp-userdata-'));
    await writeFile(join(rootDir, 'guide.pdf'), buildPdf([{ lines: ['setup instructions'] }, { lines: ['troubleshooting'] }]));
    await writeFile(
      join(rootDir, 'locked.pdf'),
      buildPdf([{ lines: ['secret'] }], { encrypt: { user: 'pw', owner: 'owner' } })
    );

    expect(formatKnowledgeLocator({ page: 2 })).toBe('page 2');

    const mcp = createKnowledgeMcp({
      roots: [{ id: 'r1', name: 'Docs', dir: rootDir }],
      userDataPath,
    });
    const toolResult = (response: unknown): { text: string; isError: boolean } => {
      const result = (response as { result?: { content?: Array<{ text?: string }>; isError?: boolean } }).result;
      if (!result) throw new Error(`missing result: ${JSON.stringify(response)}`);
      return { text: result.content?.[0]?.text ?? '', isError: result.isError === true };
    };

    const searchResp = await mcp.handle({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'search_files', arguments: { query: 'troubleshooting' } },
    });
    expect(toolResult(searchResp).text).toContain('guide.pdf (page 2)');

    const readResp = await mcp.handle({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: {
        name: 'read_section',
        arguments: { root_id: 'r1', relative_path: 'guide.pdf', locator: { page: 2 } },
      },
    });
    const read = toolResult(readResp);
    expect(read.isError).toBe(false);
    expect(read.text).toContain('guide.pdf (page 2)');
    expect(read.text).toContain('troubleshooting');

    const lockedResp = await mcp.handle({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: {
        name: 'read_section',
        arguments: { root_id: 'r1', relative_path: 'locked.pdf', locator: { page: 1 } },
      },
    });
    const locked = toolResult(lockedResp);
    expect(locked.isError).toBe(true);
    expect(locked.text).toBe('That PDF is encrypted and cannot be read.');
  }, 45000);
});
