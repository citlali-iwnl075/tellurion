// S169 (#109): 表格出图 — shared request parser / pure HTML builder / default file name,
// plus the main-process IPC controller (`src/main/attachments/tableImage.ts`) with a fake
// hidden window and fake dialogs, all offline.
import { describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({
  app: { getPath: vi.fn(() => 'D:\\pics') },
  BrowserWindow: class {},
  clipboard: { writeImage: vi.fn() },
  dialog: { showSaveDialog: vi.fn() },
  ipcMain: { handle: vi.fn(), removeHandler: vi.fn() },
  nativeImage: { createFromBuffer: vi.fn(() => ({ isEmpty: () => false })) },
  screen: { getPrimaryDisplay: vi.fn(() => ({ scaleFactor: 1 })) },
}));

import {
  TABLE_IMAGE_CAPTURE_TIMEOUT_MS,
  TABLE_IMAGE_SETTLE_MS,
  registerTableImageIpc,
  type TableImageEnv,
  type TableImageImage,
  type TableImageWindow,
} from '../src/main/attachments/tableImage';
import {
  TABLE_IMAGE_COPY_CHANNEL,
  TABLE_IMAGE_DISPLAY_CELL_CHARS,
  TABLE_IMAGE_MAX_CELL_CHARS,
  TABLE_IMAGE_MAX_COLS,
  TABLE_IMAGE_MAX_DEFAULT_NAME,
  TABLE_IMAGE_MAX_FILE_NAME,
  TABLE_IMAGE_MAX_HEIGHT,
  TABLE_IMAGE_MAX_NOTE,
  TABLE_IMAGE_MAX_ROWS,
  TABLE_IMAGE_MAX_SHEET_NAME,
  TABLE_IMAGE_MAX_TOTAL_CHARS,
  TABLE_IMAGE_SAVE_CHANNEL,
  TABLE_IMAGE_SCALE,
  TABLE_IMAGE_WIDTH,
  buildTableImageHtml,
  parseTableImageRequest,
  tableImageDefaultName,
  type TableImageRequest,
} from '../src/shared/attachments/tableImage';

const sample: TableImageRequest = {
  fileName: '预算表.xlsx',
  sheetName: '总表',
  rows: [
    ['科目', '预算', '备注'],
    ['人力', '320000', '含"引号"与<label>'],
    ['设备', '560000', ''],
  ],
  note: '',
};

function makeRows(count: number, cols = 2): string[][] {
  return [
    Array.from({ length: cols }, (_, i) => `列${i + 1}`),
    ...Array.from({ length: count - 1 }, (_, r) => Array.from({ length: cols }, (_, c) => `r${r + 1}c${c}`)),
  ];
}

const LONE_SURROGATE = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/;

// ------------------------------------------------------------------ parseTableImageRequest

describe('S169 table image — parseTableImageRequest', () => {
  it('accepts a normal request and returns the same fields', () => {
    const parsed = parseTableImageRequest(sample);
    expect(parsed).toEqual({ ok: true, request: sample });
    expect(parseTableImageRequest({ ...sample, note: '图片只包含前 2 行' }).ok).toBe(true);
  });

  it('rejects wrong shapes as INVALID', () => {
    const bad: unknown[] = [
      null,
      undefined,
      'x',
      42,
      [],
      {},
      { ...sample, fileName: '' },
      { ...sample, fileName: 7 },
      { ...sample, fileName: 'x'.repeat(TABLE_IMAGE_MAX_FILE_NAME + 1) },
      { ...sample, sheetName: 7 },
      { ...sample, sheetName: 'x'.repeat(TABLE_IMAGE_MAX_SHEET_NAME + 1) },
      { ...sample, note: 7 },
      { ...sample, note: 'x'.repeat(TABLE_IMAGE_MAX_NOTE + 1) },
      { ...sample, rows: 'nope' },
      { ...sample, rows: [] },
      { ...sample, rows: [[]] },
      { ...sample, rows: [['a'], 'nope'] },
      { ...sample, rows: [['a', 7]] },
      { ...sample, rows: [['a', null]] },
    ];
    for (const raw of bad) {
      expect(parseTableImageRequest(raw)).toEqual({ ok: false, code: 'INVALID' });
    }
  });

  it('rejects oversized tables as TOO_LARGE', () => {
    const cases: unknown[] = [
      { ...sample, rows: makeRows(TABLE_IMAGE_MAX_ROWS + 1) },
      { ...sample, rows: [Array.from({ length: TABLE_IMAGE_MAX_COLS + 1 }, () => 'a')] },
      { ...sample, rows: [['a'.repeat(TABLE_IMAGE_MAX_CELL_CHARS + 1)]] },
      { ...sample, rows: makeRows(4, 40).map((row) => row.map(() => 'a'.repeat(400))) },
    ];
    for (const raw of cases) {
      expect(parseTableImageRequest(raw)).toEqual({ ok: false, code: 'TOO_LARGE' });
    }
  });

  it('accepts the exact limits on the boundary', () => {
    // 200 rows, 40 cols, 400-char cells, 200-char names/note, exactly 40,000 chars in total
    const full = 'a'.repeat(TABLE_IMAGE_MAX_CELL_CHARS);
    const rows: string[][] = [
      Array.from({ length: TABLE_IMAGE_MAX_COLS }, () => full), // 16,000
      Array.from({ length: TABLE_IMAGE_MAX_COLS }, () => full), // 16,000
      Array.from({ length: 20 }, () => full), // 8,000 → 40,000 total
    ];
    const raw = {
      fileName: 'f'.repeat(TABLE_IMAGE_MAX_FILE_NAME),
      sheetName: 's'.repeat(TABLE_IMAGE_MAX_SHEET_NAME),
      rows,
      note: 'n'.repeat(TABLE_IMAGE_MAX_NOTE),
    };
    expect(TABLE_IMAGE_MAX_TOTAL_CHARS).toBe(40_000);
    expect(parseTableImageRequest(raw).ok).toBe(true);
    expect(parseTableImageRequest({ ...raw, rows: [...rows, ['a']] })).toEqual({ ok: false, code: 'TOO_LARGE' });
    const maxRows = makeRows(TABLE_IMAGE_MAX_ROWS);
    expect(parseTableImageRequest({ ...sample, rows: maxRows }).ok).toBe(true);
  });
});

// ------------------------------------------------------------------ tableImageDefaultName

describe('S169 table image — tableImageDefaultName', () => {
  it('joins the file base name and the sheet name with a .png extension', () => {
    expect(tableImageDefaultName('预算表.xlsx', '总表')).toBe('预算表 - 总表.png');
    expect(tableImageDefaultName('预算表.xlsx', '预算表')).toBe('预算表.png');
    expect(tableImageDefaultName('预算表.xlsx', '')).toBe('预算表.png');
    expect(tableImageDefaultName('预算表', '总表')).toBe('预算表 - 总表.png');
    expect(tableImageDefaultName('xlsx', '')).toBe('xlsx.png');
  });

  it('keeps only the last path segment and strips only the final extension', () => {
    expect(tableImageDefaultName('C:\\tmp\\季度报表.final.xlsx', '总表')).toBe('季度报表.final - 总表.png');
    expect(tableImageDefaultName('/home/me/预算表.xlsx', '')).toBe('预算表.png');
  });

  it('replaces characters Windows does not allow and trims trailing dots/spaces', () => {
    expect(tableImageDefaultName('a/b:c?.xlsx', '总/表')).toBe('b_c_ - 总_表.png');
    expect(tableImageDefaultName('报表 .xlsx', '总表 ')).toBe('报表 - 总表.png');
    expect(tableImageDefaultName('...', '')).toBe('table.png');
    expect(tableImageDefaultName('   ', '   ')).toBe('table.png');
  });

  it('clips long names without splitting a surrogate pair', () => {
    const long = '略'.repeat(120);
    const name = tableImageDefaultName(`${long}.xlsx`, '');
    expect(name.endsWith('.png')).toBe(true);
    expect(name.length).toBe(TABLE_IMAGE_MAX_DEFAULT_NAME + 4);
    const withSheet = tableImageDefaultName('预算表.xlsx', '😀'.repeat(120));
    expect(withSheet.endsWith('.png')).toBe(true);
    expect(LONE_SURROGATE.test(withSheet)).toBe(false);
    expect(withSheet.length).toBeLessThanOrEqual(TABLE_IMAGE_MAX_DEFAULT_NAME + 4);
  });
});

// ------------------------------------------------------------------ buildTableImageHtml

describe('S169 table image — buildTableImageHtml', () => {
  it('renders the sheet title, file subtitle, header cells and body cells', () => {
    const html = buildTableImageHtml(sample);
    expect(html.startsWith('<!doctype html>')).toBe(true);
    expect(html).toContain('<h1 class="title">总表</h1>');
    expect(html).toContain('<p class="sub">预算表.xlsx</p>');
    expect(html).toContain('<thead><tr><th>科目</th><th>预算</th><th>备注</th></tr></thead>');
    expect(html).toContain('<tbody><tr><td>人力</td><td>320000</td><td>含&quot;引号&quot;与&lt;label&gt;</td></tr>');
    expect(html).toContain('<tr><td>设备</td><td>560000</td><td></td></tr></tbody>');
    expect(html).toContain(`width:${TABLE_IMAGE_WIDTH}px`);
    expect(html).toContain('data-table-image="1"');
  });

  it('is self-contained: no scripts, no external resources, no event handlers', () => {
    const html = buildTableImageHtml({ ...sample, note: '附注' });
    expect(html).not.toContain('<script');
    expect(html).not.toContain('http://');
    expect(html).not.toContain('https://');
    expect(html).not.toContain('src=');
    expect(html).not.toContain('href=');
    expect(html).not.toMatch(/\son[a-z]+=/i);
    expect(html).toContain('<p class="note">附注</p>');
    expect(html).not.toContain('class="note"'.repeat(2));
  });

  it('falls back to the file name as the title when the sheet name is empty', () => {
    const html = buildTableImageHtml({ ...sample, sheetName: '  ' });
    expect(html).toContain('<h1 class="title">预算表.xlsx</h1>');
    expect(html).not.toContain('class="sub"');
    const same = buildTableImageHtml({ ...sample, sheetName: '预算表.xlsx' });
    expect(same).not.toContain('class="sub"');
  });

  it('escapes title, subtitle, cells and note; cells stay plain text', () => {
    const html = buildTableImageHtml({
      fileName: '<img src=x onerror=1>.xlsx',
      sheetName: 'A & "B" <i>',
      rows: [['<script>alert(1)</script>', "it's & <b>"]],
      note: '<b>note</b> & "q"',
    });
    expect(html).not.toContain('<script>');
    expect(html).not.toContain('<img');
    expect(html).not.toContain('<i>');
    expect(html).not.toContain('<b>note');
    expect(html).toContain('A &amp; &quot;B&quot; &lt;i&gt;');
    expect(html).toContain('&lt;img src=x onerror=1&gt;.xlsx');
    expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
    expect(html).toContain('it&#39;s &amp; &lt;b&gt;');
    expect(html).toContain('&lt;b&gt;note&lt;/b&gt; &amp; &quot;q&quot;');
  });

  it('collapses newlines / tabs / repeated spaces inside a cell and trims it', () => {
    const html = buildTableImageHtml({
      ...sample,
      rows: [['a\n\nb\tc   d', '  padded  ', ' \n ']],
    });
    // the whitespace-only third column is entirely empty → trimmed off the right side
    expect(html).toContain('<thead><tr><th>a b c d</th><th>padded</th></tr></thead>');
  });

  it('clips a long cell at 60 code points with an ellipsis, never splitting a surrogate pair', () => {
    expect(TABLE_IMAGE_DISPLAY_CELL_CHARS).toBe(60);
    const exact = buildTableImageHtml({ ...sample, rows: [['字'.repeat(60)]] });
    expect(exact).toContain(`<th>${'字'.repeat(60)}</th>`);
    expect(exact).not.toContain('…');
    const over = buildTableImageHtml({ ...sample, rows: [['字'.repeat(61)]] });
    expect(over).toContain(`<th>${'字'.repeat(60)}…</th>`);
    const emoji = buildTableImageHtml({ ...sample, rows: [['😀'.repeat(61)]] });
    expect(emoji).toContain(`<th>${'😀'.repeat(60)}…</th>`);
    expect(LONE_SURROGATE.test(emoji)).toBe(false);
  });

  it('pads ragged rows to the widest row and trims trailing columns that are entirely empty', () => {
    const ragged = buildTableImageHtml({
      ...sample,
      rows: [
        ['甲'],
        ['乙', '丙'],
      ],
    });
    expect(ragged).toContain('<thead><tr><th>甲</th><th></th></tr></thead>');
    expect(ragged).toContain('<tbody><tr><td>乙</td><td>丙</td></tr></tbody>');

    const trailing = buildTableImageHtml({
      ...sample,
      rows: [
        ['甲', '乙', '', '  '],
        ['1', '2', '', ' '],
      ],
    });
    expect(trailing).toContain('<thead><tr><th>甲</th><th>乙</th></tr></thead>');
    expect(trailing).toContain('<tbody><tr><td>1</td><td>2</td></tr></tbody>');
  });

  it('keeps at least one column for an all-empty table', () => {
    const empty = buildTableImageHtml({ ...sample, rows: [['', ''], ['', '']] });
    expect(empty).toContain('<thead><tr><th></th><th></th></tr></thead>');
    const one = buildTableImageHtml({ ...sample, rows: [['']] });
    expect(one).toContain('<thead><tr><th></th></tr></thead>');
    expect(one).toContain('<tbody></tbody>');
  });

  it('shows a header-only sheet with an empty tbody', () => {
    const html = buildTableImageHtml({ ...sample, rows: [['甲', '乙']] });
    expect(html).toContain('<thead><tr><th>甲</th><th>乙</th></tr></thead><tbody></tbody>');
    expect((html.match(/<tr>/g) ?? []).length).toBe(1);
  });

  it('omits the note when it is empty or whitespace only, and escapes it otherwise', () => {
    expect(buildTableImageHtml({ ...sample, note: '   ' })).not.toContain('class="note"');
    expect(buildTableImageHtml({ ...sample, note: '图片只包含前 2 行' })).toContain(
      '<p class="note">图片只包含前 2 行</p>',
    );
  });

  it('never draws more than 200 rows or 40 columns even when handed more', () => {
    const rows: string[][] = [
      Array.from({ length: TABLE_IMAGE_MAX_COLS + 5 }, (_, i) => `h${i}`),
      ...Array.from({ length: TABLE_IMAGE_MAX_ROWS + 30 }, (_, r) =>
        Array.from({ length: TABLE_IMAGE_MAX_COLS + 5 }, (_, c) => `r${r}c${c}`),
      ),
    ];
    const html = buildTableImageHtml({ ...sample, rows });
    expect((html.match(/<tr>/g) ?? []).length).toBe(TABLE_IMAGE_MAX_ROWS);
    expect((html.match(/<th>/g) ?? []).length).toBe(TABLE_IMAGE_MAX_COLS);
    const body = html.slice(html.indexOf('<tbody>'));
    expect((body.match(/<td>/g) ?? []).length).toBe((TABLE_IMAGE_MAX_ROWS - 1) * TABLE_IMAGE_MAX_COLS);
  });

  it('is deterministic: the same request always produces the same HTML', () => {
    expect(buildTableImageHtml(sample)).toBe(buildTableImageHtml({ ...sample, rows: sample.rows.map((r) => [...r]) }));
  });
});

// ------------------------------------------------------------------ main-process IPC controller

class FakeWin implements TableImageWindow {
  listeners = new Map<string, Array<(...args: unknown[]) => void>>();
  zoom: number | null = null;
  size: { width: number; height: number } | null = null;
  destroyed = false;
  webContents = {
    setWindowOpenHandler: vi.fn((_handler: () => { action: 'deny' }) => {}),
    on: vi.fn((_event: string, _listener: (e: { preventDefault(): void }) => void) => {}),
    once: (event: string, fn: (...args: unknown[]) => void) => {
      const list = this.listeners.get(event) ?? [];
      list.push(fn);
      this.listeners.set(event, list);
      return this.webContents;
    },
    setZoomFactor: (factor: number) => {
      this.zoom = factor;
    },
    executeJavaScript: async () => {
      throw new Error('env.measureHeight is used instead');
    },
    capturePage: async (): Promise<TableImageImage> => {
      throw new Error('env.capture is used instead');
    },
  };
  setContentSize(width: number, height: number) {
    this.size = { width, height };
  }
  destroy() {
    this.destroyed = true;
  }
  isDestroyed() {
    return this.destroyed;
  }
  emit(event: string, ...args: unknown[]) {
    for (const fn of this.listeners.get(event) ?? []) fn(...args);
  }
}

type Handler = (event: { sender: unknown }, ...args: unknown[]) => unknown;

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function setup(envOverrides: Partial<TableImageEnv> = {}, extra: { captureTimeoutMs?: number } = {}) {
  const handlers = new Map<string, Handler>();
  const registrar = {
    handle: (channel: string, listener: Handler) => {
      handlers.set(channel, listener);
    },
    removeHandler: (channel: string) => {
      handlers.delete(channel);
    },
  };
  const main = { name: 'main-window' };
  const windows: FakeWin[] = [];
  const calls = {
    loadHtml: vi.fn(async (_win: TableImageWindow, _html: string) => {}),
    measureHeight: vi.fn(async (_win: TableImageWindow): Promise<unknown> => 500),
    capture: vi.fn(async (win: TableImageWindow): Promise<TableImageImage> => {
      const size = (win as FakeWin).size;
      return {
        isEmpty: () => false,
        toPNG: () => Buffer.from(`PNG:${size ? `${size.width}x${size.height}` : 'unset'}`),
      };
    }),
    showSaveDialog: vi.fn(async (_win: unknown, _options: { defaultPath: string }) => ({
      canceled: false,
      filePath: 'D:\\out\\table.png',
    })),
    writeFile: vi.fn(async (_path: string, _data: Buffer) => {}),
    writeImage: vi.fn((_png: Buffer) => {}),
    picturesDir: vi.fn((): string | null => 'D:\\pics'),
    sleep: vi.fn(async (_ms: number) => {}),
    displayScale: vi.fn(() => 1),
    createWindow: vi.fn(() => {
      const win = new FakeWin();
      windows.push(win);
      return win;
    }),
  };
  const env: Partial<TableImageEnv> = {
    createWindow: () => calls.createWindow() as unknown as TableImageWindow,
    loadHtml: calls.loadHtml,
    measureHeight: calls.measureHeight,
    capture: calls.capture,
    showSaveDialog: calls.showSaveDialog as unknown as TableImageEnv['showSaveDialog'],
    writeFile: calls.writeFile,
    writeImage: calls.writeImage,
    picturesDir: calls.picturesDir,
    sleep: calls.sleep,
    displayScale: calls.displayScale,
    ...envOverrides,
  };
  const senderIs = (event: { sender?: unknown }, win: unknown) => win !== null && event.sender === win;
  const controller = registerTableImageIpc({
    getMainWindow: () => main as never,
    env,
    senderIs: senderIs as never,
    ipcMain: registrar as never,
    captureTimeoutMs: extra.captureTimeoutMs,
  });
  const call = (channel: string, sender: unknown, ...args: unknown[]): Promise<any> => {
    const handler = handlers.get(channel);
    if (!handler) return Promise.reject(new Error(`no handler for ${channel}`));
    return Promise.resolve(handler({ sender }, ...args));
  };
  return { handlers, main, windows, calls, controller, call };
}

describe('S169 table image IPC — save', () => {
  it('asks for a path, renders the HTML in a hidden window at 2x and writes the PNG, then closes the window', async () => {
    const h = setup();
    const res = await h.call(TABLE_IMAGE_SAVE_CHANNEL, h.main, sample);
    expect(res).toEqual({ ok: true, data: null });
    expect(h.calls.showSaveDialog).toHaveBeenCalledTimes(1);
    const [winArg, dialogOptions] = h.calls.showSaveDialog.mock.calls[0] as [unknown, { defaultPath: string; filters: unknown }];
    expect(winArg).toBe(h.main);
    expect(dialogOptions.defaultPath).toBe('D:\\pics\\预算表 - 总表.png');
    expect(dialogOptions.filters).toEqual([{ name: 'PNG', extensions: ['png'] }]);

    expect(h.windows).toHaveLength(1);
    const win = h.windows[0];
    expect(win.webContents.setWindowOpenHandler.mock.calls[0][0]()).toEqual({ action: 'deny' });
    for (const event of ['will-navigate', 'will-frame-navigate', 'will-redirect']) {
      const index = win.webContents.on.mock.calls.findIndex(([name]) => name === event);
      expect(win.webContents.on.mock.invocationCallOrder[index]).toBeLessThan(h.calls.loadHtml.mock.invocationCallOrder[0]);
      const preventDefault = vi.fn();
      win.webContents.on.mock.calls[index][1]({ preventDefault });
      expect(preventDefault).toHaveBeenCalledOnce();
    }
    expect(h.calls.loadHtml).toHaveBeenCalledTimes(1);
    const html = h.calls.loadHtml.mock.calls[0][1];
    expect(html).toContain('<h1 class="title">总表</h1>');
    expect(html).toContain('<th>科目</th>');
    expect(win.zoom).toBe(TABLE_IMAGE_SCALE);
    expect(TABLE_IMAGE_SCALE).toBe(2);
    expect(win.size).toEqual({
      width: TABLE_IMAGE_WIDTH * TABLE_IMAGE_SCALE,
      height: 500 * TABLE_IMAGE_SCALE,
    });
    expect(h.calls.sleep).toHaveBeenCalledWith(TABLE_IMAGE_SETTLE_MS);
    expect(h.calls.capture).toHaveBeenCalledWith(win);
    expect(h.calls.writeFile).toHaveBeenCalledTimes(1);
    const [path, data] = h.calls.writeFile.mock.calls[0];
    expect(path).toBe('D:\\out\\table.png');
    expect(Buffer.isBuffer(data) && data.toString()).toBe('PNG:2200x1000');
    expect(h.calls.writeImage).not.toHaveBeenCalled();
    expect(win.destroyed).toBe(true);
  });

  it('falls back to the plain file name when picturesDir is unknown', async () => {
    const h = setup({ picturesDir: () => null });
    await h.call(TABLE_IMAGE_SAVE_CHANNEL, h.main, sample);
    const [, options] = h.calls.showSaveDialog.mock.calls[0] as [unknown, { defaultPath: string }];
    expect(options.defaultPath).toBe('预算表 - 总表.png');
  });

  it('cancelling the save dialog returns CANCELLED without opening a hidden window', async () => {
    const h = setup({
      showSaveDialog: async () => ({ canceled: true }),
    });
    await expect(h.call(TABLE_IMAGE_SAVE_CHANNEL, h.main, sample)).resolves.toEqual({ ok: false, code: 'CANCELLED' });
    expect(h.calls.createWindow).not.toHaveBeenCalled();
    expect(h.calls.writeFile).not.toHaveBeenCalled();
  });

  it('treats a missing filePath as CANCELLED', async () => {
    const h = setup({ showSaveDialog: async () => ({ canceled: false }) });
    await expect(h.call(TABLE_IMAGE_SAVE_CHANNEL, h.main, sample)).resolves.toEqual({ ok: false, code: 'CANCELLED' });
    expect(h.calls.createWindow).not.toHaveBeenCalled();
  });

  it('rejects invalid and oversized requests before opening any dialog or window', async () => {
    const h = setup();
    await expect(h.call(TABLE_IMAGE_SAVE_CHANNEL, h.main, { fileName: 'x' })).resolves.toEqual({
      ok: false,
      code: 'INVALID',
    });
    await expect(
      h.call(TABLE_IMAGE_SAVE_CHANNEL, h.main, { ...sample, rows: makeRows(TABLE_IMAGE_MAX_ROWS + 1) }),
    ).resolves.toEqual({ ok: false, code: 'TOO_LARGE' });
    expect(h.calls.showSaveDialog).not.toHaveBeenCalled();
    expect(h.calls.createWindow).not.toHaveBeenCalled();
  });

  it('refuses any sender other than the main window with FORBIDDEN', async () => {
    const h = setup();
    await expect(h.call(TABLE_IMAGE_SAVE_CHANNEL, { other: true }, sample)).resolves.toEqual({
      ok: false,
      code: 'FORBIDDEN',
    });
    await expect(h.call(TABLE_IMAGE_SAVE_CHANNEL, null, sample)).resolves.toEqual({ ok: false, code: 'FORBIDDEN' });
    await expect(h.call(TABLE_IMAGE_COPY_CHANNEL, { other: true }, sample)).resolves.toEqual({
      ok: false,
      code: 'FORBIDDEN',
    });
    expect(h.calls.showSaveDialog).not.toHaveBeenCalled();
    expect(h.calls.createWindow).not.toHaveBeenCalled();
  });

  it('returns FAILED when the save dialog throws, and frees the busy flag for the next call', async () => {
    let fail = true;
    const h = setup({
      showSaveDialog: async () => {
        if (fail) throw new Error('dialog broke');
        return { canceled: false, filePath: 'D:\\out\\ok.png' };
      },
    });
    await expect(h.call(TABLE_IMAGE_SAVE_CHANNEL, h.main, sample)).resolves.toEqual({ ok: false, code: 'FAILED' });
    fail = false;
    await expect(h.call(TABLE_IMAGE_SAVE_CHANNEL, h.main, sample)).resolves.toEqual({ ok: true, data: null });
  });

  it('returns FAILED when writing the PNG fails, and still destroys the hidden window', async () => {
    const h = setup({
      writeFile: async () => {
        throw new Error('disk full');
      },
    });
    await expect(h.call(TABLE_IMAGE_SAVE_CHANNEL, h.main, sample)).resolves.toEqual({ ok: false, code: 'FAILED' });
    expect(h.windows[0].destroyed).toBe(true);
  });

  it('uses the display scale to keep the PNG at 2x layout pixels', async () => {
    const h = setup({ displayScale: () => 1.5 });
    await expect(h.call(TABLE_IMAGE_COPY_CHANNEL, h.main, sample)).resolves.toEqual({ ok: true, data: null });
    const win = h.windows[0];
    expect(win.zoom).toBeCloseTo(TABLE_IMAGE_SCALE / 1.5);
    expect(win.size).toEqual({
      width: Math.round((TABLE_IMAGE_WIDTH * TABLE_IMAGE_SCALE) / 1.5),
      height: Math.round((500 * TABLE_IMAGE_SCALE) / 1.5),
    });
  });

  it('treats a non-positive or non-finite display scale as 1', async () => {
    for (const bad of [0, -2, Number.NaN, Number.POSITIVE_INFINITY]) {
      const h = setup({ displayScale: () => bad });
      await h.call(TABLE_IMAGE_COPY_CHANNEL, h.main, sample);
      expect(h.windows[0].zoom).toBe(TABLE_IMAGE_SCALE);
      expect(h.windows[0].size?.width).toBe(TABLE_IMAGE_WIDTH * TABLE_IMAGE_SCALE);
    }
  });
});

describe('S169 table image IPC — copy', () => {
  it('renders and writes the PNG to the clipboard without any dialog', async () => {
    const h = setup();
    await expect(h.call(TABLE_IMAGE_COPY_CHANNEL, h.main, sample)).resolves.toEqual({ ok: true, data: null });
    expect(h.calls.showSaveDialog).not.toHaveBeenCalled();
    expect(h.calls.writeFile).not.toHaveBeenCalled();
    expect(h.calls.writeImage).toHaveBeenCalledTimes(1);
    const png = h.calls.writeImage.mock.calls[0][0];
    expect(png.toString()).toBe('PNG:2200x1000');
    expect(h.windows[0].destroyed).toBe(true);
  });

  it('returns FAILED when writing to the clipboard throws, and still destroys the window', async () => {
    const h = setup({
      writeImage: () => {
        throw new Error('clipboard busy');
      },
    });
    await expect(h.call(TABLE_IMAGE_COPY_CHANNEL, h.main, sample)).resolves.toEqual({ ok: false, code: 'FAILED' });
    expect(h.windows[0].destroyed).toBe(true);
  });

  it('rejects invalid requests with INVALID without opening a window', async () => {
    const h = setup();
    await expect(h.call(TABLE_IMAGE_COPY_CHANNEL, h.main, null)).resolves.toEqual({ ok: false, code: 'INVALID' });
    expect(h.calls.createWindow).not.toHaveBeenCalled();
  });
});

describe('S169 table image IPC — failure paths, busy and cleanup', () => {
  it('returns FAILED and destroys the window when the HTML fails to load', async () => {
    const h = setup({
      loadHtml: async () => {
        throw new Error('data url rejected');
      },
    });
    await expect(h.call(TABLE_IMAGE_COPY_CHANNEL, h.main, sample)).resolves.toEqual({ ok: false, code: 'FAILED' });
    expect(h.calls.capture).not.toHaveBeenCalled();
    expect(h.windows[0].destroyed).toBe(true);
  });

  it('returns FAILED on did-fail-load and render-process-gone events', async () => {
    for (const event of ['did-fail-load', 'render-process-gone']) {
      const never = new Promise<void>(() => {});
      const h = setup({ loadHtml: () => never });
      const pending = h.call(TABLE_IMAGE_COPY_CHANNEL, h.main, sample);
      await vi.waitFor(() => expect(h.windows).toHaveLength(1));
      h.windows[0].emit(event, {});
      await expect(pending).resolves.toEqual({ ok: false, code: 'FAILED' });
      expect(h.windows[0].destroyed).toBe(true);
    }
  });

  it('returns FAILED when createWindow throws or returns null', async () => {
    const throws = setup({
      createWindow: () => {
        throw new Error('no display');
      },
    });
    await expect(throws.call(TABLE_IMAGE_COPY_CHANNEL, throws.main, sample)).resolves.toEqual({
      ok: false,
      code: 'FAILED',
    });
    const nil = setup({ createWindow: () => null });
    await expect(nil.call(TABLE_IMAGE_COPY_CHANNEL, nil.main, sample)).resolves.toEqual({ ok: false, code: 'FAILED' });
  });

  it('returns FAILED when the measured height is missing or nonsensical, without capturing', async () => {
    for (const bad of [0, -5, Number.NaN, 'tall', null, undefined]) {
      const h = setup({ measureHeight: async () => bad });
      await expect(h.call(TABLE_IMAGE_COPY_CHANNEL, h.main, sample)).resolves.toEqual({ ok: false, code: 'FAILED' });
      expect(h.calls.capture).not.toHaveBeenCalled();
      expect(h.windows[0].destroyed).toBe(true);
    }
  });

  it('treats a table taller than TABLE_IMAGE_MAX_HEIGHT as TOO_LARGE and never captures', async () => {
    const h = setup({ measureHeight: async () => TABLE_IMAGE_MAX_HEIGHT + 1 });
    await expect(h.call(TABLE_IMAGE_COPY_CHANNEL, h.main, sample)).resolves.toEqual({ ok: false, code: 'TOO_LARGE' });
    expect(h.calls.capture).not.toHaveBeenCalled();
    expect(h.calls.sleep).not.toHaveBeenCalled();
    expect(h.windows[0].destroyed).toBe(true);
  });

  it('allows exactly TABLE_IMAGE_MAX_HEIGHT, and reports TOO_LARGE through save as well', async () => {
    const ok = setup({ measureHeight: async () => TABLE_IMAGE_MAX_HEIGHT });
    await expect(ok.call(TABLE_IMAGE_COPY_CHANNEL, ok.main, sample)).resolves.toEqual({ ok: true, data: null });
    const too = setup({ measureHeight: async () => TABLE_IMAGE_MAX_HEIGHT + 1 });
    await expect(too.call(TABLE_IMAGE_SAVE_CHANNEL, too.main, sample)).resolves.toEqual({ ok: false, code: 'TOO_LARGE' });
    expect(too.calls.writeFile).not.toHaveBeenCalled();
    expect(too.windows[0].destroyed).toBe(true);
  });

  it('returns FAILED for an empty capture or an empty PNG, then frees itself for the next call', async () => {
    const empty = setup({
      capture: async () => ({ isEmpty: () => true, toPNG: () => Buffer.from('x') }),
    });
    await expect(empty.call(TABLE_IMAGE_COPY_CHANNEL, empty.main, sample)).resolves.toEqual({ ok: false, code: 'FAILED' });
    expect(empty.calls.writeImage).not.toHaveBeenCalled();
    expect(empty.windows[0].destroyed).toBe(true);

    const zero = setup({
      capture: async () => ({ isEmpty: () => false, toPNG: () => Buffer.alloc(0) }),
    });
    await expect(zero.call(TABLE_IMAGE_COPY_CHANNEL, zero.main, sample)).resolves.toEqual({ ok: false, code: 'FAILED' });
    expect(zero.windows[0].destroyed).toBe(true);

    // the failure did not leave the busy flag stuck
    await expect(empty.call(TABLE_IMAGE_COPY_CHANNEL, empty.main, sample)).resolves.toEqual({ ok: false, code: 'FAILED' });
    expect(empty.calls.createWindow).toHaveBeenCalledTimes(2);
  });

  it('returns FAILED when capturePage rejects, and destroys the hidden window', async () => {
    const h = setup({
      capture: async () => {
        throw new Error('capture failed');
      },
    });
    await expect(h.call(TABLE_IMAGE_COPY_CHANNEL, h.main, sample)).resolves.toEqual({ ok: false, code: 'FAILED' });
    expect(h.windows[0].destroyed).toBe(true);
  });

  it('crops the captured bitmap to the exact 2x layout size', async () => {
    const cropped = { isEmpty: () => false, toPNG: () => Buffer.from('cropped-ok') };
    const crop = vi.fn(() => cropped as never);
    const h = setup({
      capture: async () => ({
        isEmpty: () => false,
        toPNG: () => Buffer.from('uncropped'),
        getSize: () => ({ width: 2212, height: 1024 }),
        crop,
      }),
    });
    await expect(h.call(TABLE_IMAGE_COPY_CHANNEL, h.main, sample)).resolves.toEqual({ ok: true, data: null });
    expect(crop).toHaveBeenCalledWith({ x: 0, y: 0, width: 2200, height: 1000 });
    expect((h.calls.writeImage.mock.calls[0][0] as Buffer).toString()).toBe('cropped-ok');
  });

  it('keeps the bitmap as-is when it already matches the layout size', async () => {
    const crop = vi.fn();
    const h = setup({
      capture: async () => ({
        isEmpty: () => false,
        toPNG: () => Buffer.from('exact'),
        getSize: () => ({ width: 2200, height: 1000 }),
        crop,
      }),
    });
    await h.call(TABLE_IMAGE_COPY_CHANNEL, h.main, sample);
    expect(crop).not.toHaveBeenCalled();
    expect((h.calls.writeImage.mock.calls[0][0] as Buffer).toString()).toBe('exact');
  });

  it('answers BUSY while a capture is running (including while the save dialog is open)', async () => {
    const loadGate = deferred<void>();
    const h = setup({ loadHtml: () => loadGate.promise });
    const first = h.call(TABLE_IMAGE_COPY_CHANNEL, h.main, sample);
    await vi.waitFor(() => expect(h.windows).toHaveLength(1));
    await expect(h.call(TABLE_IMAGE_COPY_CHANNEL, h.main, sample)).resolves.toEqual({ ok: false, code: 'BUSY' });
    await expect(h.call(TABLE_IMAGE_SAVE_CHANNEL, h.main, sample)).resolves.toEqual({ ok: false, code: 'BUSY' });
    expect(h.windows).toHaveLength(1);
    expect(h.calls.showSaveDialog).not.toHaveBeenCalled();
    loadGate.resolve();
    await expect(first).resolves.toEqual({ ok: true, data: null });

    const dialogGate = deferred<{ canceled: boolean; filePath?: string }>();
    const dialogSpy = vi.fn(() => dialogGate.promise);
    const h2 = setup({ showSaveDialog: dialogSpy });
    const saving = h2.call(TABLE_IMAGE_SAVE_CHANNEL, h2.main, sample);
    await vi.waitFor(() => expect(dialogSpy).toHaveBeenCalledTimes(1));
    await expect(h2.call(TABLE_IMAGE_SAVE_CHANNEL, h2.main, sample)).resolves.toEqual({ ok: false, code: 'BUSY' });
    await expect(h2.call(TABLE_IMAGE_COPY_CHANNEL, h2.main, sample)).resolves.toEqual({ ok: false, code: 'BUSY' });
    expect(dialogSpy).toHaveBeenCalledTimes(1);
    dialogGate.resolve({ canceled: true });
    await expect(saving).resolves.toEqual({ ok: false, code: 'CANCELLED' });
    // the flag was released after the dialog closed
    await expect(h2.call(TABLE_IMAGE_COPY_CHANNEL, h2.main, sample)).resolves.toEqual({ ok: true, data: null });
  });

  it('cancel() destroys the in-flight hidden window, resolves FAILED, and lets the next request run', async () => {
    let gate = deferred<void>();
    const h = setup({ loadHtml: () => gate.promise });
    const first = h.call(TABLE_IMAGE_COPY_CHANNEL, h.main, sample);
    await vi.waitFor(() => expect(h.windows).toHaveLength(1));
    h.controller.cancel();
    await expect(first).resolves.toEqual({ ok: false, code: 'FAILED' });
    expect(h.windows[0].destroyed).toBe(true);
    gate.resolve();
    await Promise.resolve();
    await Promise.resolve();
    expect(h.calls.capture).not.toHaveBeenCalled();
    expect(h.calls.writeImage).not.toHaveBeenCalled();

    gate = deferred<void>();
    gate.resolve();
    const second = h.call(TABLE_IMAGE_COPY_CHANNEL, h.main, sample);
    await expect(second).resolves.toEqual({ ok: true, data: null });
    expect(h.windows).toHaveLength(2);
    expect(h.windows[1].destroyed).toBe(true);
  });

  it('cancel() during the settle wait drops the capture and destroys the window', async () => {
    const sleepGate = deferred<void>();
    const sleepSpy = vi.fn(() => sleepGate.promise);
    const h = setup({ sleep: sleepSpy });
    const first = h.call(TABLE_IMAGE_COPY_CHANNEL, h.main, sample);
    await vi.waitFor(() => expect(sleepSpy).toHaveBeenCalledTimes(1));
    h.controller.cancel();
    sleepGate.resolve();
    await expect(first).resolves.toEqual({ ok: false, code: 'FAILED' });
    await Promise.resolve();
    await Promise.resolve();
    expect(h.calls.capture).not.toHaveBeenCalled();
    expect(h.windows[0].destroyed).toBe(true);
  });

  it('is a no-op when cancel() is called with nothing pending', () => {
    const h = setup();
    expect(() => h.controller.cancel()).not.toThrow();
    expect(h.windows).toHaveLength(0);
  });

  it('times out a stuck hidden window, resolves FAILED, destroys the window and frees the busy flag', async () => {
    expect(TABLE_IMAGE_CAPTURE_TIMEOUT_MS).toBe(12_000);
    const never = new Promise<void>(() => {});
    const h = setup({ loadHtml: () => never }, { captureTimeoutMs: 20 });
    const res = await h.call(TABLE_IMAGE_COPY_CHANNEL, h.main, sample);
    expect(res).toEqual({ ok: false, code: 'FAILED' });
    expect(h.windows[0].destroyed).toBe(true);
    // the busy flag was released by the timeout
    await expect(h.call(TABLE_IMAGE_COPY_CHANNEL, h.main, sample)).resolves.toMatchObject({ ok: false });
    expect(h.windows).toHaveLength(2);
  });

  it('dispose() removes both IPC handlers and cancels an in-flight capture', async () => {
    const gate = deferred<void>();
    const h = setup({ loadHtml: () => gate.promise });
    expect(Array.from(h.handlers.keys()).sort()).toEqual([TABLE_IMAGE_COPY_CHANNEL, TABLE_IMAGE_SAVE_CHANNEL].sort());
    const pending = h.call(TABLE_IMAGE_COPY_CHANNEL, h.main, sample);
    await vi.waitFor(() => expect(h.windows).toHaveLength(1));
    h.controller.dispose();
    expect(h.handlers.size).toBe(0);
    await expect(pending).resolves.toEqual({ ok: false, code: 'FAILED' });
    expect(h.windows[0].destroyed).toBe(true);
    gate.resolve();
  });
});
