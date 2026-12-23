// S422 (#103): PDF text extraction for the knowledge library.
//
// pdf.js (pdfjs-dist legacy build, text only) runs inside a short-lived
// worker_threads worker so a huge or pathological PDF can never block the main
// process and a timeout can really kill the parser (worker.terminate()).
//
// Safety:
//  - legacy build, no DOM, no font face rendering (disableFontFace, useSystemFonts: false)
//  - no wasm (useWasm: false), no XFA (enableXfa: false), no remote fetch
//    (useWorkerFetch: false, cMapUrl / standardFontDataUrl are plain filesystem paths:
//    pdf.js' Node binary data factory reads them with fs.readFile, never the network)
//  - pdf.js never executes PDF scripts during getTextContent() extraction.
//
// Limits (hard caps; when hit the result is partial and the caller adds
// PDF_PARTIAL_MARKER): 30 MB input, 500 pages, 2 MB extracted text, 20 seconds.
//
// Fixed failure codes (never thrown): PDF_ENCRYPTED, PDF_CORRUPT, PDF_NO_TEXT,
// PDF_TOO_LARGE, PDF_UNAVAILABLE.

import { existsSync } from 'node:fs';
import { dirname, join, basename, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { Worker } from 'node:worker_threads';

export const PDF_MAX_BYTES = 30 * 1024 * 1024;
export const PDF_MAX_PAGES = 500;
export const PDF_MAX_TEXT_BYTES = 2 * 1024 * 1024;
export const PDF_TIMEOUT_MS = 20_000;
export const PDF_PARTIAL_MARKER = '[PDF 只读了前面一部分]';

export type PdfErrorCode = 'PDF_ENCRYPTED' | 'PDF_CORRUPT' | 'PDF_NO_TEXT' | 'PDF_TOO_LARGE' | 'PDF_UNAVAILABLE';
export type PdfPartialReason = 'pages' | 'text' | 'timeout' | 'worker';

export interface PdfExtractedPage {
  page: number;
  text: string;
}

export interface PdfExtractSuccess {
  ok: true;
  pages: PdfExtractedPage[];
  partial: boolean;
  partialReason: PdfPartialReason | null;
  totalPages: number;
}

export interface PdfExtractFailure {
  ok: false;
  code: PdfErrorCode;
}

export type PdfExtractResult = PdfExtractSuccess | PdfExtractFailure;

export interface PdfjsAssets {
  /** absolute path of legacy/build/pdf.mjs (or pdf.mjs in a flat packaged layout) */
  entry: string;
  /** absolute path of pdf.worker.mjs next to the entry */
  worker: string;
  /** absolute path of the CMaps directory (shipped Chinese subset) */
  cMapDir: string;
  /** absolute path of standard_fonts when present next to the CMaps */
  standardFontDataDir: string | null;
}

export interface PdfWorkerHandle {
  postMessage(message: unknown, transfer?: ArrayBuffer[]): void;
  onMessage(listener: (message: unknown) => void): void;
  onError(listener: (error: Error) => void): void;
  onExit(listener: (code: number) => void): void;
  terminate(): Promise<number> | number;
}

export type PdfWorkerSpawner = (script: string, workerData: Record<string, unknown>) => PdfWorkerHandle;

export interface PdfExtractOptions {
  /** max input size in bytes (default PDF_MAX_BYTES) */
  maxBytes?: number;
  /** max pages to read (default PDF_MAX_PAGES) */
  maxPages?: number;
  /** max extracted UTF-8 text bytes (default PDF_MAX_TEXT_BYTES) */
  maxTextBytes?: number;
  /** wall clock limit in milliseconds (default PDF_TIMEOUT_MS) */
  timeoutMs?: number;
  /** explicit pdfjs-dist directory or packaged `resources/pdfjs` directory */
  pdfjsDir?: string;
  /** test seam: replace the worker_threads Worker */
  spawn?: PdfWorkerSpawner;
}

// ---------------------------------------------------------------------------
// worker script (evaluated with worker_threads eval: true; CJS syntax)

export const PDF_WORKER_SCRIPT = String.raw`
'use strict';
const { parentPort, workerData } = require('node:worker_threads');

// Keep the worker silent: pdf.js prints load-time notices through console.log
// and this worker must never write into the parent's stdout (the knowledge MCP
// entry speaks JSON-RPC over stdout).
for (const key of ['log', 'info', 'warn', 'error', 'debug', 'trace']) {
  console[key] = function () {};
}

function itemsToText(items) {
  let out = '';
  for (const item of items || []) {
    if (!item || typeof item.str !== 'string') continue;
    out += item.str;
    if (item.hasEOL) out += '\n';
  }
  return out;
}

function clipUtf8(text, maxBytes) {
  if (maxBytes <= 0) return '';
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return text;
  let out = Buffer.from(text, 'utf8').subarray(0, maxBytes).toString('utf8');
  while (out.endsWith('\uFFFD')) out = out.slice(0, -1);
  return out;
}

function codeFor(err) {
  const name = err && err.name ? String(err.name) : '';
  const code = err && typeof err.code === 'number' ? err.code : null;
  // PasswordException (need password / incorrect password)
  if (name === 'PasswordException' || code === 1 || code === 2) return 'PDF_ENCRYPTED';
  return 'PDF_CORRUPT';
}

parentPort.once('message', (message) => {
  void (async () => {
    if (!message || message.type !== 'run' || !(message.data instanceof Uint8Array)) {
      parentPort.postMessage({ type: 'error', code: 'PDF_CORRUPT' });
      return;
    }
    let task = null;
    try {
      const pdfjs = await import(workerData.entryUrl);
      try {
        pdfjs.GlobalWorkerOptions.workerSrc = workerData.workerSrcUrl;
      } catch {}
      const dirUrl = (dir) => {
        const posix = String(dir).replace(/\\/g, '/');
        return posix.endsWith('/') ? posix : posix + '/';
      };
      task = pdfjs.getDocument({
        data: message.data,
        cMapUrl: dirUrl(workerData.cMapDir),
        cMapPacked: true,
        standardFontDataUrl: workerData.standardFontDataDir ? dirUrl(workerData.standardFontDataDir) : undefined,
        disableFontFace: true,
        useSystemFonts: false,
        useWorkerFetch: false,
        disableStream: true,
        disableAutoFetch: true,
        disableRange: true,
        isOffscreenCanvasSupported: false,
        isImageDecoderSupported: false,
        useWasm: false,
        enableXfa: false,
        verbosity: 0,
      });
      const doc = await task.promise;
      const totalPages = doc.numPages;
      const maxPages = Math.min(totalPages, workerData.maxPages);
      let budget = workerData.maxTextBytes;
      let textLimitHit = false;
      for (let pageNumber = 1; pageNumber <= maxPages; pageNumber++) {
        const page = await doc.getPage(pageNumber);
        const content = await page.getTextContent();
        let text = itemsToText(content.items);
        if (typeof page.cleanup === 'function') page.cleanup();
        const len = Buffer.byteLength(text, 'utf8');
        if (len > budget) {
          text = clipUtf8(text, budget);
          textLimitHit = true;
        }
        budget -= Buffer.byteLength(text, 'utf8');
        parentPort.postMessage({ type: 'page', page: pageNumber, text: text, truncated: textLimitHit });
        if (textLimitHit) break;
      }
      if (textLimitHit) {
        parentPort.postMessage({ type: 'done', partial: true, reason: 'text', totalPages: totalPages });
      } else if (totalPages > maxPages) {
        parentPort.postMessage({ type: 'done', partial: true, reason: 'pages', totalPages: totalPages });
      } else {
        parentPort.postMessage({ type: 'done', partial: false, reason: null, totalPages: totalPages });
      }
    } catch (err) {
      parentPort.postMessage({ type: 'error', code: codeFor(err) });
    } finally {
      if (task && typeof task.destroy === 'function') {
        try {
          await task.destroy();
        } catch {}
      }
    }
  })();
});
`;

// ---------------------------------------------------------------------------
// asset resolution

function layoutFor(dir: string): PdfjsAssets | null {
  const npmEntry = join(dir, 'legacy', 'build', 'pdf.mjs');
  const flatEntry = join(dir, 'pdf.mjs');
  const entry = existsSync(npmEntry) ? npmEntry : existsSync(flatEntry) ? flatEntry : null;
  if (!entry) return null;
  const worker = join(dirname(entry), 'pdf.worker.mjs');
  const cMapDir = join(dir, 'cmaps');
  if (!existsSync(worker) || !existsSync(cMapDir)) return null;
  const standardDir = join(dir, 'standard_fonts');
  return {
    entry,
    worker,
    cMapDir,
    standardFontDataDir: existsSync(standardDir) ? standardDir : null,
  };
}

// Only load trusted parser assets, never a project's node_modules or inherited env.
export function resolvePdfjsAssets(pdfjsDir?: string): PdfjsAssets | null {
  if (pdfjsDir) return layoutFor(pdfjsDir);
  const script = dirname(process.argv[1] ?? '');
  if (basename(script) === 'mcp' && basename(dirname(script)) === 'resources') {
    return layoutFor(join(dirname(script), 'pdfjs'));
  }
  const resources = (process as { resourcesPath?: string }).resourcesPath;
  if (resources && (existsSync(join(resources, 'app.asar')) || existsSync(join(resources, 'pdfjs')))) {
    return layoutFor(join(resources, 'pdfjs'));
  }
  let dir = __dirname;
  for (let i = 0; i < 6; i++) {
    const assets = layoutFor(join(dir, 'node_modules', 'pdfjs-dist'));
    if (assets) return assets;
    dir = dirname(dir);
  }
  return null;
}

// ---------------------------------------------------------------------------
// helpers

function positiveInt(value: number | undefined, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  const n = Math.floor(value);
  return n >= 1 ? Math.min(n, fallback) : fallback;
}

function clipUtf8(text: string, maxBytes: number): string {
  if (maxBytes <= 0) return '';
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return text;
  let out = Buffer.from(text, 'utf8').subarray(0, maxBytes).toString('utf8');
  while (out.endsWith('\uFFFD')) out = out.slice(0, -1);
  return out;
}

function spawnNodeWorker(script: string, workerData: Record<string, unknown>): PdfWorkerHandle {
  const worker = new Worker(script, {
    eval: true,
    resourceLimits: { maxOldGenerationSizeMb: 192, maxYoungGenerationSizeMb: 16, stackSizeMb: 4 },
    workerData,
    stdout: true,
    stderr: true,
  });
  // Drain captured stdio so nothing from the parser can leak to the parent's stdout.
  worker.stdout?.resume();
  worker.stderr?.resume();
  return {
    postMessage: (message, transfer) => worker.postMessage(message, transfer ?? []),
    onMessage: (listener) => {
      worker.on('message', listener);
    },
    onError: (listener) => {
      worker.on('error', listener);
    },
    onExit: (listener) => {
      worker.on('exit', listener);
    },
    terminate: () => worker.terminate(),
  };
}

function buildResult(
  failCode: PdfErrorCode | null,
  collected: PdfExtractedPage[],
  partialReason: PdfPartialReason | null,
  totalPages: number,
  lastPage: number
): PdfExtractResult {
  if (failCode) return { ok: false, code: failCode };
  const hadText = collected.some((p) => p.text.trim().length > 0);
  if (!hadText && (partialReason === null || partialReason === 'pages')) {
    return { ok: false, code: 'PDF_NO_TEXT' };
  }
  const pages = collected.filter((p) => p.text.trim().length > 0).map((p) => ({ page: p.page, text: p.text }));
  if (partialReason !== null) {
    const last = pages.length > 0 ? pages[pages.length - 1] : null;
    if (last && last.page === lastPage) {
      last.text = `${last.text.trimEnd()}\n${PDF_PARTIAL_MARKER}`;
    } else {
      pages.push({ page: lastPage, text: PDF_PARTIAL_MARKER });
    }
  }
  return {
    ok: true,
    pages,
    partial: partialReason !== null,
    partialReason,
    totalPages,
  };
}

// ---------------------------------------------------------------------------
// extractPdf

/**
 * Extracts text page by page. Never throws for bad input: returns a fixed
 * PdfErrorCode instead. Pages that only contain whitespace are omitted from
 * `pages`; when a limit was hit, `PDF_PARTIAL_MARKER` is appended to the last
 * page (or becomes its own page entry) and `partial` is true.
 */
export async function extractPdf(
  input: Uint8Array | ArrayBuffer,
  options: PdfExtractOptions = {}
): Promise<PdfExtractResult> {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  const maxBytes = positiveInt(options.maxBytes, PDF_MAX_BYTES);
  if (bytes.byteLength === 0) return { ok: false, code: 'PDF_CORRUPT' };
  if (bytes.byteLength > maxBytes) return { ok: false, code: 'PDF_TOO_LARGE' };

  const assets = resolvePdfjsAssets(options.pdfjsDir);
  if (!assets) return { ok: false, code: 'PDF_UNAVAILABLE' };

  const maxPages = positiveInt(options.maxPages, PDF_MAX_PAGES);
  const maxTextBytes = positiveInt(options.maxTextBytes, PDF_MAX_TEXT_BYTES);
  const timeoutMs = positiveInt(options.timeoutMs, PDF_TIMEOUT_MS);
  const spawn = options.spawn ?? spawnNodeWorker;

  return new Promise<PdfExtractResult>((resolve) => {
    const collected: PdfExtractedPage[] = [];
    let collectedBytes = 0;
    let partialReason: PdfPartialReason | null = null;
    let totalPages = 0;
    let lastPage = 1;
    let settled = false;
    let handle: PdfWorkerHandle | null = null;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const finalize = (failCode: PdfErrorCode | null): void => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) clearTimeout(timer);
      const worker = handle;
      // Cancellation may wait for native work. Do not hold the caller past its deadline.
      try { if (worker) void Promise.resolve(worker.terminate()).catch(() => undefined); }
      catch { /* worker already gone */ }
      resolve(buildResult(failCode, collected, partialReason, totalPages, lastPage));
    };

    try {
      handle = spawn(PDF_WORKER_SCRIPT, {
        entryUrl: pathToFileURL(assets.entry).href,
        workerSrcUrl: pathToFileURL(assets.worker).href,
        cMapDir: `${assets.cMapDir}${sep}`,
        standardFontDataDir: assets.standardFontDataDir ? `${assets.standardFontDataDir}${sep}` : null,
        maxPages,
        maxTextBytes,
      });
    } catch {
      resolve({ ok: false, code: 'PDF_CORRUPT' });
      return;
    }

    timer = setTimeout(() => {
      if (settled) return;
      partialReason = partialReason ?? 'timeout';
      finalize(null);
    }, timeoutMs);

    handle.onMessage((raw) => {
      if (settled) return;
      if (!raw || typeof raw !== 'object') return;
      const msg = raw as {
        type?: unknown;
        page?: unknown;
        text?: unknown;
        code?: unknown;
        partial?: unknown;
        reason?: unknown;
        totalPages?: unknown;
      };
      if (msg.type === 'page') {
        if (typeof msg.page !== 'number' || !Number.isInteger(msg.page) || msg.page < 1 || typeof msg.text !== 'string') {
          return;
        }
        lastPage = msg.page;
        const len = Buffer.byteLength(msg.text, 'utf8');
        if (collectedBytes + len > maxTextBytes) {
          const clipped = clipUtf8(msg.text, Math.max(0, maxTextBytes - collectedBytes));
          if (clipped.length > 0 || msg.text.length === 0) {
            collected.push({ page: msg.page, text: clipped });
          }
          collectedBytes += Buffer.byteLength(clipped, 'utf8');
          partialReason = partialReason ?? 'text';
          finalize(null);
          return;
        }
        collectedBytes += len;
        collected.push({ page: msg.page, text: msg.text });
      } else if (msg.type === 'done') {
        if (msg.partial === true) {
          partialReason =
            partialReason ?? (msg.reason === 'pages' || msg.reason === 'text' ? msg.reason : 'worker');
        }
        if (typeof msg.totalPages === 'number' && Number.isFinite(msg.totalPages)) totalPages = msg.totalPages;
        finalize(null);
      } else if (msg.type === 'error') {
        const code: PdfErrorCode =
          msg.code === 'PDF_ENCRYPTED' || msg.code === 'PDF_NO_TEXT' ? msg.code : 'PDF_CORRUPT';
        finalize(code);
      }
    });

    const onWorkerGone = (): void => {
      if (settled) return;
      if (collected.length > 0) {
        partialReason = partialReason ?? 'worker';
        finalize(null);
      } else {
        finalize('PDF_CORRUPT');
      }
    };
    handle.onError(onWorkerGone);
    handle.onExit(onWorkerGone);

    try {
      // Transfer a private copy of the bytes so the caller's buffer stays usable.
      const copy = new Uint8Array(bytes.byteLength);
      copy.set(bytes);
      handle.postMessage({ type: 'run', data: copy }, [copy.buffer]);
    } catch {
      finalize('PDF_CORRUPT');
    }
  });
}
