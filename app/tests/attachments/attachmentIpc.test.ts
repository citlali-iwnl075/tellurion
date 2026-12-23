// @vitest-environment node
import { afterEach, describe, expect, it, vi } from 'vitest';
import { basename, join } from 'node:path';
import type { BrowserWindow, IpcMainInvokeEvent } from 'electron';

vi.mock('electron', () => ({
  ipcMain: { handle: () => undefined },
  dialog: { showOpenDialog: async () => ({ canceled: true, filePaths: [] }) },
}));

vi.mock('../../src/main/ipcGuard', () => ({
  senderIs: (event: unknown, win: unknown) => win !== null && win !== undefined && event === win,
}));

import {
  ATTACHMENT_CHANNELS,
  MAX_PENDING_BYTES,
  MAX_PENDING_TOKENS,
  PENDING_TTL_MS,
  destroyAttachmentIpc,
  getAttachmentController,
  registerAttachmentIpc,
  type AttachmentDialog,
  type AttachmentDialogOptions,
  type AttachmentIpcController,
} from '../../src/main/attachments/attachmentIpc';
import type { InspectResult } from '../../src/main/attachments/inspect';
import { ATTACHMENT_TYPES, MAX_ATTACHMENT_BYTES } from '../../src/main/attachments/limits';
import { DOCX_TEXT, makeZip, sampleDocx, samplePptx, sampleXlsx } from '../knowledge/fixtures';
import { cleanupTemps, makeBmp, makeGif, makeJpeg, makePng, makeTemp, makeWebpVp8l, writeTemp } from './helpers';

const MiB = 1024 * 1024;

/**
 * Fake file inspection for the size-limit tests: reports a logical `size`
 * without creating a big temp file or allocating a buffer of that size. The
 * fake `bytes` only carries the `.length` read by the pending-byte accounting.
 */
function fakeInspectSize(size: number): (filePath: string) => Promise<InspectResult> {
  return async (filePath) => ({
    ok: true,
    data: {
      meta: {
        name: basename(filePath),
        ext: 'txt',
        size,
        kind: 'text',
        sha256: '0'.repeat(64),
        mime: 'text/plain',
      },
      bytes: { length: size } as unknown as Buffer,
      excerpt: { text: '', truncated: false, chars: 0 },
    },
  });
}

interface FakeWin {
  id: number;
  closed: boolean;
  once(event: string, listener: () => void): void;
  fireClosed(): void;
}

type Handler = (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown;

interface Env {
  dir: string;
  win: FakeWin;
  otherEvent: IpcMainInvokeEvent;
  handlers: Map<string, Handler>;
  dialogMock: { showOpenDialog: ReturnType<typeof vi.fn> };
  dialogOptions: AttachmentDialogOptions[];
  /** Queue what the next dialog call returns (or throws). */
  replyDialog(result: { canceled: boolean; filePaths: unknown[] } | Error): void;
  clock: { t: number; now: () => number };
  controller: AttachmentIpcController;
  invoke(channel: string, ...args: unknown[]): Promise<unknown>;
  invokeAs(event: unknown, channel: string, ...args: unknown[]): Promise<unknown>;
}

const controllers: AttachmentIpcController[] = [];

async function makeEnv(
  options: {
    clock?: { now(): number };
    randomToken?: () => string;
    withWinOnce?: boolean;
    senderIs?: (event: IpcMainInvokeEvent, win: BrowserWindow | null) => boolean;
    loadContent?: (id: string) => Promise<Uint8Array>;
    loadMeta?: (id: string) => Promise<{ id?: unknown; name?: unknown; mime?: unknown; bytes?: unknown }>;
    inspect?: (filePath: string) => Promise<InspectResult>;
    tempFile?: (name: string, bytes: Uint8Array) => Promise<{ path: string; cleanup: () => Promise<void> }>;
    tempRoot?: string;
  } = {}
): Promise<Env> {
  const dir = await makeTemp();
  const handlers = new Map<string, Handler>();
  const listeners: Array<() => void> = [];
  const win: FakeWin = {
    id: 1,
    closed: false,
    once: (event, listener) => {
      if (event === 'closed') listeners.push(listener);
    },
    fireClosed: () => {
      win.closed = true;
      for (const listener of [...listeners]) listener();
    },
  };

  let queuedDialog: { canceled: boolean; filePaths: unknown[] } | Error | null = null;
  const dialogOptions: AttachmentDialogOptions[] = [];
  const dialogMock = {
    showOpenDialog: vi.fn(async (_win: unknown, opts: AttachmentDialogOptions) => {
      dialogOptions.push(opts);
      const next = queuedDialog;
      queuedDialog = null;
      if (next instanceof Error) throw next;
      return next ?? { canceled: true, filePaths: [] as string[] };
    }),
  };

  let clock: { t: number; now: () => number };
  if (options.clock) {
    clock = { t: 0, now: options.clock.now };
  } else {
    const c: { t: number; now: () => number } = { t: 1_000_000_000, now: () => c.t };
    clock = c;
  }

  let seq = 0;
  const controller = registerAttachmentIpc(
    () => (options.withWinOnce === false ? null : (win as unknown as BrowserWindow)),
    {
      dialog: dialogMock as unknown as AttachmentDialog,
      clock,
      ...(options.senderIs ? { senderIs: options.senderIs } : {}),
      ...(options.loadContent ? { loadContent: options.loadContent } : {}),
      ...(options.loadMeta ? { loadMeta: options.loadMeta } : {}),
      ...(options.inspect ? { inspect: options.inspect } : {}),
      ...(options.tempFile ? { tempFile: options.tempFile } : {}),
      ...(options.tempRoot ? { tempRoot: options.tempRoot } : {}),
      randomToken: options.randomToken ?? (() => `tok-${(seq += 1)}`),
      ipcMain: {
        handle: (channel, listener) => {
          handlers.set(channel, listener);
        },
      },
    }
  );
  controllers.push(controller);

  const invokeAs = async (event: unknown, channel: string, ...args: unknown[]): Promise<unknown> => {
    const handler = handlers.get(channel);
    expect(handler, `handler for ${channel}`).toBeTypeOf('function');
    return handler!(event as IpcMainInvokeEvent, ...args);
  };
  return {
    dir,
    win,
    otherEvent: { sender: { id: 99 } } as unknown as IpcMainInvokeEvent,
    handlers,
    dialogMock,
    dialogOptions,
    replyDialog: (result) => {
      queuedDialog = result;
    },
    clock,
    controller,
    invoke: (channel, ...args) => invokeAs(win, channel, ...args),
    invokeAs,
  };
}

function expectFailure(result: unknown, code: string): void {
  expect(result).toEqual({ ok: false, code });
}

function isOk<T>(result: unknown): result is { ok: true; data: T } {
  return typeof result === 'object' && result !== null && (result as { ok?: unknown }).ok === true;
}

afterEach(async () => {
  for (const controller of controllers.splice(0)) controller.dispose();
  destroyAttachmentIpc();
  vi.useRealTimers();
  await cleanupTemps();
});

describe('attachment IPC — sender check', () => {
  it('rejects every channel when the caller is not the main window', async () => {
    const env = await makeEnv();
    const file = await writeTemp(env.dir, 'a.txt', 'hello');
    for (const [channel, args] of [
      [ATTACHMENT_CHANNELS.pick, []],
      [ATTACHMENT_CHANNELS.addPath, [file]],
      [ATTACHMENT_CHANNELS.discard, ['tok-1']],
      [ATTACHMENT_CHANNELS.keep, [['tok-1']]],
      [ATTACHMENT_CHANNELS.image, ['att-1']],
      [ATTACHMENT_CHANNELS.preview, [{ id: 'att-1', ext: 'html' }]],
      [ATTACHMENT_CHANNELS.previewOffice, [{ id: 'att-1', ext: 'docx' }]],
    ] as Array<[string, unknown[]]>) {
      const result = await env.invokeAs(env.otherEvent, channel, ...args);
      expectFailure(result, 'FORBIDDEN');
    }
    expect(env.dialogMock.showOpenDialog).not.toHaveBeenCalled();
    expect(env.controller.stats()).toEqual({ count: 0, bytes: 0 });
  });

  it('registers exactly the documented channels (peek/take have no channel)', async () => {
    const env = await makeEnv();
    expect([...env.handlers.keys()].sort()).toEqual(Object.values(ATTACHMENT_CHANNELS).sort());
    expect([...env.handlers.keys()]).not.toContain('attachment:take');
    expect([...env.handlers.keys()]).not.toContain('attachment:peek');
    expect(typeof env.controller.take).toBe('function');
    expect(typeof env.controller.peek).toBe('function');
  });
});

describe('attachment IPC — argument checks', () => {
  it('pick takes no arguments', async () => {
    const env = await makeEnv();
    expectFailure(await env.invoke(ATTACHMENT_CHANNELS.pick, 'extra'), 'INVALID');
    expectFailure(await env.invoke(ATTACHMENT_CHANNELS.pick, null), 'INVALID');
    expect(env.dialogMock.showOpenDialog).not.toHaveBeenCalled();
  });

  it('addPath requires exactly one absolute path string', async () => {
    const env = await makeEnv();
    const file = await writeTemp(env.dir, 'a.txt', 'hello');
    expectFailure(await env.invoke(ATTACHMENT_CHANNELS.addPath), 'INVALID');
    expectFailure(await env.invoke(ATTACHMENT_CHANNELS.addPath, file, file), 'INVALID');
    for (const bad of [null, 42, {}, [], true]) {
      expectFailure(await env.invoke(ATTACHMENT_CHANNELS.addPath, bad), 'INVALID');
    }
    for (const bad of ['', 'relative.txt', './a.txt', 'a.txt', '.\\a.txt', `${file}\0.png`, `C:${file}\0`]) {
      expectFailure(await env.invoke(ATTACHMENT_CHANNELS.addPath, bad), 'INVALID');
    }
    expectFailure(await env.invoke(ATTACHMENT_CHANNELS.addPath, `${env.dir}\\${'a'.repeat(5000)}.txt`), 'INVALID');
    expect(env.controller.stats()).toEqual({ count: 0, bytes: 0 });
  });

  it('discard requires exactly one well-formed token string', async () => {
    const env = await makeEnv();
    expectFailure(await env.invoke(ATTACHMENT_CHANNELS.discard), 'INVALID');
    expectFailure(await env.invoke(ATTACHMENT_CHANNELS.discard, 'a', 'b'), 'INVALID');
    for (const bad of [null, 1, {}, [], '', 'has space', 'bad/token', 'x'.repeat(500), '中文token']) {
      expectFailure(await env.invoke(ATTACHMENT_CHANNELS.discard, bad), 'INVALID');
    }
  });
});

describe('attachment IPC — pick', () => {
  it('opens a multi-select dialog with the whitelist filters and returns only refs', async () => {
    const env = await makeEnv();
    const txt = await writeTemp(env.dir, 'notes.txt', 'hello 世界');
    const pngBytes = makePng(800, 600);
    const png = await writeTemp(env.dir, 'pic.png', pngBytes);
    env.replyDialog({ canceled: false, filePaths: [txt, png] });

    const result = await env.invoke(ATTACHMENT_CHANNELS.pick);
    expect(isOk<unknown[]>(result)).toBe(true);
    if (!isOk<Array<Record<string, unknown>>>(result)) return;
    expect(result.data).toHaveLength(2);
    for (const ref of result.data) {
      expect(Object.keys(ref).sort()).toEqual(['ext', 'kind', 'name', 'size', 'token']);
    }
    expect(result.data[0]).toEqual({
      token: expect.stringMatching(/^tok-\d+$/),
      name: 'notes.txt',
      ext: 'txt',
      size: 12,
      kind: 'text',
    });
    expect(result.data[1]).toEqual({
      token: expect.stringMatching(/^tok-\d+$/),
      name: 'pic.png',
      ext: 'png',
      size: pngBytes.length,
      kind: 'image',
    });
    expect(result.data[0]?.token).not.toBe(result.data[1]?.token);

    // No path, file content or extracted text leaks to the renderer.
    const json = JSON.stringify(result);
    expect(json).not.toContain(env.dir);
    expect(json).not.toContain('hello');
    expect(json).not.toContain('世界');
    expect(json).not.toContain('bytes');
    expect(json).not.toContain('excerpt');

    // Dialog options: multi-select + the exact whitelist, nothing rejected.
    expect(env.dialogOptions).toHaveLength(1);
    const opts = env.dialogOptions[0];
    expect(opts?.properties).toEqual(['openFile', 'multiSelections']);
    expect(opts?.filters).toHaveLength(1);
    const exts = opts?.filters?.[0]?.extensions ?? [];
    expect([...exts].sort()).toEqual(Object.keys(ATTACHMENT_TYPES).sort());
    for (const bad of ['exe', 'bat', 'zip', 'rar', '7z', 'svg', 'mp3', 'skip']) {
      expect(exts).not.toContain(bad);
    }
    // S426: PDF is part of the picker whitelist now.
    expect(exts).toContain('pdf');

    // Stash holds both files with their real bytes and excerpt.
    expect(env.controller.stats()).toEqual({ count: 2, bytes: 12 + pngBytes.length });
    const taken = env.controller.take(result.data.map((ref) => String(ref.token)));
    expect(taken.ok).toBe(true);
    if (taken.ok) {
      expect(taken.data[0]?.meta.name).toBe('notes.txt');
      expect(taken.data[0]?.bytes.toString('utf8')).toBe('hello 世界');
      expect(taken.data[0]?.excerpt).toEqual({ text: 'hello 世界', truncated: false, chars: 8 });
      expect(taken.data[1]?.excerpt).toEqual({ text: null, truncated: false, chars: 0, width: 800, height: 600 });
    }
  });

  it('returns CANCELLED when the dialog is cancelled or returns nothing', async () => {
    const env = await makeEnv();
    env.replyDialog({ canceled: true, filePaths: [] });
    expectFailure(await env.invoke(ATTACHMENT_CHANNELS.pick), 'CANCELLED');
    env.replyDialog({ canceled: false, filePaths: [] });
    expectFailure(await env.invoke(ATTACHMENT_CHANNELS.pick), 'CANCELLED');
    env.replyDialog({ canceled: false, filePaths: [undefined, 3, ''] });
    expectFailure(await env.invoke(ATTACHMENT_CHANNELS.pick), 'CANCELLED');
    // No queued reply → the fake dialog's default is "cancelled".
    expectFailure(await env.invoke(ATTACHMENT_CHANNELS.pick), 'CANCELLED');
    expect(env.controller.stats()).toEqual({ count: 0, bytes: 0 });
  });

  it('returns DIALOG_FAILED when the dialog throws', async () => {
    const env = await makeEnv();
    env.replyDialog(new Error('boom'));
    expectFailure(await env.invoke(ATTACHMENT_CHANNELS.pick), 'DIALOG_FAILED');
    expect(env.controller.stats()).toEqual({ count: 0, bytes: 0 });
  });

  it('rejects a selection of more than 5 files with TOO_MANY_ATTACHMENTS and adds none', async () => {
    const env = await makeEnv();
    const files: string[] = [];
    for (let i = 0; i < 6; i += 1) files.push(await writeTemp(env.dir, `f${i}.txt`, `file ${i}`));
    env.replyDialog({ canceled: false, filePaths: files });
    expectFailure(await env.invoke(ATTACHMENT_CHANNELS.pick), 'TOO_MANY_ATTACHMENTS');
    expect(env.controller.stats()).toEqual({ count: 0, bytes: 0 });
  });

  it('fails the whole pick when one file is bad and adds nothing', async () => {
    const env = await makeEnv();
    const good = await writeTemp(env.dir, 'good.txt', 'fine');
    const bad = await writeTemp(env.dir, 'fake.png', 'text pretending to be png');
    env.replyDialog({ canceled: false, filePaths: [good, bad] });
    const result = await env.invoke(ATTACHMENT_CHANNELS.pick);
    expectFailure(result, 'CONTENT_MISMATCH');
    expect(JSON.stringify(result)).not.toContain('fake.png');
    expect(JSON.stringify(result)).not.toContain(env.dir);
    expect(env.controller.stats()).toEqual({ count: 0, bytes: 0 });
  });

  it('fails the pick with a per-file code for other bad files', async () => {
    const env = await makeEnv();
    const exe = await writeTemp(env.dir, 'setup.exe', Buffer.from('MZ fake', 'latin1'));
    const missing = join(env.dir, 'nope.txt');
    const nul = await writeTemp(env.dir, 'nul.txt', Buffer.from('a\0b', 'latin1'));
    const docx = await writeTemp(env.dir, 'real.docx', sampleDocx());

    env.replyDialog({ canceled: false, filePaths: [docx, exe] });
    expectFailure(await env.invoke(ATTACHMENT_CHANNELS.pick), 'UNSUPPORTED_TYPE');
    env.replyDialog({ canceled: false, filePaths: [missing] });
    expectFailure(await env.invoke(ATTACHMENT_CHANNELS.pick), 'NOT_FOUND');
    env.replyDialog({ canceled: false, filePaths: [nul] });
    expectFailure(await env.invoke(ATTACHMENT_CHANNELS.pick), 'CONTENT_MISMATCH');
    expect(env.controller.stats()).toEqual({ count: 0, bytes: 0 });
  });

  it('checks the picked batch with checkBatch: total over 50 MiB is TOTAL_LARGE', async () => {
    // Fake sizes: 3 x 17 MiB = 51 MiB > 50 MiB, each file itself under 20 MiB.
    // No big temp files or buffers are allocated.
    const env = await makeEnv({ inspect: fakeInspectSize(17 * MiB) });
    const files = ['big0.txt', 'big1.txt', 'big2.txt'].map((name) => join(env.dir, name));
    env.replyDialog({ canceled: false, filePaths: files });
    expectFailure(await env.invoke(ATTACHMENT_CHANNELS.pick), 'TOTAL_LARGE');
    expect(env.controller.stats()).toEqual({ count: 0, bytes: 0 });

    env.replyDialog({ canceled: false, filePaths: files.slice(0, 1) });
    const ok = await env.invoke(ATTACHMENT_CHANNELS.pick);
    expect(isOk(ok)).toBe(true);
    expect(env.controller.stats()).toEqual({ count: 1, bytes: 17 * MiB });
  });
});

describe('attachment IPC — addPath', () => {
  it('stashes a text file and returns only the ref (no bytes, path or text)', async () => {
    const env = await makeEnv();
    const body = 'secret body content 内容';
    const file = await writeTemp(env.dir, '语意 笔记.txt', body);
    const result = await env.invoke(ATTACHMENT_CHANNELS.addPath, file);
    expect(result).toEqual({
      ok: true,
      data: { token: 'tok-1', name: '语意 笔记.txt', ext: 'txt', size: Buffer.byteLength(body, 'utf8'), kind: 'text' },
    });
    const json = JSON.stringify(result);
    expect(json).not.toContain(env.dir);
    expect(json).not.toContain('secret body');
    expect(Object.keys((result as { data: Record<string, unknown> }).data).sort()).toEqual([
      'ext',
      'kind',
      'name',
      'size',
      'token',
    ]);

    expect(env.controller.stats()).toEqual({ count: 1, bytes: Buffer.byteLength(body, 'utf8') });
    const taken = env.controller.take(['tok-1']);
    expect(taken.ok).toBe(true);
    if (taken.ok) {
      expect(taken.data[0]?.meta).toEqual({
        name: '语意 笔记.txt',
        ext: 'txt',
        size: Buffer.byteLength(body, 'utf8'),
        kind: 'text',
        mime: 'text/plain',
        sha256: expect.stringMatching(/^[0-9a-f]{64}$/),
      });
      expect(taken.data[0]?.bytes.toString('utf8')).toBe(body);
      expect(taken.data[0]?.excerpt).toEqual({ text: body, truncated: false, chars: Array.from(body).length });
    }
    // take() removed it.
    expect(env.controller.stats()).toEqual({ count: 0, bytes: 0 });
    expectFailure(env.controller.take(['tok-1']), 'UNKNOWN_TOKEN');
  });

  it('accepts a docx and an image', async () => {
    const env = await makeEnv();
    const docx = await writeTemp(env.dir, 'report.docx', sampleDocx());
    const png = await writeTemp(env.dir, 'pic.png', makePng(12, 34));
    const a = await env.invoke(ATTACHMENT_CHANNELS.addPath, docx);
    const b = await env.invoke(ATTACHMENT_CHANNELS.addPath, png);
    expect(a).toMatchObject({ ok: true, data: { name: 'report.docx', ext: 'docx', kind: 'office' } });
    expect(b).toMatchObject({ ok: true, data: { name: 'pic.png', ext: 'png', kind: 'image', size: expect.any(Number) } });
    if (!isOk<{ token: string }>(a) || !isOk<{ token: string }>(b)) return;
    const taken = env.controller.take([a.data.token, b.data.token]);
    expect(taken.ok).toBe(true);
    if (!taken.ok) return;
    expect(taken.data[0]?.excerpt).toEqual({ text: DOCX_TEXT, truncated: false, chars: Array.from(DOCX_TEXT).length });
    expect(taken.data[1]?.excerpt).toEqual({ text: null, truncated: false, chars: 0, width: 12, height: 34 });
  });

  it('returns error codes for bad files and never stashes them', async () => {
    const env = await makeEnv();
    const cases: Array<[string, string | Buffer, string]> = [
      // S426: PDF is supported; a truncated one is reported as damaged.
      ['broken.pdf', '%PDF-1.4', 'PDF_CORRUPT'],
      ['setup.exe', Buffer.from('MZ fake', 'latin1'), 'UNSUPPORTED_TYPE'],
      ['noext', 'hello', 'UNSUPPORTED_TYPE'],
      ['fake.png', 'not a png', 'CONTENT_MISMATCH'],
      ['nul.txt', Buffer.from('a\0b', 'latin1'), 'CONTENT_MISMATCH'],
      ['bad.docx', 'not a zip', 'CONTENT_MISMATCH'],
    ];
    for (const [name, data, code] of cases) {
      const file = await writeTemp(env.dir, name, data);
      const result = await env.invoke(ATTACHMENT_CHANNELS.addPath, file);
      expectFailure(result, code);
      expect(JSON.stringify(result)).not.toContain(env.dir);
      expect(JSON.stringify(result)).not.toContain(name);
    }
    const missing = await env.invoke(ATTACHMENT_CHANNELS.addPath, join(env.dir, 'missing.txt'));
    expectFailure(missing, 'NOT_FOUND');
    expectFailure(await env.invoke(ATTACHMENT_CHANNELS.addPath, env.dir), 'NOT_FILE');

    // 20 MiB + 1
    const tooBig = await writeTemp(env.dir, 'big.txt', Buffer.alloc(MAX_ATTACHMENT_BYTES + 1, 0x61));
    expectFailure(await env.invoke(ATTACHMENT_CHANNELS.addPath, tooBig), 'TOO_LARGE');
    expect(env.controller.stats()).toEqual({ count: 0, bytes: 0 });
  });
});

describe('attachment IPC — discard', () => {
  it('removes one pending token and reports whether it existed', async () => {
    const env = await makeEnv();
    const f1 = await writeTemp(env.dir, 'a.txt', 'aaaa');
    const f2 = await writeTemp(env.dir, 'b.txt', 'bbbbbb');
    const a = await env.invoke(ATTACHMENT_CHANNELS.addPath, f1);
    const b = await env.invoke(ATTACHMENT_CHANNELS.addPath, f2);
    if (!isOk<{ token: string }>(a) || !isOk<{ token: string }>(b)) throw new Error('setup failed');

    expect(await env.invoke(ATTACHMENT_CHANNELS.discard, a.data.token)).toEqual({ ok: true, data: { discarded: true } });
    expect(env.controller.stats()).toEqual({ count: 1, bytes: 6 });
    expect(await env.invoke(ATTACHMENT_CHANNELS.discard, a.data.token)).toEqual({ ok: true, data: { discarded: false } });
    expect(await env.invoke(ATTACHMENT_CHANNELS.discard, 'never-existed')).toEqual({ ok: true, data: { discarded: false } });
    expectFailure(env.controller.take([a.data.token]), 'UNKNOWN_TOKEN');
    const taken = env.controller.take([b.data.token]);
    expect(taken.ok).toBe(true);
    if (taken.ok) expect(taken.data[0]?.bytes.toString('utf8')).toBe('bbbbbb');
  });
});

describe('attachment IPC — take (internal, no IPC channel)', () => {
  it('takes in the requested order with full data and removes all of them', async () => {
    const env = await makeEnv();
    const files = [
      await writeTemp(env.dir, 'one.txt', '111'),
      await writeTemp(env.dir, 'two.txt', '2222'),
      await writeTemp(env.dir, 'three.txt', '33333'),
    ];
    const tokens: string[] = [];
    for (const file of files) {
      const result = await env.invoke(ATTACHMENT_CHANNELS.addPath, file);
      if (!isOk<{ token: string }>(result)) throw new Error('setup failed');
      tokens.push(result.data.token);
    }
    expect(env.controller.stats()).toEqual({ count: 3, bytes: 12 });

    const taken = env.controller.take([tokens[2]!, tokens[0]!]);
    expect(taken.ok).toBe(true);
    if (!taken.ok) return;
    expect(taken.data.map((item) => item.meta.name)).toEqual(['three.txt', 'one.txt']);
    expect(taken.data.map((item) => item.token)).toEqual([tokens[2], tokens[0]]);
    expect(taken.data.map((item) => item.bytes.toString('utf8'))).toEqual(['33333', '111']);
    expect(taken.data[0]?.meta.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(taken.data[0]?.meta.mime).toBe('text/plain');
    expect(taken.data[0]?.bytes).toBeInstanceOf(Buffer);
    expect(env.controller.stats()).toEqual({ count: 1, bytes: 4 });

    // Already taken ones are gone; the remaining one is still takeable.
    expectFailure(env.controller.take([tokens[2]!]), 'UNKNOWN_TOKEN');
    const rest = env.controller.take([tokens[1]!]);
    expect(rest.ok).toBe(true);
    expect(env.controller.stats()).toEqual({ count: 0, bytes: 0 });
  });

  it('is all-or-nothing when one token is unknown', async () => {
    const env = await makeEnv();
    const file = await writeTemp(env.dir, 'one.txt', '111');
    const added = await env.invoke(ATTACHMENT_CHANNELS.addPath, file);
    if (!isOk<{ token: string }>(added)) throw new Error('setup failed');
    expectFailure(env.controller.take([added.data.token, 'missing-token']), 'UNKNOWN_TOKEN');
    expect(env.controller.stats()).toEqual({ count: 1, bytes: 3 });
    expect(env.controller.take([added.data.token]).ok).toBe(true);
  });

  it('validates its argument', async () => {
    const env = await makeEnv();
    expect(env.controller.take([])).toEqual({ ok: true, data: [] });
    expectFailure(env.controller.take('tok-1' as never), 'INVALID');
    expectFailure(env.controller.take(['bad token'] as never), 'INVALID');
    expectFailure(env.controller.take([123] as never), 'INVALID');
    expectFailure(env.controller.take(['', 'x'] as never), 'INVALID');
    expectFailure(env.controller.take(['tok-1', 'tok-1']), 'INVALID');
    expectFailure(env.controller.take(['a', 'b', 'c', 'd', 'e', 'f']), 'TOO_MANY_ATTACHMENTS');
  });
});

describe('attachment IPC — peek (internal, read-only)', () => {
  it('returns the same data as take without removing anything', async () => {
    const env = await makeEnv();
    const f1 = await writeTemp(env.dir, 'one.txt', '111');
    const f2 = await writeTemp(env.dir, 'two.txt', '2222');
    const a = await env.invoke(ATTACHMENT_CHANNELS.addPath, f1);
    const b = await env.invoke(ATTACHMENT_CHANNELS.addPath, f2);
    if (!isOk<{ token: string }>(a) || !isOk<{ token: string }>(b)) throw new Error('setup failed');

    const peeked = env.controller.peek([b.data.token, a.data.token]);
    expect(peeked.ok).toBe(true);
    if (!peeked.ok) return;
    expect(peeked.data.map((item) => item.meta.name)).toEqual(['two.txt', 'one.txt']);
    expect(peeked.data.map((item) => item.token)).toEqual([b.data.token, a.data.token]);
    expect(peeked.data.map((item) => item.bytes.toString('utf8'))).toEqual(['2222', '111']);
    expect(env.controller.stats()).toEqual({ count: 2, bytes: 7 });

    // Peeking again is identical, and a later take still removes the whole batch.
    expect(env.controller.peek([b.data.token, a.data.token])).toEqual(peeked);
    const taken = env.controller.take([b.data.token, a.data.token]);
    expect(taken).toEqual(peeked);
    expect(env.controller.stats()).toEqual({ count: 0, bytes: 0 });
    expectFailure(env.controller.peek([b.data.token]), 'UNKNOWN_TOKEN');
  });

  it('is all-or-nothing, validates its argument and follows expiry/dispose like take', async () => {
    const env = await makeEnv();
    const file = await writeTemp(env.dir, 'one.txt', '111');
    const added = await env.invoke(ATTACHMENT_CHANNELS.addPath, file);
    if (!isOk<{ token: string }>(added)) throw new Error('setup failed');
    expectFailure(env.controller.peek([added.data.token, 'missing-token']), 'UNKNOWN_TOKEN');
    expect(env.controller.peek([])).toEqual({ ok: true, data: [] });
    expectFailure(env.controller.peek('tok-1' as never), 'INVALID');
    expectFailure(env.controller.peek(['bad token'] as never), 'INVALID');
    expectFailure(env.controller.peek([123] as never), 'INVALID');
    expectFailure(env.controller.peek(['', 'x'] as never), 'INVALID');
    expectFailure(env.controller.peek(['tok-1', 'tok-1']), 'INVALID');
    expectFailure(env.controller.peek(['a', 'b', 'c', 'd', 'e', 'f']), 'TOO_MANY_ATTACHMENTS');
    expect(env.controller.stats()).toEqual({ count: 1, bytes: 3 });

    env.clock.t += PENDING_TTL_MS;
    expectFailure(env.controller.peek([added.data.token]), 'UNKNOWN_TOKEN');

    const env2 = await makeEnv();
    const f2 = await writeTemp(env2.dir, 'two.txt', '22');
    const added2 = await env2.invoke(ATTACHMENT_CHANNELS.addPath, f2);
    if (!isOk<{ token: string }>(added2)) throw new Error('setup failed');
    expect(env2.controller.peek([added2.data.token]).ok).toBe(true);
    env2.controller.dispose();
    expectFailure(env2.controller.peek([added2.data.token]), 'DISPOSED');
  });

  it('applies checkBatch (TOO_LARGE) without removing anything', async () => {
    // Fake 20 MiB size per addPath (3 x 20 MiB > 50 MiB batch cap).
    const env = await makeEnv({ inspect: fakeInspectSize(MAX_ATTACHMENT_BYTES) });
    const file = join(env.dir, 'huge.txt');
    const tokens: string[] = [];
    for (let i = 0; i < 3; i += 1) {
      const result = await env.invoke(ATTACHMENT_CHANNELS.addPath, file);
      if (!isOk<{ token: string }>(result)) throw new Error('setup failed');
      tokens.push(result.data.token);
    }
    expect(env.controller.stats().count).toBe(3);
    expectFailure(env.controller.peek(tokens), 'TOTAL_LARGE');
    expectFailure(env.controller.take(tokens), 'TOTAL_LARGE');
    expect(env.controller.stats().count).toBe(3);
  });

  it('getAttachmentController() exposes the registered controller (null after destroy)', async () => {
    const env = await makeEnv();
    expect(getAttachmentController()).toBe(env.controller);
    destroyAttachmentIpc();
    expect(getAttachmentController()).toBeNull();
  });
});

describe('attachment IPC — pending limits and expiry', () => {
  it('rejects the 21st pending token with PENDING_FULL', async () => {
    const env = await makeEnv();
    const file = await writeTemp(env.dir, 'a.txt', 'x');
    for (let i = 0; i < MAX_PENDING_TOKENS; i += 1) {
      const result = await env.invoke(ATTACHMENT_CHANNELS.addPath, file);
      expect(isOk(result), `add ${i}`).toBe(true);
    }
    expect(env.controller.stats()).toEqual({ count: MAX_PENDING_TOKENS, bytes: MAX_PENDING_TOKENS });
    expectFailure(await env.invoke(ATTACHMENT_CHANNELS.addPath, file), 'PENDING_FULL');
    expect(env.controller.stats()).toEqual({ count: MAX_PENDING_TOKENS, bytes: MAX_PENDING_TOKENS });
  });

  it('rejects the 21st token on pick with PENDING_FULL and adds nothing from that pick', async () => {
    const env = await makeEnv();
    const file = await writeTemp(env.dir, 'a.txt', 'x');
    for (let i = 0; i < MAX_PENDING_TOKENS - 1; i += 1) {
      expect(isOk(await env.invoke(ATTACHMENT_CHANNELS.addPath, file))).toBe(true);
    }
    env.replyDialog({ canceled: false, filePaths: [file, file] });
    expectFailure(await env.invoke(ATTACHMENT_CHANNELS.pick), 'PENDING_FULL');
    expect(env.controller.stats()).toEqual({ count: MAX_PENDING_TOKENS - 1, bytes: MAX_PENDING_TOKENS - 1 });

    env.replyDialog({ canceled: false, filePaths: [file] });
    expect(isOk(await env.invoke(ATTACHMENT_CHANNELS.pick))).toBe(true);
    expect(env.controller.stats().count).toBe(MAX_PENDING_TOKENS);
  });

  it('rejects when pending bytes would pass 100 MiB with PENDING_FULL', async () => {
    // Fake 20 MiB size per addPath (5 x 20 MiB = 100 MiB pending cap).
    const env = await makeEnv({ inspect: fakeInspectSize(MAX_ATTACHMENT_BYTES) });
    const file = join(env.dir, 'huge.txt');
    for (let i = 0; i < 5; i += 1) {
      expect(isOk(await env.invoke(ATTACHMENT_CHANNELS.addPath, file)), `add ${i}`).toBe(true);
    }
    expect(env.controller.stats()).toEqual({ count: 5, bytes: MAX_PENDING_BYTES });
    expectFailure(await env.invoke(ATTACHMENT_CHANNELS.addPath, file), 'PENDING_FULL');
    expect(env.controller.stats()).toEqual({ count: 5, bytes: MAX_PENDING_BYTES });
  });

  it('drops an entry after 30 minutes of no use (lazy prune against the injected clock)', async () => {
    const env = await makeEnv();
    const f1 = await writeTemp(env.dir, 'a.txt', 'aaaa');
    const f2 = await writeTemp(env.dir, 'b.txt', 'bb');
    const a = await env.invoke(ATTACHMENT_CHANNELS.addPath, f1);
    if (!isOk<{ token: string }>(a)) throw new Error('setup failed');

    // One ms before the deadline it is still there.
    env.clock.t += PENDING_TTL_MS - 1;
    expect(env.controller.stats()).toEqual({ count: 1, bytes: 4 });

    // A second entry added just before the first one's deadline.
    const b = await env.invoke(ATTACHMENT_CHANNELS.addPath, f2);
    if (!isOk<{ token: string }>(b)) throw new Error('setup failed');
    expect(env.controller.stats()).toEqual({ count: 2, bytes: 6 });

    // 1 ms later the first entry expires, the second one stays.
    env.clock.t += 1;
    expect(env.controller.stats()).toEqual({ count: 1, bytes: 2 });
    expectFailure(env.controller.take([a.data.token]), 'UNKNOWN_TOKEN');
    expect(await env.invoke(ATTACHMENT_CHANNELS.discard, a.data.token)).toEqual({ ok: true, data: { discarded: false } });

    // Second entry expires after its own 30 minutes.
    env.clock.t += PENDING_TTL_MS;
    expect(env.controller.stats()).toEqual({ count: 0, bytes: 0 });
    expectFailure(env.controller.take([b.data.token]), 'UNKNOWN_TOKEN');

    // Expiry freed the capacity: adding again works.
    expect(isOk(await env.invoke(ATTACHMENT_CHANNELS.addPath, f1))).toBe(true);
  });

  it('keep restarts the 30 minutes and says when a file is already gone (S482)', async () => {
    const env = await makeEnv();
    const a = await env.invoke(ATTACHMENT_CHANNELS.addPath, await writeTemp(env.dir, 'a.txt', 'aaaa'));
    if (!isOk<{ token: string }>(a)) throw new Error('setup failed');
    env.clock.t += PENDING_TTL_MS - 1;
    expect(await env.invoke(ATTACHMENT_CHANNELS.keep, [a.data.token])).toEqual({ ok: true, data: { kept: true } });
    env.clock.t += PENDING_TTL_MS - 1;
    expect(env.controller.stats().count).toBe(1);
    expect(await env.invoke(ATTACHMENT_CHANNELS.keep, [a.data.token, 'gone'])).toEqual({ ok: true, data: { kept: false } });
    env.clock.t += PENDING_TTL_MS;
    expect(await env.invoke(ATTACHMENT_CHANNELS.keep, [a.data.token])).toEqual({ ok: true, data: { kept: false } });
    expectFailure(await env.invoke(ATTACHMENT_CHANNELS.keep, a.data.token), 'INVALID');
  });

  it('also expires entries on its own timer without any further calls', async () => {
    vi.useFakeTimers();
    const env = await makeEnv({ clock: { now: () => Date.now() } });
    const file = await writeTemp(env.dir, 'a.txt', 'aaaa');
    const added = await env.invoke(ATTACHMENT_CHANNELS.addPath, file);
    expect(isOk(added)).toBe(true);
    expect(env.controller.stats()).toEqual({ count: 1, bytes: 4 });

    await vi.advanceTimersByTimeAsync(PENDING_TTL_MS + 1000);
    expect(env.controller.stats()).toEqual({ count: 0, bytes: 0 });
    if (isOk<{ token: string }>(added)) expectFailure(env.controller.take([added.data.token]), 'UNKNOWN_TOKEN');
  });
});

describe('attachment IPC — destroy and window close', () => {
  it('dispose() clears the stash and rejects every later call with DISPOSED', async () => {
    const env = await makeEnv();
    const file = await writeTemp(env.dir, 'a.txt', 'hello');
    const added = await env.invoke(ATTACHMENT_CHANNELS.addPath, file);
    if (!isOk<{ token: string }>(added)) throw new Error('setup failed');
    expect(env.controller.stats().count).toBe(1);

    env.controller.dispose();
    expect(env.controller.stats()).toEqual({ count: 0, bytes: 0 });
    expectFailure(env.controller.take([added.data.token]), 'DISPOSED');
    expectFailure(await env.invoke(ATTACHMENT_CHANNELS.pick), 'DISPOSED');
    expectFailure(await env.invoke(ATTACHMENT_CHANNELS.addPath, file), 'DISPOSED');
    expectFailure(await env.invoke(ATTACHMENT_CHANNELS.discard, added.data.token), 'DISPOSED');
    expect(env.dialogMock.showOpenDialog).not.toHaveBeenCalled();
    // Idempotent.
    env.controller.dispose();
  });

  it('destroyAttachmentIpc() disposes the registered controller', async () => {
    const env = await makeEnv();
    const file = await writeTemp(env.dir, 'a.txt', 'hello');
    expect(isOk(await env.invoke(ATTACHMENT_CHANNELS.addPath, file))).toBe(true);
    destroyAttachmentIpc();
    expect(env.controller.stats()).toEqual({ count: 0, bytes: 0 });
    expectFailure(await env.invoke(ATTACHMENT_CHANNELS.addPath, file), 'DISPOSED');
  });

  it('clears everything when the main window closes', async () => {
    const env = await makeEnv();
    const file = await writeTemp(env.dir, 'a.txt', 'hello');
    const added = await env.invoke(ATTACHMENT_CHANNELS.addPath, file);
    if (!isOk<{ token: string }>(added)) throw new Error('setup failed');
    expect(env.controller.stats()).toEqual({ count: 1, bytes: 5 });

    env.win.fireClosed();
    expect(env.controller.stats()).toEqual({ count: 0, bytes: 0 });
    expectFailure(env.controller.take([added.data.token]), 'DISPOSED');
    expectFailure(await env.invoke(ATTACHMENT_CHANNELS.addPath, file), 'DISPOSED');
  });

  it('still registers when there is no main window yet', async () => {
    const env = await makeEnv({ withWinOnce: false, senderIs: () => true });
    const file = await writeTemp(env.dir, 'a.txt', 'hello');
    expect(isOk(await env.invoke(ATTACHMENT_CHANNELS.addPath, file))).toBe(true);
    expect(env.controller.stats().count).toBe(1);
  });
});

describe('attachment IPC — attachment:image (thumbnail content channel)', () => {
  function loaderFor(byId: Record<string, Uint8Array | Error | unknown>) {
    const calls: string[] = [];
    const loadContent = async (id: string): Promise<Uint8Array> => {
      calls.push(id);
      const value = byId[id];
      if (value instanceof Error) throw value;
      return value as Uint8Array;
    };
    return { loadContent, calls };
  }

  it('returns the mime and the exact bytes for png, jpeg, gif, webp and bmp', async () => {
    const png = makePng(3, 4);
    const jpeg = makeJpeg(3, 4);
    const gif = makeGif(3, 4, '89a');
    const webp = makeWebpVp8l(3, 4);
    const bmp = makeBmp(3, 4);
    const loader = loaderFor({ png, jpeg, gif, webp, bmp });
    const env = await makeEnv({ loadContent: loader.loadContent });

    const expected: Array<[string, string, Uint8Array]> = [
      ['png', 'image/png', png],
      ['jpeg', 'image/jpeg', jpeg],
      ['gif', 'image/gif', gif],
      ['webp', 'image/webp', webp],
      ['bmp', 'image/bmp', bmp],
    ];
    for (const [id, mime, bytes] of expected) {
      const res = await env.invoke(ATTACHMENT_CHANNELS.image, id);
      expect(isOk<{ mime: string; bytes: Uint8Array }>(res)).toBe(true);
      if (!isOk<{ mime: string; bytes: Uint8Array }>(res)) continue;
      expect(res.data.mime).toBe(mime);
      expect(res.data.bytes).toBeInstanceOf(Uint8Array);
      expect(Buffer.from(res.data.bytes).equals(Buffer.from(bytes))).toBe(true);
    }
    expect(loader.calls).toEqual(['png', 'jpeg', 'gif', 'webp', 'bmp']);
  });

  it('answers NOT_IMAGE (no bytes) for text / office / empty / truncated content', async () => {
    const text = Buffer.from('这是一份纯文字档，不是图片', 'utf8');
    const docx = Buffer.from('PK\x03\x04 fake docx', 'binary');
    const truncated = makePng(2, 2).subarray(0, 7);
    const loader = loaderFor({ text, docx, empty: Buffer.alloc(0), truncated });
    const env = await makeEnv({ loadContent: loader.loadContent });

    for (const id of ['text', 'docx', 'empty', 'truncated']) {
      const res = await env.invoke(ATTACHMENT_CHANNELS.image, id);
      expect(res).toEqual({ ok: false, code: 'NOT_IMAGE' });
      expect(JSON.stringify(res)).not.toContain('纯文字档');
    }
  });

  it('answers TOO_LARGE over 20 MiB (even with a valid png header) and accepts exactly 20 MiB', async () => {
    const header = makePng(2, 2);
    const tooBig = Buffer.alloc(MAX_ATTACHMENT_BYTES + 1);
    header.copy(tooBig, 0);
    const exact = Buffer.alloc(MAX_ATTACHMENT_BYTES);
    header.copy(exact, 0);
    const loader = loaderFor({ big: tooBig, exact });
    const env = await makeEnv({ loadContent: loader.loadContent });

    expect(await env.invoke(ATTACHMENT_CHANNELS.image, 'big')).toEqual({ ok: false, code: 'TOO_LARGE' });
    const ok = await env.invoke(ATTACHMENT_CHANNELS.image, 'exact');
    expect(isOk<{ mime: string; bytes: Uint8Array }>(ok)).toBe(true);
    if (isOk<{ mime: string; bytes: Uint8Array }>(ok)) expect(ok.data.mime).toBe('image/png');
  });

  it('maps loader failures to fixed codes and never leaks the loader message', async () => {
    const loader = loaderFor({
      missing: Object.assign(new Error('NOT_FOUND'), { status: 404 }),
      huge: Object.assign(new Error('TOO_LARGE'), { status: 413 }),
      refused: Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:59999 D:/secret/att-xyz'), { status: 0 }),
      weird: new Error('internal stack trace'),
      notbytes: 'a string, not a Uint8Array',
      arrbuf: new ArrayBuffer(8),
    });
    const env = await makeEnv({ loadContent: loader.loadContent });

    expect(await env.invoke(ATTACHMENT_CHANNELS.image, 'missing')).toEqual({ ok: false, code: 'NOT_FOUND' });
    expect(await env.invoke(ATTACHMENT_CHANNELS.image, 'huge')).toEqual({ ok: false, code: 'TOO_LARGE' });
    for (const id of ['refused', 'weird', 'notbytes', 'arrbuf']) {
      const res = await env.invoke(ATTACHMENT_CHANNELS.image, id);
      expect(res).toEqual({ ok: false, code: 'UNAVAILABLE' });
      expect(JSON.stringify(res)).not.toContain('ECONNREFUSED');
      expect(JSON.stringify(res)).not.toContain('secret');
    }
  });

  it('answers UNAVAILABLE when no loader is configured', async () => {
    const env = await makeEnv();
    expect(await env.invoke(ATTACHMENT_CHANNELS.image, 'att-1')).toEqual({ ok: false, code: 'UNAVAILABLE' });
  });

  it('rejects malformed ids and wrong arity with INVALID before calling the loader', async () => {
    const boundary = 'a'.repeat(128);
    const loader = loaderFor({ [boundary]: Buffer.from('not an image', 'utf8') });
    const env = await makeEnv({ loadContent: loader.loadContent });
    const badArgs: unknown[][] = [
      [],
      ['att-1', 'att-2'],
      [123],
      [null],
      [''],
      ['a'.repeat(129)],
      ['att/1'],
      ['../etc/passwd'],
      ['att 1'],
      ['att-1\n'],
      ['附件-1'],
    ];
    for (const args of badArgs) {
      const res = (await env.invoke(ATTACHMENT_CHANNELS.image, ...args)) as { ok: boolean; code?: string };
      expect(res).toEqual({ ok: false, code: 'INVALID' });
    }
    expect(loader.calls).toEqual([]);
    // 128 url-safe chars is the boundary: accepted by the id check, then refused by the bytes.
    expect(await env.invoke(ATTACHMENT_CHANNELS.image, boundary)).toEqual({ ok: false, code: 'NOT_IMAGE' });
    expect(loader.calls).toEqual([boundary]);
  });

  it('checks the sender, the disposed state and destroy', async () => {
    const png = makePng(2, 2);
    const loader = loaderFor({ png });
    const env = await makeEnv({ loadContent: loader.loadContent });
    expect(await env.invokeAs(env.otherEvent, ATTACHMENT_CHANNELS.image, 'png')).toEqual({ ok: false, code: 'FORBIDDEN' });
    expect(loader.calls).toEqual([]);

    destroyAttachmentIpc();
    expect(await env.invoke(ATTACHMENT_CHANNELS.image, 'png')).toEqual({ ok: false, code: 'DISPOSED' });
    expect(loader.calls).toEqual([]);
  });
});

describe('attachment IPC — attachment:preview (HTML preview channel)', () => {
  function loaderFor(byId: Record<string, Uint8Array | Error | unknown>) {
    const calls: string[] = [];
    const loadContent = async (id: string): Promise<Uint8Array> => {
      calls.push(id);
      const value = byId[id];
      if (value instanceof Error) throw value;
      return value as Uint8Array;
    };
    return { loadContent, calls };
  }

  /**
   * S137 hardening: `attachment:preview` asks the service for metadata
   * (`loadMeta`, GET /v1/attachments/{id}) and derives the real extension from the
   * service-side attachment name. `byId` maps an id to `{ name }` or an Error to throw.
   */
  function metaFor(byId: Record<string, unknown>) {
    const calls: string[] = [];
    const loadMeta = async (id: string): Promise<{ name?: unknown }> => {
      calls.push(id);
      const value = byId[id];
      if (value instanceof Error) throw value;
      return value as { name?: unknown };
    };
    return { loadMeta, calls };
  }

  it('returns decoded text for html and htm attachments (ext is case-insensitive)', async () => {
    const html = Buffer.from('<!doctype html><h1>上线公告</h1>', 'utf8');
    const htm = Buffer.from('<p>備用副檔名</p>', 'utf8');
    const loader = loaderFor({ html, htm });
    const meta = metaFor({ html: { name: '公告.html' }, htm: { name: '備用.htm' } });
    const env = await makeEnv({ loadContent: loader.loadContent, loadMeta: meta.loadMeta });

    expect(await env.invoke(ATTACHMENT_CHANNELS.preview, { id: 'html', ext: 'html' })).toEqual({
      ok: true,
      data: { html: '<!doctype html><h1>上线公告</h1>' },
    });
    expect(await env.invoke(ATTACHMENT_CHANNELS.preview, { id: 'htm', ext: 'HTM' })).toEqual({
      ok: true,
      data: { html: '<p>備用副檔名</p>' },
    });
    expect(await env.invoke(ATTACHMENT_CHANNELS.preview, { id: 'html', ext: '.html' })).toEqual({
      ok: true,
      data: { html: '<!doctype html><h1>上线公告</h1>' },
    });
    expect(meta.calls).toEqual(['html', 'htm', 'html']);
    expect(loader.calls).toEqual(['html', 'htm', 'html']);
  });

  it('answers NOT_PREVIEW for non-html extensions without calling the loader', async () => {
    const loader = loaderFor({ txt: Buffer.from('<script>alert(1)</script>', 'utf8') });
    const meta = metaFor({ txt: { name: 'notes.txt' } });
    const env = await makeEnv({ loadContent: loader.loadContent, loadMeta: meta.loadMeta });

    for (const ext of ['txt', 'md', 'pdf', 'png', 'docx', 'js', 'svg', 'xhtml', '', 'x'.repeat(40)]) {
      expect(await env.invoke(ATTACHMENT_CHANNELS.preview, { id: 'txt', ext })).toEqual({
        ok: false,
        code: 'NOT_PREVIEW',
      });
    }
    expect(loader.calls).toEqual([]);
  });

  // S137 hardening: the service-side name decides the real extension. A renderer
  // ext that disagrees (or a server name that is not html/htm) is NOT_PREVIEW and
  // the content loader is never called.
  it('rejects a renderer ext that disagrees with the service-side attachment name', async () => {
    const loader = loaderFor({
      mislabel: Buffer.from('<script>alert(1)</script>', 'utf8'),
      'html-asked-htm': Buffer.from('<p>x</p>', 'utf8'),
      'htm-asked-html': Buffer.from('<p>x</p>', 'utf8'),
      noext: Buffer.from('<p>x</p>', 'utf8'),
      dotfile: Buffer.from('<p>x</p>', 'utf8'),
    });
    const meta = metaFor({
      mislabel: { name: 'notes.txt' },
      'html-asked-htm': { name: 'page.html' },
      'htm-asked-html': { name: 'page.htm' },
      noext: { name: 'README' },
      dotfile: { name: '.html' },
    });
    const env = await makeEnv({ loadContent: loader.loadContent, loadMeta: meta.loadMeta });

    const cases: Array<[string, string]> = [
      ['mislabel', 'html'],
      ['html-asked-htm', 'htm'],
      ['htm-asked-html', 'html'],
      ['noext', 'html'],
      ['dotfile', 'html'],
    ];
    for (const [id, ext] of cases) {
      expect(await env.invoke(ATTACHMENT_CHANNELS.preview, { id, ext })).toEqual({
        ok: false,
        code: 'NOT_PREVIEW',
      });
    }
    expect(loader.calls).toEqual([]);
  });

  it('answers NOT_PREVIEW when metadata is missing or malformed, without reading content', async () => {
    const loader = loaderFor({
      missing: Buffer.from('<p>x</p>', 'utf8'),
      unavailable: Buffer.from('<p>x</p>', 'utf8'),
      nullmeta: Buffer.from('<p>x</p>', 'utf8'),
      empty: Buffer.from('<p>x</p>', 'utf8'),
      'bad-name': Buffer.from('<p>x</p>', 'utf8'),
      'empty-name': Buffer.from('<p>x</p>', 'utf8'),
    });
    const meta = metaFor({
      missing: Object.assign(new Error('NOT_FOUND'), { status: 404 }),
      unavailable: Object.assign(new Error('UNAVAILABLE'), { status: 0 }),
      nullmeta: null,
      empty: {},
      'bad-name': { name: 42 },
      'empty-name': { name: '' },
    });
    const env = await makeEnv({ loadContent: loader.loadContent, loadMeta: meta.loadMeta });

    for (const id of ['missing', 'unavailable', 'nullmeta', 'empty', 'bad-name', 'empty-name']) {
      const res = await env.invoke(ATTACHMENT_CHANNELS.preview, { id, ext: 'html' });
      expect(res).toEqual({ ok: false, code: 'NOT_PREVIEW' });
      expect(JSON.stringify(res)).not.toContain('UNAVAILABLE');
      expect(JSON.stringify(res)).not.toContain('NOT_FOUND');
    }
    expect(loader.calls).toEqual([]);
  });

  it('answers NOT_PREVIEW when the content contains a NUL byte or is not UTF-8', async () => {
    const withNul = Buffer.from('<!doctype html><p>a\u0000b</p>', 'utf8');
    const trailingNul = Buffer.concat([Buffer.from('<h1>ok</h1>', 'utf8'), Buffer.from([0])]);
    const badUtf8 = Buffer.from([0xff, 0xfe, 0x3c, 0x68, 0x74, 0x6d, 0x6c, 0x3e]);
    const loader = loaderFor({ withNul, trailingNul, badUtf8 });
    const meta = metaFor({
      withNul: { name: 'withNul.html' },
      trailingNul: { name: 'trailingNul.html' },
      badUtf8: { name: 'badUtf8.html' },
    });
    const env = await makeEnv({ loadContent: loader.loadContent, loadMeta: meta.loadMeta });

    for (const id of ['withNul', 'trailingNul', 'badUtf8']) {
      const res = await env.invoke(ATTACHMENT_CHANNELS.preview, { id, ext: 'html' });
      expect(res).toEqual({ ok: false, code: 'NOT_PREVIEW' });
      expect(JSON.stringify(res)).not.toContain('ok</h1>');
    }
  });

  it('answers NOT_PREVIEW over 20 MiB and accepts exactly 20 MiB', async () => {
    const tooBig = Buffer.alloc(MAX_ATTACHMENT_BYTES + 1, 0x61);
    const exact = Buffer.alloc(MAX_ATTACHMENT_BYTES, 0x61);
    const loader = loaderFor({ big: tooBig, exact });
    const meta = metaFor({ big: { name: 'big.html' }, exact: { name: 'exact.html' } });
    const env = await makeEnv({ loadContent: loader.loadContent, loadMeta: meta.loadMeta });

    expect(await env.invoke(ATTACHMENT_CHANNELS.preview, { id: 'big', ext: 'html' })).toEqual({
      ok: false,
      code: 'NOT_PREVIEW',
    });
    const ok = await env.invoke(ATTACHMENT_CHANNELS.preview, { id: 'exact', ext: 'html' });
    expect(isOk<{ html: string }>(ok)).toBe(true);
    if (isOk<{ html: string }>(ok)) expect(ok.data.html.length).toBe(MAX_ATTACHMENT_BYTES);
  });

  it('maps loader failures to NOT_PREVIEW and never leaks the loader message', async () => {
    const loader = loaderFor({
      missing: Object.assign(new Error('NOT_FOUND'), { status: 404 }),
      huge: Object.assign(new Error('TOO_LARGE'), { status: 413 }),
      refused: Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:59999 D:/secret/att-xyz'), { status: 0 }),
      weird: new Error('internal stack trace'),
      notbytes: 'a string, not a Uint8Array',
      arrbuf: new ArrayBuffer(8),
    });
    const meta = metaFor({
      missing: { name: 'x.html' },
      huge: { name: 'x.html' },
      refused: { name: 'x.html' },
      weird: { name: 'x.html' },
      notbytes: { name: 'x.html' },
      arrbuf: { name: 'x.html' },
    });
    const env = await makeEnv({ loadContent: loader.loadContent, loadMeta: meta.loadMeta });

    for (const id of ['missing', 'huge', 'refused', 'weird', 'notbytes', 'arrbuf']) {
      const res = await env.invoke(ATTACHMENT_CHANNELS.preview, { id, ext: 'html' });
      expect(res).toEqual({ ok: false, code: 'NOT_PREVIEW' });
      expect(JSON.stringify(res)).not.toContain('ECONNREFUSED');
      expect(JSON.stringify(res)).not.toContain('secret');
    }
  });

  it('answers NOT_PREVIEW when no loader is configured (meta, content, or both)', async () => {
    const loader = loaderFor({ 'att-1': Buffer.from('<p>ok</p>', 'utf8') });
    const meta = metaFor({ 'att-1': { name: 'ok.html' } });
    for (const env of [
      await makeEnv(),
      await makeEnv({ loadContent: loader.loadContent }),
      await makeEnv({ loadMeta: meta.loadMeta }),
    ]) {
      expect(await env.invoke(ATTACHMENT_CHANNELS.preview, { id: 'att-1', ext: 'html' })).toEqual({
        ok: false,
        code: 'NOT_PREVIEW',
      });
    }
    expect(loader.calls).toEqual([]);
    expect(meta.calls).toEqual([]);
  });

  it('rejects malformed requests and wrong arity with INVALID before calling the loaders', async () => {
    const loader = loaderFor({ 'att-1': Buffer.from('<p>ok</p>', 'utf8') });
    const meta = metaFor({ 'att-1': { name: 'ok.html' } });
    const env = await makeEnv({ loadContent: loader.loadContent, loadMeta: meta.loadMeta });
    const badArgs: unknown[][] = [
      [],
      [{ id: 'att-1', ext: 'html' }, { id: 'att-1', ext: 'html' }],
      ['att-1'],
      [123],
      [null],
      [true],
      [[]],
      [{}],
      [{ id: 'att-1' }],
      [{ ext: 'html' }],
      [{ id: 'att-1', ext: 1 }],
      [{ id: 'att-1', ext: null }],
      [{ id: '', ext: 'html' }],
      [{ id: 'a'.repeat(129), ext: 'html' }],
      [{ id: 'att/1', ext: 'html' }],
      [{ id: '../etc/passwd', ext: 'html' }],
      [{ id: 'att 1', ext: 'html' }],
      [{ id: 'att-1\n', ext: 'html' }],
      [{ id: '附件-1', ext: 'html' }],
    ];
    for (const args of badArgs) {
      const res = (await env.invoke(ATTACHMENT_CHANNELS.preview, ...args)) as { ok: boolean; code?: string };
      expect(res).toEqual({ ok: false, code: 'INVALID' });
    }
    expect(loader.calls).toEqual([]);
  });

  it('checks the sender, the disposed state and destroy', async () => {
    const loader = loaderFor({ 'att-1': Buffer.from('<p>ok</p>', 'utf8') });
    const meta = metaFor({ 'att-1': { name: 'ok.html' } });
    const env = await makeEnv({ loadContent: loader.loadContent, loadMeta: meta.loadMeta });
    expect(
      await env.invokeAs(env.otherEvent, ATTACHMENT_CHANNELS.preview, { id: 'att-1', ext: 'html' })
    ).toEqual({ ok: false, code: 'FORBIDDEN' });
    expect(loader.calls).toEqual([]);
    expect(meta.calls).toEqual([]);

    destroyAttachmentIpc();
    expect(await env.invoke(ATTACHMENT_CHANNELS.preview, { id: 'att-1', ext: 'html' })).toEqual({
      ok: false,
      code: 'DISPOSED',
    });
    expect(loader.calls).toEqual([]);
    expect(meta.calls).toEqual([]);
  });
});

describe('attachment IPC — attachment:previewOffice (Office preview channel, S155)', () => {
  function loaderFor(byId: Record<string, Uint8Array | Error | unknown>) {
    const calls: string[] = [];
    const loadContent = async (id: string): Promise<Uint8Array> => {
      calls.push(id);
      const value = byId[id];
      if (value instanceof Error) throw value;
      return value as Uint8Array;
    };
    return { loadContent, calls };
  }

  function metaFor(byId: Record<string, unknown>) {
    const calls: string[] = [];
    const loadMeta = async (id: string): Promise<{ name?: unknown }> => {
      calls.push(id);
      const value = byId[id];
      if (value instanceof Error) throw value;
      return value as { name?: unknown };
    };
    return { loadMeta, calls };
  }

  it('returns structured sections for docx, xlsx (rows) and pptx (ext is case-insensitive, dot allowed)', async () => {
    const loader = loaderFor({ d: sampleDocx(), x: sampleXlsx(), p: samplePptx() });
    const meta = metaFor({
      d: { name: '会议记录.docx' },
      x: { name: '预算表.xlsx' },
      p: { name: '季度回顾.pptx' },
    });
    const env = await makeEnv({ loadContent: loader.loadContent, loadMeta: meta.loadMeta });

    expect(await env.invoke(ATTACHMENT_CHANNELS.previewOffice, { id: 'd', ext: 'docx' })).toEqual({
      ok: true,
      data: { ext: 'docx', sections: [{ locator: { line: 1 }, text: DOCX_TEXT }] },
    });
    expect(await env.invoke(ATTACHMENT_CHANNELS.previewOffice, { id: 'x', ext: 'XLSX' })).toEqual({
      ok: true,
      data: {
        ext: 'xlsx',
        sections: [
          {
            locator: { sheet: '预算表' },
            rows: [
              ['预算', '128', '备注'],
              [' Hello World', '', 'TRUE', 'a,b'],
              ['', '3.5', '', 'A & B <1>'],
            ],
            truncated: false,
          },
          { locator: { sheet: 'Summary' }, rows: [['42']], truncated: false },
        ],
      },
    });
    expect(await env.invoke(ATTACHMENT_CHANNELS.previewOffice, { id: 'p', ext: '.PPTX' })).toEqual({
      ok: true,
      data: {
        ext: 'pptx',
        sections: [
          { locator: { slide: 1 }, text: '第一张 开场' },
          { locator: { slide: 2 }, text: '第二张 议程\n第二段 合并 run' },
        ],
      },
    });
    expect(meta.calls).toEqual(['d', 'x', 'p']);
    expect(loader.calls).toEqual(['d', 'x', 'p']);
  });

  it('answers NOT_PREVIEW for non-office extensions without calling the loaders', async () => {
    const loader = loaderFor({ doc: sampleDocx() });
    const meta = metaFor({ doc: { name: '会议记录.docx' } });
    const env = await makeEnv({ loadContent: loader.loadContent, loadMeta: meta.loadMeta });

    for (const ext of ['html', 'htm', 'txt', 'md', 'pdf', 'doc', 'xls', 'ppt', 'png', '', 'x'.repeat(40)]) {
      expect(await env.invoke(ATTACHMENT_CHANNELS.previewOffice, { id: 'doc', ext })).toEqual({
        ok: false,
        code: 'NOT_PREVIEW',
      });
    }
    expect(loader.calls).toEqual([]);
    expect(meta.calls).toEqual([]);
  });

  it('rejects a renderer ext that disagrees with the service-side attachment name (content never read)', async () => {
    const loader = loaderFor({
      mislabel: sampleDocx(),
      'docx-asked-xlsx': sampleDocx(),
      'xlsx-asked-pptx': sampleXlsx(),
      'pptx-asked-docx': samplePptx(),
      noext: sampleDocx(),
      dotfile: sampleDocx(),
      'html-named': Buffer.from('<p>x</p>', 'utf8'),
    });
    const meta = metaFor({
      mislabel: { name: 'notes.txt' },
      'docx-asked-xlsx': { name: 'a.docx' },
      'xlsx-asked-pptx': { name: 'b.xlsx' },
      'pptx-asked-docx': { name: 'c.pptx' },
      noext: { name: 'README' },
      dotfile: { name: '.docx' },
      'html-named': { name: 'page.html' },
    });
    const env = await makeEnv({ loadContent: loader.loadContent, loadMeta: meta.loadMeta });

    const cases: Array<[string, string]> = [
      ['mislabel', 'docx'],
      ['docx-asked-xlsx', 'xlsx'],
      ['xlsx-asked-pptx', 'pptx'],
      ['pptx-asked-docx', 'docx'],
      ['noext', 'docx'],
      ['dotfile', 'docx'],
      ['html-named', 'docx'],
    ];
    for (const [id, ext] of cases) {
      expect(await env.invoke(ATTACHMENT_CHANNELS.previewOffice, { id, ext })).toEqual({
        ok: false,
        code: 'NOT_PREVIEW',
      });
    }
    expect(loader.calls).toEqual([]);
  });

  it('answers NOT_PREVIEW when metadata is missing or malformed, without reading content', async () => {
    const docx = sampleDocx();
    const loader = loaderFor({ missing: docx, unavailable: docx, nullmeta: docx, empty: docx, 'bad-name': docx, 'empty-name': docx });
    const meta = metaFor({
      missing: Object.assign(new Error('NOT_FOUND'), { status: 404 }),
      unavailable: Object.assign(new Error('UNAVAILABLE'), { status: 0 }),
      nullmeta: null,
      empty: {},
      'bad-name': { name: 42 },
      'empty-name': { name: '' },
    });
    const env = await makeEnv({ loadContent: loader.loadContent, loadMeta: meta.loadMeta });

    for (const id of ['missing', 'unavailable', 'nullmeta', 'empty', 'bad-name', 'empty-name']) {
      const res = await env.invoke(ATTACHMENT_CHANNELS.previewOffice, { id, ext: 'docx' });
      expect(res).toEqual({ ok: false, code: 'NOT_PREVIEW' });
      expect(JSON.stringify(res)).not.toContain('UNAVAILABLE');
      expect(JSON.stringify(res)).not.toContain('NOT_FOUND');
    }
    expect(loader.calls).toEqual([]);
  });

  it('collapses corrupt content, loader failures and oversize bytes to NOT_PREVIEW without leaking anything', async () => {
    const docx = sampleDocx();
    const loader = loaderFor({
      corrupt: Buffer.from('not a zip at all'),
      wrongpart: makeZip([{ name: 'word/other.xml', data: '<w:document/>' }]),
      bomb: makeZip([{ name: 'word/document.xml', data: '<w:document/>', declaredSize: 200 * MiB }]),
      missing: Object.assign(new Error('NOT_FOUND'), { status: 404 }),
      refused: Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:59999 D:/secret/att-xyz'), { status: 0 }),
      notbytes: 'a string, not a Uint8Array',
      arrbuf: new ArrayBuffer(8),
      empty: new Uint8Array(0),
      big: Buffer.alloc(MAX_ATTACHMENT_BYTES + 1, 0x50),
    });
    const meta = metaFor({
      corrupt: { name: 'corrupt.docx' },
      wrongpart: { name: 'wrongpart.xlsx' },
      bomb: { name: 'bomb.pptx' },
      missing: { name: 'x.docx' },
      refused: { name: 'x.docx' },
      notbytes: { name: 'x.docx' },
      arrbuf: { name: 'x.docx' },
      empty: { name: 'x.docx' },
      big: { name: 'big.docx' },
    });
    const env = await makeEnv({ loadContent: loader.loadContent, loadMeta: meta.loadMeta });

    const cases: Array<[string, string]> = [
      ['corrupt', 'docx'],
      ['wrongpart', 'xlsx'],
      ['bomb', 'pptx'],
      ['missing', 'docx'],
      ['refused', 'docx'],
      ['notbytes', 'docx'],
      ['arrbuf', 'docx'],
      ['empty', 'docx'],
      ['big', 'docx'],
    ];
    for (const [id, ext] of cases) {
      const res = await env.invoke(ATTACHMENT_CHANNELS.previewOffice, { id, ext });
      expect(res).toEqual({ ok: false, code: 'NOT_PREVIEW' });
      expect(JSON.stringify(res)).not.toContain('ECONNREFUSED');
      expect(JSON.stringify(res)).not.toContain('secret');
      expect(JSON.stringify(res)).not.toContain(DOCX_TEXT.slice(0, 6));
    }
    expect(docx.length).toBeLessThan(MAX_ATTACHMENT_BYTES);
  });

  it('answers NOT_PREVIEW when no loader is configured (meta, content, or both)', async () => {
    const loader = loaderFor({ 'att-1': sampleDocx() });
    const meta = metaFor({ 'att-1': { name: 'ok.docx' } });
    for (const env of [
      await makeEnv(),
      await makeEnv({ loadContent: loader.loadContent }),
      await makeEnv({ loadMeta: meta.loadMeta }),
    ]) {
      expect(await env.invoke(ATTACHMENT_CHANNELS.previewOffice, { id: 'att-1', ext: 'docx' })).toEqual({
        ok: false,
        code: 'NOT_PREVIEW',
      });
    }
    expect(loader.calls).toEqual([]);
    expect(meta.calls).toEqual([]);
  });

  it('rejects malformed requests and wrong arity with INVALID before calling the loaders', async () => {
    const loader = loaderFor({ 'att-1': sampleDocx() });
    const meta = metaFor({ 'att-1': { name: 'ok.docx' } });
    const env = await makeEnv({ loadContent: loader.loadContent, loadMeta: meta.loadMeta });
    const badArgs: unknown[][] = [
      [],
      [{ id: 'att-1', ext: 'docx' }, { id: 'att-1', ext: 'docx' }],
      ['att-1'],
      [123],
      [null],
      [true],
      [[]],
      [{}],
      [{ id: 'att-1' }],
      [{ ext: 'docx' }],
      [{ id: 'att-1', ext: 1 }],
      [{ id: 'att-1', ext: null }],
      [{ id: '', ext: 'docx' }],
      [{ id: 'a'.repeat(129), ext: 'docx' }],
      [{ id: 'att/1', ext: 'docx' }],
      [{ id: '../etc/passwd', ext: 'docx' }],
      [{ id: 'att 1', ext: 'docx' }],
      [{ id: 'att-1\n', ext: 'docx' }],
      [{ id: '附件-1', ext: 'docx' }],
    ];
    for (const args of badArgs) {
      const res = (await env.invoke(ATTACHMENT_CHANNELS.previewOffice, ...args)) as { ok: boolean; code?: string };
      expect(res).toEqual({ ok: false, code: 'INVALID' });
    }
    expect(loader.calls).toEqual([]);
    expect(meta.calls).toEqual([]);
  });

  it('checks the sender, the disposed state and destroy', async () => {
    const loader = loaderFor({ 'att-1': sampleDocx() });
    const meta = metaFor({ 'att-1': { name: 'ok.docx' } });
    const env = await makeEnv({ loadContent: loader.loadContent, loadMeta: meta.loadMeta });
    expect(
      await env.invokeAs(env.otherEvent, ATTACHMENT_CHANNELS.previewOffice, { id: 'att-1', ext: 'docx' })
    ).toEqual({ ok: false, code: 'FORBIDDEN' });
    expect(loader.calls).toEqual([]);
    expect(meta.calls).toEqual([]);

    destroyAttachmentIpc();
    expect(await env.invoke(ATTACHMENT_CHANNELS.previewOffice, { id: 'att-1', ext: 'docx' })).toEqual({
      ok: false,
      code: 'DISPOSED',
    });
    expect(loader.calls).toEqual([]);
    expect(meta.calls).toEqual([]);
  });
});

describe('attachment IPC — addBytes (S348 clipboard images)', () => {
  /** Inspection result for a pasted image of the given logical size. */
  function imageResult(filePath: string, size: number): InspectResult {
    return {
      ok: true,
      data: {
        meta: {
          name: basename(filePath),
          ext: 'png',
          size,
          kind: 'image',
          sha256: 'a'.repeat(64),
          mime: 'image/png',
        },
        bytes: { length: size } as unknown as Buffer,
        excerpt: { text: null, truncated: false, chars: 0, width: 12, height: 34 },
      },
    };
  }

  const pngBytes = (): Uint8Array => new Uint8Array(makePng(12, 34));

  it('checks the sender and answers DISPOSED after destroy', async () => {
    const env = await makeEnv({ inspect: async (p) => imageResult(p, 10) });
    expect(
      await env.invokeAs(env.otherEvent, ATTACHMENT_CHANNELS.addBytes, { name: 'image.png', bytes: pngBytes() })
    ).toEqual({ ok: false, code: 'FORBIDDEN' });
    expect(env.controller.stats()).toEqual({ count: 0, bytes: 0 });

    destroyAttachmentIpc();
    expect(await env.invoke(ATTACHMENT_CHANNELS.addBytes, { name: 'image.png', bytes: pngBytes() })).toEqual({
      ok: false,
      code: 'DISPOSED',
    });
  });

  it('requires exactly one well-formed { name, bytes } request with a safe basename', async () => {
    const env = await makeEnv({ inspect: async (p) => imageResult(p, 10) });
    expectFailure(await env.invoke(ATTACHMENT_CHANNELS.addBytes), 'INVALID');
    expectFailure(await env.invoke(ATTACHMENT_CHANNELS.addBytes, { name: 'image.png', bytes: pngBytes() }, 'extra'), 'INVALID');
    for (const bad of [null, 42, 'image.png', [], () => undefined]) {
      expectFailure(await env.invoke(ATTACHMENT_CHANNELS.addBytes, bad), 'INVALID');
    }
    const bytes = pngBytes();
    for (const bad of [
      { bytes },
      { name: 'image.png' },
      { name: 'image.png', bytes: 'not bytes' },
      { name: 'image.png', bytes: [1, 2, 3] },
      { name: 'image.png', bytes: new ArrayBuffer(8) },
      { name: 42, bytes },
      { name: '', bytes },
      { name: '.', bytes },
      { name: '..', bytes },
      { name: 'a'.repeat(300) + '.png', bytes },
      // Never trust the renderer: separators / control chars must not reach join(tmp, name).
      { name: '../evil.png', bytes },
      { name: 'sub/dir/image.png', bytes },
      { name: 'sub\\image.png', bytes },
      { name: 'image\n.png', bytes },
      { name: 'image\u0000.png', bytes },
      { name: 'image.png', bytes: new Uint8Array(0) },
    ]) {
      expectFailure(await env.invoke(ATTACHMENT_CHANNELS.addBytes, bad), 'INVALID');
    }
    expect(env.controller.stats()).toEqual({ count: 0, bytes: 0 });
  });

  it('accepts clipboard images only (txt/docx/pdf names are UNSUPPORTED_TYPE)', async () => {
    const inspect = vi.fn(async (p: string) => imageResult(p, 10));
    const temp = vi.fn(async (name: string, _bytes: Uint8Array) => ({
      path: join('C:\\tmp', name),
      cleanup: async () => undefined,
    }));
    const env = await makeEnv({ inspect, tempFile: temp });
    for (const name of ['notes.txt', 'report.docx', 'doc.pdf', 'noext', 'page.html']) {
      expectFailure(await env.invoke(ATTACHMENT_CHANNELS.addBytes, { name, bytes: new Uint8Array([1, 2, 3]) }), 'UNSUPPORTED_TYPE');
    }
    expect(inspect).not.toHaveBeenCalled();
    expect(temp).not.toHaveBeenCalled();
    expect(env.controller.stats()).toEqual({ count: 0, bytes: 0 });
  });

  it('enforces the same 20 MiB attachment limit before touching any temp file', async () => {
    const inspect = vi.fn(async (p: string) => imageResult(p, 10));
    const temp = vi.fn(async (name: string, _bytes: Uint8Array) => ({
      path: join('C:\\tmp', name),
      cleanup: async () => undefined,
    }));
    const env = await makeEnv({ inspect, tempFile: temp });
    const big = new Uint8Array(MAX_ATTACHMENT_BYTES + 1);
    expectFailure(await env.invoke(ATTACHMENT_CHANNELS.addBytes, { name: 'big.png', bytes: big }), 'TOO_LARGE');
    expect(inspect).not.toHaveBeenCalled();
    expect(temp).not.toHaveBeenCalled();
    expect(env.controller.stats()).toEqual({ count: 0, bytes: 0 });
  });

  it('spills bytes to a throwaway temp file, inspects it there, then deletes it and returns only the ref', async () => {
    const png = pngBytes();
    const seen: Array<{ path: string; existed: boolean; sameBytes: boolean; name: string }> = [];
    const inspect = async (filePath: string): Promise<InspectResult> => {
      // Read synchronously while the handler awaits us: the temp file must exist here.
      const { existsSync, readFileSync } = await import('node:fs');
      const content = existsSync(filePath) ? readFileSync(filePath) : Buffer.alloc(0);
      seen.push({
        path: filePath,
        existed: existsSync(filePath),
        sameBytes: Buffer.compare(content, Buffer.from(png)) === 0,
        name: basename(filePath),
      });
      return {
        ok: true,
        data: {
          meta: {
            name: basename(filePath),
            ext: 'png',
            size: png.byteLength,
            kind: 'image',
            sha256: 'a'.repeat(64),
            mime: 'image/png',
          },
          bytes: Buffer.from(png),
          excerpt: { text: null, truncated: false, chars: 0, width: 12, height: 34 },
        },
      };
    };
    const { mkdtemp, readdir, rm } = await import('node:fs/promises');
    const { tmpdir } = await import('node:os');
    const tempRoot = await mkdtemp(join(tmpdir(), 's348-att-'));
    const env = await makeEnv({ inspect, tempRoot });
    const result = await env.invoke(ATTACHMENT_CHANNELS.addBytes, { name: 'image.png', bytes: png });
    expect(result).toEqual({
      ok: true,
      data: { token: 'tok-1', name: 'image.png', ext: 'png', size: png.byteLength, kind: 'image' },
    });
    const json = JSON.stringify(result);
    expect(json).not.toContain('s348-att-');
    expect(json).not.toContain(tempRoot);
    expect(seen).toHaveLength(1);
    expect(seen[0]?.existed).toBe(true);
    expect(seen[0]?.sameBytes).toBe(true);
    expect(seen[0]?.name).toBe('image.png');
    // Written under the injected tempRoot (production passes a userData folder), not C: temp.
    expect(seen[0]!.path.startsWith(tempRoot)).toBe(true);
    // Temp file/dir is gone once the handler answered.
    const { existsSync } = await import('node:fs');
    expect(existsSync(seen[0]!.path)).toBe(false);
    expect(await readdir(tempRoot)).toEqual([]);
    await rm(tempRoot, { recursive: true, force: true });

    expect(env.controller.stats()).toEqual({ count: 1, bytes: png.byteLength });
    const taken = env.controller.take(['tok-1']);
    expect(taken.ok).toBe(true);
    if (taken.ok) {
      expect(taken.data[0]?.meta).toMatchObject({ name: 'image.png', ext: 'png', kind: 'image', size: png.byteLength });
      expect(Buffer.compare(taken.data[0]!.bytes, Buffer.from(png))).toBe(0);
      expect(taken.data[0]?.excerpt).toEqual({ text: null, truncated: false, chars: 0, width: 12, height: 34 });
    }
  });

  it('runs the real inspector on the pasted bytes (bad content → CONTENT_MISMATCH, no stash)', async () => {
    const env = await makeEnv();
    const result = await env.invoke(ATTACHMENT_CHANNELS.addBytes, {
      name: 'image.png',
      bytes: new Uint8Array(Buffer.from('not a png', 'utf8')),
    });
    expectFailure(result, 'CONTENT_MISMATCH');
    expect(env.controller.stats()).toEqual({ count: 0, bytes: 0 });
  });

  it('always cleans up the temp file when inspection fails or throws', async () => {
    const cleanups: string[] = [];
    const makeTemp = (tag: string) => async (name: string, _bytes: Uint8Array) => {
      const path = join('C:\\tmp', tag, name);
      return { path, cleanup: async () => void cleanups.push(tag) };
    };
    const failing = await makeEnv({
      tempFile: makeTemp('fail'),
      inspect: async () => ({ ok: false, code: 'CONTENT_MISMATCH' }),
    });
    expectFailure(await failing.invoke(ATTACHMENT_CHANNELS.addBytes, { name: 'image.png', bytes: pngBytes() }), 'CONTENT_MISMATCH');
    const throwing = await makeEnv({
      tempFile: makeTemp('throw'),
      inspect: async () => {
        throw new Error('boom');
      },
    });
    expectFailure(await throwing.invoke(ATTACHMENT_CHANNELS.addBytes, { name: 'image.png', bytes: pngBytes() }), 'UNREADABLE');
    expect(cleanups).toEqual(['fail', 'throw']);
    expect(failing.controller.stats()).toEqual({ count: 0, bytes: 0 });
    expect(throwing.controller.stats()).toEqual({ count: 0, bytes: 0 });
  });

  it('answers UNREADABLE when the temp file cannot be written', async () => {
    const inspect = vi.fn(async (p: string) => imageResult(p, 10));
    const env = await makeEnv({
      inspect,
      tempFile: async () => {
        throw new Error('disk full');
      },
    });
    expectFailure(await env.invoke(ATTACHMENT_CHANNELS.addBytes, { name: 'image.png', bytes: pngBytes() }), 'UNREADABLE');
    expect(inspect).not.toHaveBeenCalled();
    expect(env.controller.stats()).toEqual({ count: 0, bytes: 0 });
  });

  it('rejects a non-image inspection result and respects pending-token capacity', async () => {
    const env = await makeEnv({
      tempFile: async (name) => ({ path: join('C:\\tmp', name), cleanup: async () => undefined }),
      inspect: async (p) => fakeInspectSize(10)(p),
    });
    // A .png name whose inspected kind is not 'image' is never accepted.
    expectFailure(await env.invoke(ATTACHMENT_CHANNELS.addBytes, { name: 'image.png', bytes: pngBytes() }), 'UNSUPPORTED_TYPE');

    const okEnv = await makeEnv({
      tempFile: async (name) => ({ path: join('C:\\tmp', name), cleanup: async () => undefined }),
      inspect: async (p) => imageResult(p, 10),
    });
    for (let i = 0; i < MAX_PENDING_TOKENS; i += 1) {
      const res = await okEnv.invoke(ATTACHMENT_CHANNELS.addBytes, { name: `shot-${i}.png`, bytes: pngBytes() });
      expect(isOk(res)).toBe(true);
    }
    expectFailure(
      await okEnv.invoke(ATTACHMENT_CHANNELS.addBytes, { name: 'shot-extra.png', bytes: pngBytes() }),
      'PENDING_FULL'
    );
    expect(okEnv.controller.stats().count).toBe(MAX_PENDING_TOKENS);
  });
});
