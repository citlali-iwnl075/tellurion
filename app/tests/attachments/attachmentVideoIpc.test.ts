// @vitest-environment node
// S250: attachment:video IPC channel — same-byte read path as attachment:image, container check, size limit.
import { afterEach, describe, expect, it, vi } from 'vitest';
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
  destroyAttachmentIpc,
  registerAttachmentIpc,
  type AttachmentDialog,
  type AttachmentIpcController,
} from '../../src/main/attachments/attachmentIpc';
import { MAX_ATTACHMENT_BYTES } from '../../src/main/attachments/limits';
import { makeM4v, makeMov, makeMp4, makePng, makeWebm } from './helpers';

type Handler = (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown;

const controllers: AttachmentIpcController[] = [];

afterEach(() => {
  for (const controller of controllers.splice(0)) controller.dispose();
  destroyAttachmentIpc();
});

function makeEnv(loadContent?: (id: string) => Promise<Uint8Array>) {
  const handlers = new Map<string, Handler>();
  const win = { id: 1, closed: false, once: () => undefined } as unknown as BrowserWindow;
  const otherEvent = { sender: { id: 99 } } as unknown as IpcMainInvokeEvent;
  const clock = { t: 1_000_000_000, now: () => clock.t };
  const controller = registerAttachmentIpc(
    () => win,
    {
      dialog: { showOpenDialog: async () => ({ canceled: true, filePaths: [] }) } as unknown as AttachmentDialog,
      clock,
      ...(loadContent ? { loadContent } : {}),
      ipcMain: {
        handle: (channel: string, listener: Handler) => {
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
    win,
    otherEvent,
    invoke: (channel: string, ...args: unknown[]) => invokeAs(win, channel, ...args),
    invokeAs,
  };
}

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

function isOk<T>(result: unknown): result is { ok: true; data: T } {
  return typeof result === 'object' && result !== null && (result as { ok?: unknown }).ok === true;
}

describe('S250 attachment:video IPC', () => {
  it('returns the container mime and the exact bytes for mp4, webm, mov and m4v', async () => {
    const mp4 = new Uint8Array(makeMp4());
    const webm = new Uint8Array(makeWebm());
    const mov = new Uint8Array(makeMov());
    const m4v = new Uint8Array(makeM4v());
    const loader = loaderFor({ mp4, webm, mov, m4v });
    const env = makeEnv(loader.loadContent);

    const expected: Array<[string, string, Uint8Array]> = [
      ['mp4', 'video/mp4', mp4],
      ['webm', 'video/webm', webm],
      ['mov', 'video/quicktime', mov],
      ['m4v', 'video/x-m4v', m4v],
    ];
    for (const [id, mime, bytes] of expected) {
      const res = await env.invoke(ATTACHMENT_CHANNELS.video, id);
      expect(isOk<{ mime: string; bytes: Uint8Array }>(res)).toBe(true);
      if (!isOk<{ mime: string; bytes: Uint8Array }>(res)) continue;
      expect(res.data.mime).toBe(mime);
      expect(res.data.bytes).toBeInstanceOf(Uint8Array);
      expect(Buffer.from(res.data.bytes).equals(Buffer.from(bytes))).toBe(true);
    }
    // Reads go by attachment id, never by a path.
    expect(loader.calls).toEqual(['mp4', 'webm', 'mov', 'm4v']);
  });

  it('answers NOT_VIDEO (no bytes) for text / image / empty / truncated content', async () => {
    const text = new Uint8Array(Buffer.from('这不是视频', 'utf8'));
    const png = new Uint8Array(makePng(2, 2));
    const truncated = new Uint8Array(makeMp4()).subarray(0, 6);
    const loader = loaderFor({ text, png, empty: new Uint8Array(0), truncated });
    const env = makeEnv(loader.loadContent);

    for (const id of ['text', 'png', 'empty', 'truncated']) {
      const res = await env.invoke(ATTACHMENT_CHANNELS.video, id);
      expect(res).toEqual({ ok: false, code: 'NOT_VIDEO' });
    }
  });

  it('answers TOO_LARGE over 20 MiB (even with a valid header) and accepts exactly 20 MiB', async () => {
    const header = makeMp4();
    const tooBig = Buffer.alloc(MAX_ATTACHMENT_BYTES + 1);
    header.copy(tooBig, 0);
    const exact = Buffer.alloc(MAX_ATTACHMENT_BYTES);
    header.copy(exact, 0);
    const loader = loaderFor({ big: tooBig, exact });
    const env = makeEnv(loader.loadContent);

    expect(await env.invoke(ATTACHMENT_CHANNELS.video, 'big')).toEqual({ ok: false, code: 'TOO_LARGE' });
    const ok = await env.invoke(ATTACHMENT_CHANNELS.video, 'exact');
    expect(isOk<{ mime: string; bytes: Uint8Array }>(ok)).toBe(true);
    if (isOk<{ mime: string; bytes: Uint8Array }>(ok)) expect(ok.data.mime).toBe('video/mp4');
  });

  it('maps loader failures to fixed codes and never leaks the loader message', async () => {
    const loader = loaderFor({
      missing: Object.assign(new Error('NOT_FOUND'), { status: 404 }),
      huge: Object.assign(new Error('TOO_LARGE'), { status: 413 }),
      refused: Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:59999 D:/secret/att-xyz'), { status: 0 }),
      weird: new Error('internal stack trace'),
      notbytes: 'a string, not a Uint8Array',
    });
    const env = makeEnv(loader.loadContent);

    expect(await env.invoke(ATTACHMENT_CHANNELS.video, 'missing')).toEqual({ ok: false, code: 'NOT_FOUND' });
    expect(await env.invoke(ATTACHMENT_CHANNELS.video, 'huge')).toEqual({ ok: false, code: 'TOO_LARGE' });
    for (const id of ['refused', 'weird', 'notbytes']) {
      const res = await env.invoke(ATTACHMENT_CHANNELS.video, id);
      expect(res).toEqual({ ok: false, code: 'UNAVAILABLE' });
      expect(JSON.stringify(res)).not.toContain('ECONNREFUSED');
      expect(JSON.stringify(res)).not.toContain('secret');
    }
  });

  it('answers UNAVAILABLE when no loader is configured', async () => {
    const env = makeEnv();
    expect(await env.invoke(ATTACHMENT_CHANNELS.video, 'att-1')).toEqual({ ok: false, code: 'UNAVAILABLE' });
  });

  it('rejects malformed ids and wrong arity with INVALID before calling the loader', async () => {
    const bytes = new Uint8Array(makeMp4());
    const loader = loaderFor({ ok: bytes });
    const env = makeEnv(loader.loadContent);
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
    ];
    for (const args of badArgs) {
      expect(await env.invoke(ATTACHMENT_CHANNELS.video, ...args)).toEqual({ ok: false, code: 'INVALID' });
    }
    expect(loader.calls).toEqual([]);
  });

  it('checks the sender and the disposed state', async () => {
    const mp4 = new Uint8Array(makeMp4());
    const loader = loaderFor({ mp4 });
    const env = makeEnv(loader.loadContent);
    expect(await env.invokeAs(env.otherEvent, ATTACHMENT_CHANNELS.video, 'mp4')).toEqual({
      ok: false,
      code: 'FORBIDDEN',
    });
    expect(loader.calls).toEqual([]);

    destroyAttachmentIpc();
    expect(await env.invoke(ATTACHMENT_CHANNELS.video, 'mp4')).toEqual({ ok: false, code: 'DISPOSED' });
    expect(loader.calls).toEqual([]);
  });
});
