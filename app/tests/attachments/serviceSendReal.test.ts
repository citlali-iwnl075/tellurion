// @vitest-environment node
// S71: main-process svc:send (service.ts) against the REAL built Rust service (debug exe) through
// the real protocol/local.mjs startLocal — only electron and the attachment controller are fakes.
// Skipped when the debug exe has not been built (cargo build).
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import * as local from '../../../protocol/local.mjs';
import { buildPdf } from '../knowledge/pdfFixtures';
import type { IpcMainInvokeEvent } from 'electron';
import type { AttachmentIpcController, PendingAttachment } from '../../src/main/attachments/attachmentIpc';

type Handler = (event: unknown, ...args: unknown[]) => unknown;

const appDir = fileURLToPath(new URL('../../', import.meta.url));
const exe = resolve(appDir, '../service/target/debug/tellurion-service.exe');
const hasExe = existsSync(exe);

const fake = vi.hoisted(() => ({
  handlers: new Map<string, (event: unknown, ...args: unknown[]) => unknown>(),
  state: { controller: null as Partial<AttachmentIpcController> | null },
  dirs: { userData: '', appPath: '' },
  getAttachmentController: vi.fn(() => fake.state.controller),
  startLocal: vi.fn(),
}));

vi.mock('electron', () => ({
  app: { isPackaged: false, getPath: () => fake.dirs.userData, getAppPath: () => fake.dirs.appPath },
  BrowserWindow: class {},
  dialog: { showOpenDialog: vi.fn() },
  ipcMain: {
    handle: (channel: string, listener: Handler) => {
      fake.handlers.set(channel, listener);
    },
  },
}));
vi.mock('../../src/main/ipcGuard', () => ({
  senderIs: (event: unknown, win: unknown) => win !== null && win !== undefined && event === win,
}));
vi.mock('../../src/main/control/desktopRun', () => ({
  createDesktopRun: () => ({ stop: () => false, begin: () => undefined, send: vi.fn() }),
}));
vi.mock('../../src/main/control/nativeDesktop', () => ({ nativeDesktop: () => ({}) }));
vi.mock('../../src/main/providers', () => ({
  bindPartnerRegistry: vi.fn(),
  dispatchEnabled: () => false,
  providerStore: () => ({ providers: {} }),
  refreshPartnerKeys: vi.fn(),
}));
vi.mock('../../src/main/petAsks', () => ({
  countAsks: () => 0,
  createPulse: () => ({ schedule: vi.fn(), stop: vi.fn() }),
  readRunning: () => [],
}));
vi.mock('../../src/main/pet', () => ({ petWindow: () => null }));
vi.mock('../../src/main/remoteCapture', () => ({ remoteCaptureCleanup: () => true }));
// Its first (empty) list would race with this file's one-shot replies.
vi.mock('../../src/main/duty/dailyQuotaHoldSync', () => ({ createDailyQuotaHoldSync: () => ({ connect() {}, disconnect() {}, dispose() {} }) }));
vi.mock('../../src/main/skills/skillStore', () => ({ createSkillStore: vi.fn() }));
vi.mock('../../src/main/knowledge/rootsStore', () => ({ createKnowledgeRoots: vi.fn() }));
vi.mock('../../src/main/toolDelivery', () => ({ createToolDelivery: vi.fn() }));
// Only the attachment controller is replaced; protocol/local.mjs stays REAL (spawns the service).
vi.mock('../../src/main/attachments/attachmentIpc', () => ({ getAttachmentController: fake.getAttachmentController }));

const win = { webContents: { send: vi.fn() }, isDestroyed: () => false };
const sha256 = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');

function pending(over: { token: string; name: string; bytes: Buffer; text: string; chars?: number; truncated?: boolean }): PendingAttachment {
  const text = over.text;
  return {
    token: over.token,
    meta: { name: over.name, ext: 'txt', size: over.bytes.length, kind: 'text', sha256: sha256(over.bytes), mime: 'text/plain' },
    bytes: over.bytes,
    excerpt: { text, truncated: over.truncated ?? false, chars: over.chars ?? [...text].length },
  };
}

function fakeStash(items: PendingAttachment[]) {
  const stash = new Map(items.map((item) => [item.token, item] as const));
  const lookup = (tokens: readonly string[]) => {
    const found: PendingAttachment[] = [];
    for (const token of tokens) {
      const item = stash.get(token);
      if (!item) return { ok: false as const, code: 'UNKNOWN_TOKEN' };
      found.push(item);
    }
    return { ok: true as const, data: found };
  };
  const peek = vi.fn((tokens: readonly string[]) => lookup(tokens));
  const take = vi.fn((tokens: readonly string[]) => {
    const res = lookup(tokens);
    if (res.ok) for (const token of tokens) stash.delete(token);
    return res;
  });
  fake.state.controller = {
    peek: peek as unknown as AttachmentIpcController['peek'],
    take: take as unknown as AttachmentIpcController['take'],
    stats: () => ({ count: stash.size, bytes: 0 }),
    dispose: () => undefined,
  };
  return { peek, take, has: (token: string) => stash.has(token), size: () => stash.size };
}

function send(...args: unknown[]): Promise<unknown> {
  const handler = fake.handlers.get('svc:send');
  expect(handler).toBeDefined();
  return Promise.resolve(handler!(win as unknown as IpcMainInvokeEvent, ...args)) as Promise<unknown>;
}

let service: typeof import('../../src/main/service');
let userData = '';

describe.skipIf(!hasExe)('svc:send against the real Rust service', () => {
  beforeAll(async () => {
    userData = mkdtempSync(join(tmpdir(), 'tellurion-svc-real-'));
    fake.dirs.userData = userData;
    fake.dirs.appPath = appDir;
    service = await import('../../src/main/service');
    service.registerServiceIpc(() => win as never, {} as never);
    await service.startService();
    expect(service.serviceClient()).not.toBeNull();
  }, 30000);

  afterAll(async () => {
    await service?.stopService();
    if (userData) rmSync(userData, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  beforeEach(() => {
    fake.state.controller = null;
    fake.getAttachmentController.mockClear();
  });

  it('uploads metadata + blob and sends the message with attachments; reads metadata back and the exact bytes', async () => {
    const bytes = Buffer.from('S71 real service attachment content\n第二行\n', 'utf8');
    const excerpt = 'S71 real service attachment content 第二行';
    const item = pending({ token: 'tok_real_1', name: 'real note.txt', bytes, text: excerpt, chars: [...excerpt].length });
    const stash = fakeStash([item]);

    const res = await send('general', 'req-real-1', 'hello from svc:send', null, null, null, ['tok_real_1']);
    expect(res).toMatchObject({ ok: true });
    const event = (res as { ok: true; data: { message: { id: string; text: string; attachments: unknown[] } } }).data;
    expect(event.message.text).toBe('hello from svc:send');
    expect(event.message.attachments).toEqual([
      { id: expect.stringMatching(/^att-[0-9a-f-]{36}$/), name: 'real note.txt', mime: 'text/plain', bytes: bytes.length, kind: 'file', textChars: [...excerpt].length },
    ]);
    const attachmentId = (event.message.attachments[0] as { id: string }).id;

    // Token was taken only after the service accepted the message.
    expect(stash.take).toHaveBeenCalledTimes(1);
    expect(stash.take).toHaveBeenCalledWith(['tok_real_1']);
    expect(stash.has('tok_real_1')).toBe(false);

    // Real readback through the real LocalClient: message metadata and raw bytes.
    const client = service.serviceClient()!;
    const page = (await client.request('/v1/channels/general/messages?limit=20')) as { items: Array<{ id: string; attachments?: unknown[] }> };
    const listed = page.items.find((m) => m.id === event.message.id);
    expect(listed?.attachments).toEqual(event.message.attachments);
    const got = await client.attachmentContent(attachmentId);
    expect(got).toBeInstanceOf(Uint8Array);
    expect(Buffer.compare(Buffer.from(got), bytes)).toBe(0);

    // The spent token is gone: the same tokens are refused before any request.
    const again = await send('general', 'req-real-1', 'hello from svc:send', null, null, null, ['tok_real_1']);
    expect(again).toEqual({ ok: false, code: 'UPLOAD_FAILED' });
    expect(stash.take).toHaveBeenCalledTimes(1);
  }, 30000);

  it('keeps the token when the real service rejects the metadata POST, and the same tokens succeed on retry', async () => {
    const bytes = Buffer.from('retry me', 'utf8');
    const tooLong = 'x'.repeat(64 * 1024 + 1);
    const item = pending({ token: 'tok_real_2', name: 'retry.txt', bytes, text: tooLong, chars: 64 * 1024 + 1 });
    const stash = fakeStash([item]);

    // First attempt: the service refuses the 64 KiB + 1 excerpt → UPLOAD_FAILED, token kept.
    const first = await send('general', 'req-real-2', 'with attachment', null, null, null, ['tok_real_2']);
    expect(first).toEqual({ ok: false, code: 'UPLOAD_FAILED' });
    expect(stash.has('tok_real_2')).toBe(true);
    expect(stash.take).not.toHaveBeenCalled();

    // Fix the excerpt in place and retry with the same requestId and the same tokens.
    item.excerpt = { text: 'retry me', truncated: false, chars: 8 };
    const second = await send('general', 'req-real-2', 'with attachment', null, null, null, ['tok_real_2']);
    expect(second).toMatchObject({ ok: true });
    const event = (second as { ok: true; data: { message: { id: string; attachments: Array<{ name: string; textChars?: number }> } } }).data;
    expect(event.message.attachments).toHaveLength(1);
    expect(event.message.attachments[0].name).toBe('retry.txt');
    expect(event.message.attachments[0].textChars).toBe(8);
    expect(stash.has('tok_real_2')).toBe(false);
    expect(stash.take).toHaveBeenCalledTimes(1);
    expect(stash.take).toHaveBeenCalledWith(['tok_real_2']);

    // Exactly one message exists for the requestId after the retry.
    const client = service.serviceClient()!;
    const page = (await client.request('/v1/channels/general/messages?limit=50')) as { items: Array<{ id: string }> };
    expect(page.items.filter((m) => m.id === event.message.id)).toHaveLength(1);
  }, 30000);
});

it.skipIf(!hasExe)('reports loss of the isolated service without a main-process shutdown', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tellurion-s430-'));
  const main = await import('../../src/main/service');
  try {
    fake.dirs.userData = dir;
    fake.dirs.appPath = appDir;
    main.registerServiceIpc(() => win as never, {} as never);
    await main.startService();
    const status = () => fake.handlers.get('svc:status')!(win);
    expect(status()).toMatchObject({ state: 'ready' });
    const client = main.serviceClient()!;
    const add = async (title: string) => (await client.request('/v1/channels/general/tasks', 'POST', {
      requestId: 's432-' + title, title, description: null, blockedBy: null, ownerId: null,
    })).entityId;
    const first = await add('first');
    const second = await add('second');
    const board = async () => (await main.serviceClient()!.request('/v1/channels/general/collaboration')).board;
    const stamp = (await board()).find(row => row.id === second)!.updatedAt!;
    await client.request(`/v1/tasks/${second}/reorder`, 'POST', {
      requestId: 's432-order', expectedUpdatedAt: stamp, beforeId: first,
    });
    await client.stop();
    await vi.waitFor(() => expect(status()).toMatchObject({ state: 'reconnecting', attempt: 1 }));
    expect(main.serviceClient()).toBeNull();
    expect(await fake.handlers.get('svc:reconnect')!({})).toBe(false);
    await vi.waitFor(() => expect(status()).toEqual({ state: 'ready' }), { timeout: 6000 });
    expect(await main.serviceClient()!.request('/v1/channels')).toHaveProperty('items');
    const restored = await board();
    expect(restored.filter(row => [first,second].includes(row.id)).map(row => row.id)).toEqual([second,first]);
    await main.serviceClient()!.request(`/v1/tasks/${second}/delete`, 'POST', {
      requestId: 's432-delete', expectedUpdatedAt: restored.find(row => row.id === second)!.updatedAt!,
    });
    expect((await board()).some(row => row.id === second)).toBe(false);
    expect(win.webContents.send).toHaveBeenCalledWith('svc:status', { state: 'reconnecting', attempt: 1 });
  } finally {
    await main.stopService();
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}, 30000);

// S426: replace only the file dialog and CLI programs. The controller, upload,
// dispatch claim, prompt builder and reply all run through production code.
it.skipIf(!hasExe)('picks a PDF and delivers its labelled text to Claude and Codex through the real service', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tellurion-pdf-dispatch-'));
  const file = join(dir, 'report.PDF');
  const pdf = buildPdf([{ chinese: ['你好世界'], lines: ['PDF excerpt 426'] }]);
  writeFileSync(file, pdf);
  const stub = join(dir, 'fake.mjs');
  writeFileSync(stub, [
    "let input='';for await(const chunk of process.stdin)input+=chunk;",
    "const ok=input.includes('PDF excerpt 426') && input.includes('你好世界') && input.includes('，PDF）')",
    "  && !input.includes('%PDF-') && !input.includes('JVBERi0') && !input.includes('，文字档）');",
    "const text=ok?'pdf excerpt received':'unexpected prompt';",
    "if(process.argv.includes('exec')){",
    " console.log(JSON.stringify({type:'item.completed',item:{type:'agent_message',text}}));",
    " console.log(JSON.stringify({type:'turn.completed',usage:{input_tokens:9,output_tokens:3}}));",
    "}else console.log(JSON.stringify({result:text,usage:{input_tokens:9,output_tokens:3}}));",
  ].join('\n'));
  const realStart = local.startLocal;
  const start = vi.spyOn(local, 'startLocal').mockImplementation((exe, profile, options) =>
    realStart(exe, profile, { ...options, providers: {
      claude: { path: stub, model: 'test', effort: 'high' }, codex: { path: stub, model: 'test' },
    } }));
  const ipc = await vi.importActual<typeof import('../../src/main/attachments/attachmentIpc')>('../../src/main/attachments/attachmentIpc');
  const controller = ipc.registerAttachmentIpc(() => win as never, {
    dialog: { showOpenDialog: async (_, options) => {
      expect(options.filters[0].extensions).toContain('pdf');
      return { canceled: false, filePaths: [file] };
    } },
  });
  try {
    fake.dirs.userData = dir;
    fake.dirs.appPath = appDir;
    fake.state.controller = controller;
    const main = await import('../../src/main/service');
    main.registerServiceIpc(() => win as never, {} as never);
    await main.startService();
    const pick = await fake.handlers.get('attachment:pick')!(win) as {ok:boolean;data:{token:string}[]};
    expect(pick).toMatchObject({ok:true,data:[{kind:'pdf'}]});
    const res = await send('general', 'pdf-426', 'Check this', null, ['claude','codex'], null, [pick.data[0].token]);
    expect(res).toMatchObject({ok:true,data:{message:{attachments:[{mime:'application/pdf',name:'report.PDF'}]}}});
    const client = main.serviceClient()!;
    const id = (res as {data:{message:{attachments:{id:string}[]}}}).data.message.attachments[0].id;
    expect(Buffer.from(await client.attachmentContent(id))).toEqual(Buffer.from(pdf));
    await vi.waitFor(async () => {
      const page = await client.request('/v1/channels/general/messages?limit=50') as {items:{authorId:string;text:string}[]};
      for (const authorId of ['claude','codex']) {
        expect(page.items).toContainEqual(expect.objectContaining({authorId,text:'pdf excerpt received'}));
      }
    }, {timeout:12000,interval:150});
  } finally {
    await (await import('../../src/main/service')).stopService();
    controller.dispose();
    fake.state.controller = null;
    start.mockRestore();
    rmSync(dir, {recursive:true,force:true,maxRetries:5,retryDelay:100});
  }
}, 30000);
