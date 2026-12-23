import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { I18nProvider, type Locale } from '@/i18n';
import { AttachmentChips, type AttachmentChipItem } from '@/components/AttachmentChips';
import { createDemoAttachments, setAttachmentBridge, type AttachmentBridge } from '@/lib/attachments';
import zhCN from '@/i18n/locales/zh-CN';
import zhTW from '@/i18n/locales/zh-TW';
import en from '@/i18n/locales/en';
import ja from '@/i18n/locales/ja';
import type { OfficePreviewData } from '../src/shared/attachments/officePreview';
import { OFFICE_PREVIEW_MAX_ROWS } from '../src/shared/attachments/officePreview';
import {
  TABLE_IMAGE_MAX_CELL_CHARS,
  TABLE_IMAGE_MAX_COLS,
  TABLE_IMAGE_MAX_ROWS,
  parseTableImageRequest,
  type TableImageRequest,
  type TableImageResult,
} from '../src/shared/attachments/tableImage';

// S155 / S155b (#110): Office attachment preview — 「预览」button on read-only
// docx/xlsx/pptx chips; docx / pptx show plain text (「幻灯片 N」 for pptx),
// xlsx shows one real table per sheet (first row is the header, horizontal
// scroll, nowrap + ellipsis + title, first 200 rows including the header, a
// 「只显示前 200 行」line when cut), one failure line 「打不开这个文件」.

const docxRef: AttachmentChipItem = { token: 'att-2', name: '会议记录.docx', ext: 'docx', size: 48_320, kind: 'office' };
const xlsxRef: AttachmentChipItem = { token: 'att-6', name: '预算表.xlsx', ext: 'xlsx', size: 12_800, kind: 'office' };
const pptxRef: AttachmentChipItem = { token: 'att-7', name: '季度回顾.pptx', ext: 'pptx', size: 1_230_000, kind: 'office' };
const htmlRef: AttachmentChipItem = { token: 'att-1', name: '上线公告.html', ext: 'html', size: 1_820, kind: 'text' };
const mdRef: AttachmentChipItem = { token: 'att-3', name: '笔记.md', ext: 'md', size: 3_480, kind: 'text' };
const pngRef: AttachmentChipItem = { token: 'att-4', name: '设计稿.png', ext: 'png', size: 2_310_000, kind: 'image' };

const DOCX_TEXT = '会议记录 2026-12-17\n一、上周进度';
const DOCX_DATA: OfficePreviewData = {
  ext: 'docx',
  sections: [{ locator: { line: 1 }, text: DOCX_TEXT }],
};
const XLSX_DATA: OfficePreviewData = {
  ext: 'xlsx',
  sections: [
    {
      locator: { sheet: '预算表' },
      rows: [
        ['科目', '预算', '备注'],
        ['人力', '320000', '含,逗号与"引号"'],
        ['设备', '560000', ''],
      ],
      truncated: false,
    },
    {
      locator: { sheet: 'Summary' },
      rows: [['total', '560000']],
      truncated: false,
    },
  ],
};
const PPTX_DATA: OfficePreviewData = {
  ext: 'pptx',
  sections: [
    { locator: { slide: 1 }, text: '开场' },
    { locator: { slide: 2 }, text: '议程\n重点成果' },
  ],
};

function makeBridge(
  previewOffice?: AttachmentBridge['previewOffice'],
  table?: Pick<AttachmentBridge, 'tableImageSave' | 'tableImageCopy'>,
): AttachmentBridge {
  return {
    pick: async () => ({ ok: true, data: [] }),
    addFile: async () => ({ ok: false, code: 'INVALID' }),
    discard: async () => ({ ok: true, data: { discarded: true } }),
    ...(previewOffice ? { previewOffice } : {}),
    ...(table ?? {}),
  };
}

function renderChips(
  items: AttachmentChipItem[],
  opts: { locale?: Locale; onRemove?: (token: string) => void } = {},
) {
  return render(
    <I18nProvider locale={opts.locale ?? 'zh-CN'}>
      <AttachmentChips items={items} onRemove={opts.onRemove} />
    </I18nProvider>,
  );
}

describe('Office attachment preview (S155, #110)', () => {
  beforeEach(() => {
    setAttachmentBridge(null);
  });

  afterEach(() => {
    cleanup();
    setAttachmentBridge(null);
    vi.restoreAllMocks();
  });

  it('shows 预览 only on read-only docx/xlsx/pptx chips when the bridge has previewOffice', () => {
    const calls: unknown[] = [];
    setAttachmentBridge(
      makeBridge(async (req) => {
        calls.push(req);
        return { ok: true, data: DOCX_DATA };
      }),
    );
    renderChips([docxRef, xlsxRef, pptxRef, htmlRef, mdRef, pngRef]);

    const buttons = screen.getAllByRole('button');
    expect(buttons.map((b) => b.textContent)).toEqual(['预览', '预览', '预览']);
    expect(screen.getByRole('button', { name: '预览 会议记录.docx' })).toBeTruthy();
    expect(screen.getByRole('button', { name: '预览 预算表.xlsx' })).toBeTruthy();
    expect(screen.getByRole('button', { name: '预览 季度回顾.pptx' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: /上线公告/ })).toBeNull();
    expect(calls).toEqual([]);
  });

  it('hides 预览 without a previewOffice bridge, in compose mode (onRemove), and on expired chips', () => {
    renderChips([docxRef, xlsxRef, pptxRef]);
    expect(screen.queryByRole('button')).toBeNull();
    cleanup();

    setAttachmentBridge(makeBridge(async () => ({ ok: true, data: DOCX_DATA })));
    renderChips([docxRef], { onRemove: () => {} });
    expect(screen.queryByRole('button', { name: '预览 会议记录.docx' })).toBeNull();
    expect(screen.getByRole('button', { name: '移除 会议记录.docx' })).toBeTruthy();
    cleanup();

    renderChips([{ ...docxRef, expired: true }]);
    expect(screen.queryByRole('button', { name: '预览 会议记录.docx' })).toBeNull();
  });

  it('opens a dialog named after the file and shows the docx text as plain pre text', async () => {
    const previewOffice = vi.fn(async () => ({ ok: true as const, data: DOCX_DATA }));
    setAttachmentBridge(makeBridge(previewOffice));
    renderChips([docxRef]);

    fireEvent.click(screen.getByRole('button', { name: '预览 会议记录.docx' }));
    const dialog = await screen.findByRole('dialog', { name: '会议记录.docx' });
    expect(within(dialog).getByText('会议记录.docx')).toBeTruthy();
    const text = await waitFor(() => {
      const el = dialog.querySelector('pre.office-preview-text');
      expect(el).toBeTruthy();
      return el!;
    });
    expect(previewOffice).toHaveBeenCalledWith({ id: 'att-2', ext: 'docx' });
    expect(text.textContent).toBe(DOCX_TEXT);
    // docx has no sheet / slide labels; a <pre> keeps line breaks without HTML injection
    expect(dialog.querySelector('.office-preview-label')).toBeNull();
    expect(dialog.querySelector('iframe')).toBeNull();
    expect(dialog.classList.contains('office-preview')).toBe(true);
  });

  it('shows each xlsx sheet as a real table: header row, body cells, labels and full-cell text', async () => {
    const previewOffice = vi.fn(async (req: { id: string; ext: string }) => ({
      ok: true as const,
      data: req.ext === 'xlsx' ? XLSX_DATA : PPTX_DATA,
    }));
    setAttachmentBridge(makeBridge(previewOffice));
    renderChips([xlsxRef]);

    fireEvent.click(screen.getByRole('button', { name: '预览 预算表.xlsx' }));
    const dialog = await screen.findByRole('dialog', { name: '预算表.xlsx' });
    await waitFor(() => expect(dialog.querySelectorAll('table.office-preview-table')).toHaveLength(2));
    expect(Array.from(dialog.querySelectorAll('.office-preview-label')).map((el) => el.textContent)).toEqual([
      '预算表',
      'Summary',
    ]);
    // xlsx no longer renders raw CSV text in a <pre>
    expect(dialog.querySelector('pre')).toBeNull();
    const tables = Array.from(dialog.querySelectorAll('table.office-preview-table'));
    expect(tables.every((table) => table.parentElement?.classList.contains('office-preview-table-wrap'))).toBe(true);

    const first = tables[0];
    expect(Array.from(first.querySelectorAll('thead th')).map((el) => el.textContent)).toEqual(['科目', '预算', '备注']);
    const rows = Array.from(first.querySelectorAll('tbody tr'));
    expect(rows).toHaveLength(2);
    expect(Array.from(rows[0].querySelectorAll('td')).map((el) => el.textContent)).toEqual([
      '人力',
      '320000',
      '含,逗号与"引号"',
    ]);
    // commas / quotes inside a cell stay in one cell (rows come structured, not split from CSV)
    expect(Array.from(rows[1].querySelectorAll('td')).map((el) => el.textContent)).toEqual(['设备', '560000', '']);
    // every cell carries its full value in title
    expect(rows[0].querySelectorAll('td')[2].getAttribute('title')).toBe('含,逗号与"引号"');
    expect(first.querySelectorAll('thead th')[1].getAttribute('title')).toBe('预算');

    // a single-row sheet shows only the header row
    const second = tables[1];
    expect(Array.from(second.querySelectorAll('thead th')).map((el) => el.textContent)).toEqual(['total', '560000']);
    expect(second.querySelectorAll('tbody tr')).toHaveLength(0);
    // no truncation note when every row fits
    expect(dialog.querySelector('.office-preview-truncated')).toBeNull();
    expect(previewOffice).toHaveBeenCalledWith({ id: 'att-6', ext: 'xlsx' });
  });

  it('shows one labelled text section per pptx slide', async () => {
    const previewOffice = vi.fn(async () => ({ ok: true as const, data: PPTX_DATA }));
    setAttachmentBridge(makeBridge(previewOffice));
    renderChips([pptxRef]);

    fireEvent.click(screen.getByRole('button', { name: '预览 季度回顾.pptx' }));
    const slideDialog = await screen.findByRole('dialog', { name: '季度回顾.pptx' });
    await waitFor(() => expect(slideDialog.querySelectorAll('.office-preview-section')).toHaveLength(2));
    expect(Array.from(slideDialog.querySelectorAll('.office-preview-label')).map((el) => el.textContent)).toEqual([
      '幻灯片 1',
      '幻灯片 2',
    ]);
    expect(Array.from(slideDialog.querySelectorAll('pre.office-preview-text')).map((el) => el.textContent)).toEqual([
      '开场',
      '议程\n重点成果',
    ]);
    expect(slideDialog.querySelector('table')).toBeNull();
    expect(previewOffice).toHaveBeenCalledWith({ id: 'att-7', ext: 'pptx' });
  });

  it('shows at most the first 200 xlsx rows (header included) and one 只显示前 200 行 line when cut', async () => {
    const many = (count: number) => [
      ['列一', '列二'],
      ...Array.from({ length: count - 1 }, (_, i) => [`r${i + 1}`, `v${i + 1}`]),
    ];
    const cases: Array<{ rows: string[][]; truncated: boolean; bodyRows: number; note: boolean }> = [
      // exactly 200 sheet rows: all shown, no note
      { rows: many(200), truncated: false, bodyRows: 199, note: false },
      // 201 sheet rows: cut to 200 (header + 199 body) and a note
      { rows: many(201), truncated: true, bodyRows: 199, note: true },
      // the renderer also caps defensively if a bridge ignores the flag / sends more
      { rows: many(250), truncated: false, bodyRows: 199, note: true },
      // main says truncated even if fewer rows arrive (e.g. empty tail): note still shown
      { rows: many(3), truncated: true, bodyRows: 2, note: true },
    ];
    for (const c of cases) {
      const data: OfficePreviewData = {
        ext: 'xlsx',
        sections: [{ locator: { sheet: '数据' }, rows: c.rows, truncated: c.truncated }],
      };
      setAttachmentBridge(makeBridge(async () => ({ ok: true, data })));
      renderChips([xlsxRef]);
      fireEvent.click(screen.getByRole('button', { name: '预览 预算表.xlsx' }));
      const dialog = await screen.findByRole('dialog', { name: '预算表.xlsx' });
      await waitFor(() => expect(dialog.querySelector('table.office-preview-table')).toBeTruthy());
      const table = dialog.querySelector('table.office-preview-table')!;
      expect(table.querySelectorAll('thead tr')).toHaveLength(1);
      expect(table.querySelectorAll('tbody tr')).toHaveLength(c.bodyRows);
      // total displayed sheet rows never exceed OFFICE_PREVIEW_MAX_ROWS
      expect(table.querySelectorAll('thead th').length).toBeGreaterThan(0);
      expect(table.querySelectorAll('tr').length).toBeLessThanOrEqual(OFFICE_PREVIEW_MAX_ROWS);
      const note = dialog.querySelector('.office-preview-truncated');
      if (c.note) {
        expect(note?.textContent).toBe('只显示前 200 行');
      } else {
        expect(note).toBeNull();
      }
      cleanup();
    }
  });

  it('shows 这一段没有文字 for an xlsx sheet with no rows and keeps a header-only sheet', async () => {
    const data: OfficePreviewData = {
      ext: 'xlsx',
      sections: [
        { locator: { sheet: '空表' }, rows: [], truncated: false },
        { locator: { sheet: '只有表头' }, rows: [['甲', '乙']], truncated: false },
      ],
    };
    setAttachmentBridge(makeBridge(async () => ({ ok: true, data })));
    renderChips([xlsxRef]);

    fireEvent.click(screen.getByRole('button', { name: '预览 预算表.xlsx' }));
    const dialog = await screen.findByRole('dialog', { name: '预算表.xlsx' });
    await waitFor(() => expect(dialog.querySelectorAll('.office-preview-section')).toHaveLength(2));
    const sections = Array.from(dialog.querySelectorAll('.office-preview-section'));
    expect(sections[0].querySelector('table')).toBeNull();
    expect(within(sections[0] as HTMLElement).getByText('这一段没有文字').tagName).toBe('P');
    expect(Array.from(sections[1].querySelectorAll('thead th')).map((el) => el.textContent)).toEqual(['甲', '乙']);
    expect(sections[1].querySelectorAll('tbody tr')).toHaveLength(0);
  });

  it('uses four locales for the xlsx truncation note', async () => {
    const table: Array<[Locale, string]> = [
      ['zh-CN', '只显示前 200 行'],
      ['zh-TW', '只顯示前 200 行'],
      ['ja', '最初の 200 行のみ表示しています'],
      ['en', 'Only the first 200 rows are shown'],
    ];
    for (const [locale, note] of table) {
      const data: OfficePreviewData = {
        ext: 'xlsx',
        sections: [
          {
            locator: { sheet: 'S' },
            rows: [['a'], ['b']],
            truncated: true,
          },
        ],
      };
      setAttachmentBridge(makeBridge(async () => ({ ok: true, data })));
      renderChips([xlsxRef], { locale });
      fireEvent.click(screen.getByRole('button', { name: `${locale === 'en' ? 'Preview' : locale === 'ja' ? 'プレビュー' : locale === 'zh-TW' ? '預覽' : '预览'} 预算表.xlsx` }));
      const dialog = await screen.findByRole('dialog', { name: '预算表.xlsx' });
      expect(await within(dialog).findByText(note)).toBeTruthy();
      cleanup();
    }
  });

  it('shows 这一段没有文字 for an empty sheet / slide and treats whitespace-only text as empty', async () => {
    const data: OfficePreviewData = {
      ext: 'pptx',
      sections: [
        { locator: { slide: 1 }, text: '   \n  ' },
        { locator: { slide: 2 }, text: '有字' },
      ],
    };
    setAttachmentBridge(makeBridge(async () => ({ ok: true, data })));
    renderChips([pptxRef]);

    fireEvent.click(screen.getByRole('button', { name: '预览 季度回顾.pptx' }));
    const dialog = await screen.findByRole('dialog', { name: '季度回顾.pptx' });
    const empty = await within(dialog).findByText('这一段没有文字');
    expect(empty.tagName).toBe('P');
    expect(dialog.querySelectorAll('pre.office-preview-text')).toHaveLength(1);
    expect(dialog.querySelector('pre.office-preview-text')?.textContent).toBe('有字');
  });

  it('shows exactly one line 打不开这个文件 on NOT_PREVIEW, thrown bridge and malformed data', async () => {
    const cases: Array<() => Promise<unknown>> = [
      async () => ({ ok: false, code: 'NOT_PREVIEW' }),
      async () => {
        throw new Error('boom');
      },
      async () => ({ ok: true, data: { ext: 'docx', sections: 'nope' } }),
      async () => ({ ok: true, data: { ext: 'docx', sections: [{ locator: {}, text: 42 }] } }),
      async () => ({ ok: true, data: { ext: 'xlsx', sections: [{ locator: {}, rows: [[1]] }] } }),
      async () => ({ ok: true, data: { ext: 'xlsx', sections: [{ locator: {}, rows: 'nope' }] } }),
      async () => null,
    ];
    for (const responder of cases) {
      setAttachmentBridge(makeBridge(responder as unknown as AttachmentBridge['previewOffice']));
      renderChips([docxRef]);
      fireEvent.click(screen.getByRole('button', { name: '预览 会议记录.docx' }));
      const dialog = await screen.findByRole('dialog', { name: '会议记录.docx' });
      const error = await within(dialog).findByText('打不开这个文件');
      expect(error.tagName).toBe('P');
      expect(within(dialog).queryByRole('alert')?.textContent).toBe('打不开这个文件');
      expect(dialog.querySelector('pre')).toBeNull();
      expect(dialog.querySelector('.office-preview-sections')).toBeNull();
      // only the single failure line lives in the body
      expect(Array.from(dialog.querySelectorAll('.html-preview-body *')).map((el) => el.tagName)).toEqual(['P']);
      cleanup();
    }
  });

  it('shows only the title while loading, then the sections; a late answer is ignored after closing', async () => {
    let resolve!: (value: { ok: true; data: OfficePreviewData }) => void;
    const pending = new Promise<{ ok: true; data: OfficePreviewData }>((r) => {
      resolve = r;
    });
    setAttachmentBridge(makeBridge(() => pending));
    renderChips([docxRef]);

    fireEvent.click(screen.getByRole('button', { name: '预览 会议记录.docx' }));
    const dialog = await screen.findByRole('dialog', { name: '会议记录.docx' });
    expect(within(dialog).getByText('会议记录.docx')).toBeTruthy();
    expect(dialog.querySelector('pre')).toBeNull();
    expect(within(dialog).queryByText('打不开这个文件')).toBeNull();

    resolve({ ok: true, data: DOCX_DATA });
    await waitFor(() => expect(dialog.querySelector('pre.office-preview-text')?.textContent).toBe(DOCX_TEXT));
  });

  it('ignores a late answer after the dialog was closed', async () => {
    let resolve!: (value: { ok: true; data: OfficePreviewData }) => void;
    const pending = new Promise<{ ok: true; data: OfficePreviewData }>((r) => {
      resolve = r;
    });
    setAttachmentBridge(makeBridge(() => pending));
    renderChips([docxRef]);

    fireEvent.click(screen.getByRole('button', { name: '预览 会议记录.docx' }));
    await screen.findByRole('dialog', { name: '会议记录.docx' });
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByRole('dialog')).toBeNull();
    resolve({ ok: true, data: DOCX_DATA });
    await Promise.resolve();
    await Promise.resolve();
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('closes with Escape, the close button and a backdrop click, and returns focus to 预览', async () => {
    setAttachmentBridge(makeBridge(async () => ({ ok: true, data: DOCX_DATA })));
    renderChips([docxRef]);
    const button = screen.getByRole('button', { name: '预览 会议记录.docx' });

    // Escape
    fireEvent.click(button);
    await screen.findByRole('dialog', { name: '会议记录.docx' });
    expect(document.activeElement?.className).toContain('html-preview-close');
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(document.activeElement).toBe(button);

    // close button
    fireEvent.click(button);
    const dialog = await screen.findByRole('dialog', { name: '会议记录.docx' });
    fireEvent.click(within(dialog).getByText('会议记录.docx'));
    expect(screen.queryByRole('dialog')).toBeTruthy();
    fireEvent.click(within(dialog).getByRole('button', { name: '关闭' }));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(document.activeElement).toBe(button);

    // backdrop
    fireEvent.click(button);
    const dialog2 = await screen.findByRole('dialog', { name: '会议记录.docx' });
    fireEvent.click(dialog2);
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(document.activeElement).toBe(button);
  });

  it('uses four locales for 预览, slide label, empty section, failure line and close button', async () => {
    const table: Array<[Locale, string, string, string, string, string]> = [
      ['zh-CN', '预览', '幻灯片 1', '这一段没有文字', '打不开这个文件', '关闭'],
      ['zh-TW', '預覽', '投影片 1', '這一段沒有文字', '打不開這個檔案', '關閉'],
      ['ja', 'プレビュー', 'スライド 1', 'この部分にはテキストがありません', 'このファイルを開けません', '閉じる'],
      ['en', 'Preview', 'Slide 1', 'This part has no text', "Can't open this file", 'Close'],
    ];
    for (const [locale, label, slide, empty, failed, close] of table) {
      setAttachmentBridge(
        makeBridge(async (_req) => {
          if (locale === 'ja') return { ok: false, code: 'NOT_PREVIEW' };
          return {
            ok: true,
            data: {
              ext: 'pptx' as const,
              sections: [
                { locator: { slide: 1 }, text: '   ' },
                { locator: { slide: 2 }, text: 'x' },
              ],
            },
          };
        }),
      );
      renderChips([pptxRef], { locale });
      fireEvent.click(screen.getByRole('button', { name: `${label} 季度回顾.pptx` }));
      const dialog = await screen.findByRole('dialog', { name: '季度回顾.pptx' });
      expect(within(dialog).getByRole('button', { name: close })).toBeTruthy();
      if (locale === 'ja') {
        expect(await within(dialog).findByText(failed)).toBeTruthy();
      } else {
        expect(await within(dialog).findByText(slide)).toBeTruthy();
        expect(await within(dialog).findByText(empty)).toBeTruthy();
      }
      cleanup();
    }
  });

  it('demo bridge previews docx/xlsx/pptx and rejects other extensions', async () => {
    const bridge = createDemoAttachments();
    setAttachmentBridge(bridge);
    await expect(bridge.previewOffice!({ id: 'demo-1', ext: 'docx' })).resolves.toEqual({
      ok: true,
      data: { ext: 'docx', sections: [{ locator: { line: 1 }, text: expect.stringContaining('会议记录') }] },
    });
    await expect(bridge.previewOffice!({ id: 'demo-2', ext: 'xlsx' })).resolves.toEqual({
      ok: true,
      data: {
        ext: 'xlsx',
        sections: [
          {
            locator: { sheet: '总表' },
            rows: expect.arrayContaining([
              ['科目', '预算（元）', '实际（元）', '差额'],
              ['人力', '320000', '308500', '-11500'],
            ]),
            truncated: false,
          },
          {
            locator: { sheet: '明细' },
            rows: expect.arrayContaining([
              ['日期', '项目', '金额（元）'],
              ['2026-07-04', '云端主机', '12800'],
            ]),
            truncated: false,
          },
        ],
      },
    });
    await expect(bridge.previewOffice!({ id: 'demo-8', ext: 'pptx' })).resolves.toEqual({
      ok: true,
      data: { ext: 'pptx', sections: [{ locator: { slide: 1 }, text: expect.any(String) }, { locator: { slide: 2 }, text: expect.any(String) }] },
    });
    await expect(bridge.previewOffice!({ id: 'demo-5', ext: 'html' })).resolves.toEqual({ ok: false, code: 'NOT_PREVIEW' });
    await expect(bridge.previewOffice!({ id: 'demo-3', ext: 'png' })).resolves.toEqual({ ok: false, code: 'NOT_PREVIEW' });

    renderChips([docxRef]);
    fireEvent.click(screen.getByRole('button', { name: '预览 会议记录.docx' }));
    const dialog = await screen.findByRole('dialog', { name: '会议记录.docx' });
    await waitFor(() => expect(dialog.querySelector('pre.office-preview-text')?.textContent).toContain('会议记录'));
  });
});

// ------------------------------------------------------------------ S169 (#109) 表格出图

const LOCALE_MAPS: Record<Locale, Record<string, string>> = {
  'zh-CN': zhCN as unknown as Record<string, string>,
  'zh-TW': zhTW as unknown as Record<string, string>,
  en: en as unknown as Record<string, string>,
  ja: ja as unknown as Record<string, string>,
};
const PREVIEW_PREFIX: Record<Locale, string> = { 'zh-CN': '预览', 'zh-TW': '預覽', en: 'Preview', ja: 'プレビュー' };

/**
 * S169: the seven attach.tableImage* strings land in the four locale files after S159 is merged
 * (locale patch pending merge). Until then t() falls back to the key itself,
 * so the same expectation works before and after the patch.
 */
function localeText(locale: Locale, key: string): string {
  return LOCALE_MAPS[locale][key] ?? key;
}
function localePartial(locale: Locale, n: number): string {
  const template = LOCALE_MAPS[locale]['attach.tableImagePartial'];
  return template ? template.replace(/\{\{n\}\}/g, String(n)) : 'attach.tableImagePartial';
}

async function openXlsxDialog(
  table: Pick<AttachmentBridge, 'tableImageSave' | 'tableImageCopy'>,
  data: OfficePreviewData = XLSX_DATA,
  locale: Locale = 'zh-CN',
) {
  setAttachmentBridge(makeBridge(async () => ({ ok: true, data }), table));
  renderChips([xlsxRef], { locale });
  fireEvent.click(screen.getByRole('button', { name: `${PREVIEW_PREFIX[locale]} 预算表.xlsx` }));
  const dialog = await screen.findByRole('dialog', { name: '预算表.xlsx' });
  await waitFor(() => expect(dialog.querySelector('table.office-preview-table')).toBeTruthy());
  return dialog;
}

function saveButtonOf(section: Element): HTMLButtonElement {
  return section.querySelector('button[data-action="table-image-save"]') as HTMLButtonElement;
}
function copyButtonOf(section: Element): HTMLButtonElement {
  return section.querySelector('button[data-action="table-image-copy"]') as HTMLButtonElement;
}

describe('Office table image (S169, #109)', () => {
  beforeEach(() => {
    setAttachmentBridge(null);
  });

  afterEach(() => {
    cleanup();
    setAttachmentBridge(null);
    vi.restoreAllMocks();
  });

  it('adds 存成图片 / 复制图片 buttons to each non-empty xlsx sheet table only', async () => {
    const data: OfficePreviewData = {
      ext: 'xlsx',
      sections: [
        { locator: { sheet: '预算表' }, rows: [['a', 'b'], ['1', '2']], truncated: false },
        { locator: { sheet: '空表' }, rows: [], truncated: false },
      ],
    };
    const save = vi.fn(async (_req: TableImageRequest): Promise<TableImageResult> => ({ ok: true, data: null }));
    const copy = vi.fn(async (_req: TableImageRequest): Promise<TableImageResult> => ({ ok: true, data: null }));
    const dialog = await openXlsxDialog({ tableImageSave: save, tableImageCopy: copy }, data);
    const sections = Array.from(dialog.querySelectorAll('.office-preview-section'));
    expect(sections[0].querySelectorAll('button')).toHaveLength(2);
    expect(saveButtonOf(sections[0]).textContent).toBe(localeText('zh-CN', 'attach.tableImageSave'));
    expect(copyButtonOf(sections[0]).textContent).toBe(localeText('zh-CN', 'attach.tableImageCopy'));
    expect(saveButtonOf(sections[0]).disabled).toBe(false);
    expect(copyButtonOf(sections[0]).disabled).toBe(false);
    // buttons sit above the scrolling table, outside the table wrap
    expect(saveButtonOf(sections[0]).closest('.office-preview-table-wrap')).toBeNull();
    expect(sections[0].querySelector('.office-preview-notice')).toBeNull();
    // an empty sheet only shows the empty sentence: nothing to draw
    expect(sections[1].querySelectorAll('button')).toHaveLength(0);
    cleanup();

    // docx / pptx text sections never get table image buttons
    setAttachmentBridge(
      makeBridge(async () => ({ ok: true, data: DOCX_DATA }), { tableImageSave: save, tableImageCopy: copy }),
    );
    renderChips([docxRef]);
    fireEvent.click(screen.getByRole('button', { name: '预览 会议记录.docx' }));
    const docDialog = await screen.findByRole('dialog', { name: '会议记录.docx' });
    await waitFor(() => expect(docDialog.querySelector('pre.office-preview-text')).toBeTruthy());
    expect(docDialog.querySelectorAll('button[data-action]')).toHaveLength(0);
    cleanup();

    setAttachmentBridge(
      makeBridge(async () => ({ ok: true, data: PPTX_DATA }), { tableImageSave: save, tableImageCopy: copy }),
    );
    renderChips([pptxRef]);
    fireEvent.click(screen.getByRole('button', { name: '预览 季度回顾.pptx' }));
    const pptDialog = await screen.findByRole('dialog', { name: '季度回顾.pptx' });
    await waitFor(() => expect(pptDialog.querySelectorAll('pre.office-preview-text')).toHaveLength(2));
    expect(pptDialog.querySelectorAll('button[data-action]')).toHaveLength(0);
  });

  it('saving sends the previewed table to the bridge, disables both buttons while busy, then shows 已存好', async () => {
    let resolve!: (value: TableImageResult) => void;
    const pending = new Promise<TableImageResult>((r) => {
      resolve = r;
    });
    const save = vi.fn((_req: TableImageRequest) => pending);
    const copy = vi.fn(async (_req: TableImageRequest): Promise<TableImageResult> => ({ ok: true, data: null }));
    const dialog = await openXlsxDialog({ tableImageSave: save, tableImageCopy: copy });
    const section = dialog.querySelectorAll('.office-preview-section')[0] as HTMLElement;
    const saveBtn = saveButtonOf(section);
    const copyBtn = copyButtonOf(section);

    fireEvent.click(saveBtn);
    expect(save).toHaveBeenCalledTimes(1);
    expect(save.mock.calls[0][0]).toEqual({
      fileName: '预算表.xlsx',
      sheetName: '预算表',
      rows: [
        ['科目', '预算', '备注'],
        ['人力', '320000', '含,逗号与"引号"'],
        ['设备', '560000', ''],
      ],
      note: '',
    });
    await waitFor(() => expect(saveBtn.disabled).toBe(true));
    expect(copyBtn.disabled).toBe(true);
    expect(saveBtn.textContent).toBe(localeText('zh-CN', 'attach.tableImageSaving'));
    // the other button keeps its own label, just disabled
    expect(copyBtn.textContent).toBe(localeText('zh-CN', 'attach.tableImageCopy'));
    expect(section.querySelector('.office-preview-notice')).toBeNull();
    // clicking again while busy does nothing
    fireEvent.click(saveBtn);
    fireEvent.click(copyBtn);
    expect(save).toHaveBeenCalledTimes(1);
    expect(copy).not.toHaveBeenCalled();

    resolve({ ok: true, data: null });
    await waitFor(() => expect(saveBtn.disabled).toBe(false));
    expect(saveBtn.textContent).toBe(localeText('zh-CN', 'attach.tableImageSave'));
    expect(copyBtn.textContent).toBe(localeText('zh-CN', 'attach.tableImageCopy'));
    const notice = section.querySelector('.office-preview-notice') as HTMLElement;
    expect(notice.textContent).toBe(localeText('zh-CN', 'attach.tableImageSaved'));
    expect(notice.getAttribute('role')).toBe('status');
    expect(notice.classList.contains('is-failed')).toBe(false);
  });

  it('copying shows 已复制 and each sheet table sends its own name and rows', async () => {
    const save = vi.fn(async (_req: TableImageRequest): Promise<TableImageResult> => ({ ok: true, data: null }));
    const copy = vi.fn(async (_req: TableImageRequest): Promise<TableImageResult> => ({ ok: true, data: null }));
    const dialog = await openXlsxDialog({ tableImageSave: save, tableImageCopy: copy });
    const sections = Array.from(dialog.querySelectorAll('.office-preview-section')) as HTMLElement[];

    fireEvent.click(copyButtonOf(sections[1]));
    await waitFor(() => expect(copy).toHaveBeenCalledTimes(1));
    expect(copy.mock.calls[0][0]).toEqual({
      fileName: '预算表.xlsx',
      sheetName: 'Summary',
      rows: [['total', '560000']],
      note: '',
    });
    const notice = await waitFor(() => {
      const el = sections[1].querySelector('.office-preview-notice');
      expect(el).toBeTruthy();
      return el as HTMLElement;
    });
    expect(notice.textContent).toBe(localeText('zh-CN', 'attach.tableImageCopied'));
    expect(notice.getAttribute('role')).toBe('status');
    // the other sheet is untouched
    expect(sections[0].querySelector('.office-preview-notice')).toBeNull();
    expect(saveButtonOf(sections[0]).disabled).toBe(false);
  });

  it('CANCELLED (closed save dialog) clears the busy state and shows no notice', async () => {
    const save = vi.fn(async (_req: TableImageRequest): Promise<TableImageResult> => ({
      ok: false,
      code: 'CANCELLED',
    }));
    const dialog = await openXlsxDialog({ tableImageSave: save });
    const section = dialog.querySelectorAll('.office-preview-section')[0] as HTMLElement;
    const saveBtn = saveButtonOf(section);
    fireEvent.click(saveBtn);
    await waitFor(() => expect(saveBtn.disabled).toBe(false));
    expect(section.querySelector('.office-preview-notice')).toBeNull();
    expect(saveBtn.textContent).toBe(localeText('zh-CN', 'attach.tableImageSave'));
    expect(copyButtonOf(section).textContent).toBe(localeText('zh-CN', 'attach.tableImageCopy'));
  });

  it('failed / oversized / busy / invalid results, a thrown bridge and a malformed answer show the failed alert', async () => {
    const outcomes: Array<(req: TableImageRequest) => Promise<TableImageResult>> = [
      async () => ({ ok: false, code: 'FAILED' }),
      async () => ({ ok: false, code: 'TOO_LARGE' }),
      async () => ({ ok: false, code: 'BUSY' }),
      async () => ({ ok: false, code: 'INVALID' }),
      async () => ({ ok: false, code: 'FORBIDDEN' }),
      async () => {
        throw new Error('bridge broke');
      },
      async () => null as unknown as TableImageResult,
      async () => ({ ok: 'yes' }) as unknown as TableImageResult,
    ];
    for (const outcome of outcomes) {
      const dialog = await openXlsxDialog({ tableImageSave: outcome });
      const section = dialog.querySelectorAll('.office-preview-section')[0] as HTMLElement;
      const saveBtn = saveButtonOf(section);
      fireEvent.click(saveBtn);
      const notice = await waitFor(() => {
        const el = section.querySelector('.office-preview-notice');
        expect(el).toBeTruthy();
        return el as HTMLElement;
      });
      expect(notice.textContent).toBe(localeText('zh-CN', 'attach.tableImageFailed'));
      expect(notice.getAttribute('role')).toBe('alert');
      expect(notice.classList.contains('is-failed')).toBe(true);
      // usable again for a retry
      await waitFor(() => expect(saveBtn.disabled).toBe(false));
      expect(saveBtn.textContent).toBe(localeText('zh-CN', 'attach.tableImageSave'));
      expect(copyButtonOf(section).disabled).toBe(false);
      cleanup();
    }
  });

  it('shows the failed notice when the bridge has no table image methods', async () => {
    const dialog = await openXlsxDialog({});
    const section = dialog.querySelectorAll('.office-preview-section')[0] as HTMLElement;
    fireEvent.click(saveButtonOf(section));
    const notice = section.querySelector('.office-preview-notice') as HTMLElement;
    expect(notice.textContent).toBe(localeText('zh-CN', 'attach.tableImageFailed'));
    expect(notice.getAttribute('role')).toBe('alert');
    expect(saveButtonOf(section).disabled).toBe(false);

    fireEvent.click(copyButtonOf(section));
    expect(section.querySelector('.office-preview-notice')?.textContent).toBe(
      localeText('zh-CN', 'attach.tableImageFailed'),
    );
  });

  it('sends at most 200 rows and adds the 图片只包含前 N 行 note exactly when rows were cut', async () => {
    const many = (count: number) => [
      ['列一', '列二'],
      ...Array.from({ length: count - 1 }, (_, i) => [`r${i + 1}`, `v${i + 1}`]),
    ];
    const cases: Array<{ rows: string[][]; truncated: boolean; kept: number; note: boolean }> = [
      // exactly 200 sheet rows: all sent, no note
      { rows: many(200), truncated: false, kept: 200, note: false },
      // 201 sheet rows: cut to 200 and a note
      { rows: many(201), truncated: true, kept: 200, note: true },
      // main flagged truncated even if fewer rows arrived
      { rows: many(3), truncated: true, kept: 3, note: true },
      // renderer caps defensively when main sends more than 200 without the flag
      { rows: many(250), truncated: false, kept: 200, note: true },
    ];
    for (const c of cases) {
      const data: OfficePreviewData = {
        ext: 'xlsx',
        sections: [{ locator: { sheet: '数据' }, rows: c.rows, truncated: c.truncated }],
      };
      const save = vi.fn(async (_req: TableImageRequest): Promise<TableImageResult> => ({ ok: true, data: null }));
      const dialog = await openXlsxDialog({ tableImageSave: save }, data);
      fireEvent.click(dialog.querySelector('button[data-action="table-image-save"]')!);
      await waitFor(() => expect(save).toHaveBeenCalledTimes(1));
      const req = save.mock.calls[0][0];
      expect(req.fileName).toBe('预算表.xlsx');
      expect(req.sheetName).toBe('数据');
      expect(req.rows).toHaveLength(c.kept);
      expect(req.rows.length).toBeLessThanOrEqual(TABLE_IMAGE_MAX_ROWS);
      expect(req.note).toBe(c.note ? localePartial('zh-CN', c.kept) : '');
      expect(parseTableImageRequest(req)).toEqual({ ok: true, request: req });
      cleanup();
    }
  });

  it('keeps a huge sheet inside the main-process limits (40 cols, 400-char cells, 40,000 chars total)', async () => {
    const full = 'a'.repeat(TABLE_IMAGE_MAX_CELL_CHARS + 100);
    const rows = Array.from({ length: 4 }, () => Array.from({ length: 45 }, () => full));
    const data: OfficePreviewData = { ext: 'xlsx', sections: [{ locator: { sheet: '大表' }, rows, truncated: false }] };
    const save = vi.fn(async (_req: TableImageRequest): Promise<TableImageResult> => ({ ok: true, data: null }));
    const dialog = await openXlsxDialog({ tableImageSave: save }, data);
    fireEvent.click(dialog.querySelector('button[data-action="table-image-save"]')!);
    await waitFor(() => expect(save).toHaveBeenCalledTimes(1));
    const req = save.mock.calls[0][0];
    // 40 cols × 400 chars = 16,000 a row: two rows fit (32,000); the third would pass 40,000
    expect(req.rows).toHaveLength(2);
    expect(req.rows[0]).toHaveLength(TABLE_IMAGE_MAX_COLS);
    expect(req.rows[0][0]).toHaveLength(TABLE_IMAGE_MAX_CELL_CHARS);
    expect(req.note).toBe(localePartial('zh-CN', 2));
    // whatever the renderer sends, the main-process parser must accept it
    expect(parseTableImageRequest(req)).toEqual({ ok: true, request: req });
  });

  it('uses four locales for the buttons, the partial note and the saved notice', async () => {
    const data: OfficePreviewData = {
      ext: 'xlsx',
      sections: [{ locator: { sheet: 'S' }, rows: [['a'], ['b']], truncated: true }],
    };
    for (const locale of ['zh-CN', 'zh-TW', 'en', 'ja'] as Locale[]) {
      const save = vi.fn(async (_req: TableImageRequest): Promise<TableImageResult> => ({ ok: true, data: null }));
      const copy = vi.fn(async (_req: TableImageRequest): Promise<TableImageResult> => ({ ok: true, data: null }));
      const dialog = await openXlsxDialog({ tableImageSave: save, tableImageCopy: copy }, data, locale);
      const saveBtn = dialog.querySelector('button[data-action="table-image-save"]') as HTMLButtonElement;
      const copyBtn = dialog.querySelector('button[data-action="table-image-copy"]') as HTMLButtonElement;
      expect(saveBtn.textContent).toBe(localeText(locale, 'attach.tableImageSave'));
      expect(copyBtn.textContent).toBe(localeText(locale, 'attach.tableImageCopy'));
      fireEvent.click(saveBtn);
      await waitFor(() => expect(save).toHaveBeenCalledTimes(1));
      expect(save.mock.calls[0][0].note).toBe(localePartial(locale, 2));
      const notice = await waitFor(() => {
        const el = dialog.querySelector('.office-preview-notice');
        expect(el).toBeTruthy();
        return el as HTMLElement;
      });
      expect(notice.textContent).toBe(localeText(locale, 'attach.tableImageSaved'));
      cleanup();
    }
  });

  it('ignores a late table image answer after the dialog was closed', async () => {
    let resolve!: (value: TableImageResult) => void;
    const pending = new Promise<TableImageResult>((r) => {
      resolve = r;
    });
    const save = vi.fn((_req: TableImageRequest) => pending);
    const dialog = await openXlsxDialog({ tableImageSave: save });
    fireEvent.click(dialog.querySelector('button[data-action="table-image-save"]')!);
    expect(save).toHaveBeenCalledTimes(1);
    fireEvent.keyDown(document, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    resolve({ ok: true, data: null });
    await Promise.resolve();
    await Promise.resolve();
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('demo bridge answers ok for table image save / copy so the browser preview walks through', async () => {
    const demo = createDemoAttachments();
    const req: TableImageRequest = { fileName: 'a.xlsx', sheetName: 'S', rows: [['h'], ['1']], note: '' };
    expect(typeof demo.tableImageSave).toBe('function');
    expect(typeof demo.tableImageCopy).toBe('function');
    await expect(demo.tableImageSave!(req)).resolves.toEqual({ ok: true, data: null });
    await expect(demo.tableImageCopy!(req)).resolves.toEqual({ ok: true, data: null });
  });
});
