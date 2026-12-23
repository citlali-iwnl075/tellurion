// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest';

const fake = vi.hoisted(() => ({
  exposed: null as unknown,
  invoke: vi.fn(),
  getPathForFile: vi.fn(),
}));

vi.mock('electron', () => ({
  contextBridge: {
    exposeInMainWorld: (_name: string, api: unknown): void => {
      fake.exposed = api;
    },
  },
  ipcRenderer: { invoke: fake.invoke, on: vi.fn(), removeListener: vi.fn() },
  webUtils: { getPathForFile: fake.getPathForFile },
}));

import '../../src/preload/index';

interface AttachmentsBridge {
  pick: (...args: unknown[]) => Promise<unknown>;
  addFile: (...args: unknown[]) => Promise<unknown>;
  discard: (...args: unknown[]) => Promise<unknown>;
  image: (...args: unknown[]) => Promise<unknown>;
  video: (...args: unknown[]) => Promise<unknown>;
  preview: (...args: unknown[]) => Promise<unknown>;
  previewOffice: (...args: unknown[]) => Promise<unknown>;
  tableImageSave: (...args: unknown[]) => Promise<unknown>;
  saveCopy: (...args: unknown[]) => Promise<unknown>;
  tableImageCopy: (...args: unknown[]) => Promise<unknown>;
}

const bridge = (): AttachmentsBridge => {
  const tellurion = fake.exposed as { attachments?: AttachmentsBridge } | null;
  expect(tellurion?.attachments, 'attachments bridge').toBeDefined();
  return tellurion!.attachments!;
};

beforeEach(() => {
  fake.invoke.mockReset();
  fake.invoke.mockResolvedValue({ ok: true, data: null });
  fake.getPathForFile.mockReset();
});

describe('preload window.tellurion.attachments', () => {
  it('exposes pick, addFile, discard, image, video, preview, previewOffice, saveCopy and tableImageSave/tableImageCopy only (no raw path or raw content method)', () => {
    expect(Object.keys(bridge()).sort()).toEqual([
      'addFile',
      'discard',
      'image',
      'keep',
      'pick',
      'preview',
      'previewOffice',
      'saveCopy',
      'tableImageCopy',
      'tableImageSave',
      'video',
    ]);
  });

  it('pick takes no arguments; extra arguments never reach main', async () => {
    await bridge().pick();
    expect(fake.invoke).toHaveBeenCalledWith('attachment:pick');
    fake.invoke.mockClear();
    await expect(bridge().pick('C:/evil')).resolves.toEqual({ ok: false, code: 'INVALID' });
    expect(fake.invoke).not.toHaveBeenCalled();
  });

  it('saveCopy accepts only one attachment ID and never a destination path', async () => {
    await bridge().saveCopy('att-1');
    expect(fake.invoke).toHaveBeenCalledWith('svc:saveAttachmentCopy', 'att-1');
    fake.invoke.mockClear();
    await expect(bridge().saveCopy('att-1','C:/test.pdf')).resolves.toEqual({ ok: false, code:'INVALID' });
    expect(fake.invoke).not.toHaveBeenCalled();
  });

  it('discard forwards exactly one token', async () => {
    await bridge().discard('tok_1');
    expect(fake.invoke).toHaveBeenCalledWith('attachment:discard', 'tok_1');
    fake.invoke.mockClear();
    await expect(bridge().discard()).resolves.toEqual({ ok: false, code: 'INVALID' });
    expect(fake.invoke).not.toHaveBeenCalled();
  });

  it('image forwards exactly one attachment id', async () => {
    await bridge().image('att_1');
    expect(fake.invoke).toHaveBeenCalledWith('attachment:image', 'att_1');
    fake.invoke.mockClear();
    await expect(bridge().image()).resolves.toEqual({ ok: false, code: 'INVALID' });
    await expect(bridge().image('att_1', 'att_2')).resolves.toEqual({ ok: false, code: 'INVALID' });
    expect(fake.invoke).not.toHaveBeenCalled();
  });

  it('video forwards exactly one attachment id', async () => {
    await bridge().video('att_1');
    expect(fake.invoke).toHaveBeenCalledWith('attachment:video', 'att_1');
    fake.invoke.mockClear();
    await expect(bridge().video()).resolves.toEqual({ ok: false, code: 'INVALID' });
    await expect(bridge().video('att_1', 'att_2')).resolves.toEqual({ ok: false, code: 'INVALID' });
    expect(fake.invoke).not.toHaveBeenCalled();
  });

  it('preview forwards exactly one { id, ext } request', async () => {
    await bridge().preview({ id: 'att_1', ext: 'html' });
    expect(fake.invoke).toHaveBeenCalledWith('attachment:preview', { id: 'att_1', ext: 'html' });
    fake.invoke.mockClear();
    await expect(bridge().preview()).resolves.toEqual({ ok: false, code: 'INVALID' });
    await expect(bridge().preview('att_1', 'html')).resolves.toEqual({ ok: false, code: 'INVALID' });
    expect(fake.invoke).not.toHaveBeenCalled();
  });

  it('previewOffice forwards exactly one { id, ext } request', async () => {
    await bridge().previewOffice({ id: 'att_1', ext: 'docx' });
    expect(fake.invoke).toHaveBeenCalledWith('attachment:previewOffice', { id: 'att_1', ext: 'docx' });
    fake.invoke.mockClear();
    await expect(bridge().previewOffice()).resolves.toEqual({ ok: false, code: 'INVALID' });
    await expect(bridge().previewOffice('att_1', 'docx')).resolves.toEqual({ ok: false, code: 'INVALID' });
    expect(fake.invoke).not.toHaveBeenCalled();
  });

  it('tableImageSave forwards exactly one table-image request', async () => {
    const request = { fileName: '报表.xlsx', sheetName: '总表', rows: [['月份', '金额'], ['一月', '10']], note: '' };
    await bridge().tableImageSave(request);
    expect(fake.invoke).toHaveBeenCalledWith('attachment:tableImageSave', request);
    fake.invoke.mockClear();
    await expect(bridge().tableImageSave()).resolves.toEqual({ ok: false, code: 'INVALID' });
    await expect(bridge().tableImageSave(request, request)).resolves.toEqual({ ok: false, code: 'INVALID' });
    expect(fake.invoke).not.toHaveBeenCalled();
  });

  it('tableImageCopy forwards exactly one table-image request', async () => {
    const request = { fileName: '报表.xlsx', sheetName: '总表', rows: [['月份', '金额'], ['一月', '10']], note: '只包含前 2 行' };
    await bridge().tableImageCopy(request);
    expect(fake.invoke).toHaveBeenCalledWith('attachment:tableImageCopy', request);
    fake.invoke.mockClear();
    await expect(bridge().tableImageCopy()).resolves.toEqual({ ok: false, code: 'INVALID' });
    await expect(bridge().tableImageCopy(request, request)).resolves.toEqual({ ok: false, code: 'INVALID' });
    expect(fake.invoke).not.toHaveBeenCalled();
  });

  it('addFile resolves the real path through webUtils and forwards only that', async () => {
    const file = { name: 'notes.md' };
    fake.getPathForFile.mockReturnValue('D:\\docs\\notes.md');
    await bridge().addFile(file);
    expect(fake.getPathForFile).toHaveBeenCalledWith(file);
    expect(fake.invoke).toHaveBeenCalledWith('attachment:addPath', 'D:\\docs\\notes.md');
  });

  it('addFile with a plain string never becomes a path (webUtils rejects it)', async () => {
    fake.getPathForFile.mockImplementation(() => {
      throw new TypeError('not a File');
    });
    await expect(bridge().addFile('C:\\Windows\\System32\\config\\SAM')).resolves.toEqual({ ok: false, code: 'INVALID' });
    expect(fake.invoke).not.toHaveBeenCalled();
  });

  it('addFile answers INVALID for in-memory files without a path, and for wrong arity', async () => {
    fake.getPathForFile.mockReturnValue('');
    await expect(bridge().addFile({ name: 'paste.png' })).resolves.toEqual({ ok: false, code: 'INVALID' });
    await expect(bridge().addFile()).resolves.toEqual({ ok: false, code: 'INVALID' });
    await expect(bridge().addFile({}, {})).resolves.toEqual({ ok: false, code: 'INVALID' });
    expect(fake.invoke).not.toHaveBeenCalled();
  });

  it('addFile sends bytes for an in-memory clipboard image (S348, no path on disk)', async () => {
    fake.getPathForFile.mockReturnValue('');
    const bytes = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
    const file = { name: 'image.png', type: 'image/png', size: bytes.byteLength, arrayBuffer: async () => bytes.buffer };
    fake.invoke.mockResolvedValueOnce({ ok: true, data: { token: 't1' } });
    await expect(bridge().addFile(file)).resolves.toEqual({ ok: true, data: { token: 't1' } });
    expect(fake.invoke).toHaveBeenCalledWith('attachment:addBytes', { name: 'image.png', bytes });
  });

  it('addFile derives an image name when the clipboard File name has no usable extension', async () => {
    fake.getPathForFile.mockReturnValue('');
    const bytes = new Uint8Array([1, 2, 3, 4]);
    const file = { name: 'blob', type: 'image/jpeg', size: 4, arrayBuffer: async () => bytes.buffer };
    await bridge().addFile(file);
    expect(fake.invoke).toHaveBeenCalledWith('attachment:addBytes', { name: 'pasted-image.jpg', bytes });
  });

  it('addFile strips directory parts and control characters from clipboard image names', async () => {
    fake.getPathForFile.mockReturnValue('');
    const bytes = new Uint8Array([9]);
    const file = { name: '..\\..\\evil\u0001.png', type: 'image/png', size: 1, arrayBuffer: async () => bytes.buffer };
    await bridge().addFile(file);
    expect(fake.invoke).toHaveBeenCalledWith('attachment:addBytes', { name: 'evil.png', bytes });
  });

  it('addFile answers INVALID / TOO_LARGE without IPC for in-memory non-images, empty or oversized images', async () => {
    fake.getPathForFile.mockReturnValue('');
    const one = new Uint8Array([1]).buffer;
    await expect(
      bridge().addFile({ name: 'notes.txt', type: 'text/plain', size: 1, arrayBuffer: async () => one })
    ).resolves.toEqual({ ok: false, code: 'INVALID' });
    await expect(
      bridge().addFile({ name: 'e.png', type: 'image/png', size: 0, arrayBuffer: async () => new ArrayBuffer(0) })
    ).resolves.toEqual({ ok: false, code: 'INVALID' });
    await expect(
      bridge().addFile({ name: 'big.png', type: 'image/png', size: 20 * 1024 * 1024 + 1, arrayBuffer: async () => one })
    ).resolves.toEqual({ ok: false, code: 'TOO_LARGE' });
    expect(fake.invoke).not.toHaveBeenCalled();
  });

  it('addFile answers UNREADABLE when the in-memory File cannot be read', async () => {
    fake.getPathForFile.mockReturnValue('');
    const file = {
      name: 'image.png',
      type: 'image/png',
      size: 4,
      arrayBuffer: async () => {
        throw new Error('gone');
      },
    };
    await expect(bridge().addFile(file)).resolves.toEqual({ ok: false, code: 'UNREADABLE' });
    expect(fake.invoke).not.toHaveBeenCalled();
  });
});

interface ServiceBridge {
  send: (...args: unknown[]) => Promise<unknown>;
}

const service = (): ServiceBridge => {
  const tellurion = fake.exposed as { service?: ServiceBridge } | null;
  expect(tellurion?.service, 'service bridge').toBeDefined();
  return tellurion!.service!;
};

describe('preload window.tellurion.service.send attachmentTokens', () => {
  it('always forwards seven arguments, defaulting the optional ones to null', async () => {
    await service().send('ch_1', 'req_1', 'hi', null);
    expect(fake.invoke).toHaveBeenCalledWith('svc:send', 'ch_1', 'req_1', 'hi', null, null, null, null);
  });

  it('forwards recipientIds, replyToId and attachmentTokens when present', async () => {
    await service().send('ch_1', 'req_1', 'hi', 3, ['p1'], 'm1', ['tok_a', 'tok_b']);
    expect(fake.invoke).toHaveBeenCalledWith('svc:send', 'ch_1', 'req_1', 'hi', 3, ['p1'], 'm1', ['tok_a', 'tok_b']);
  });

  it('null attachmentTokens is forwarded as null (plain message)', async () => {
    await service().send('ch_1', 'req_1', 'hi', 3, null, null, null);
    expect(fake.invoke).toHaveBeenCalledWith('svc:send', 'ch_1', 'req_1', 'hi', 3, null, null, null);
  });
});
