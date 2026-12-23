import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { I18nProvider, type Locale } from '@/i18n';
import { AttachmentChips, type AttachmentChipItem } from '@/components/AttachmentChips';
import { createDemoAttachments, setAttachmentBridge, type AttachmentBridge } from '@/lib/attachments';

// S137: HTML attachment preview — 「预览」button on read-only html/htm chips,
// sandboxed iframe dialog (srcDoc + sandbox="allow-scripts" + no-referrer),
// title = file name, one failure line 「打不开这个文件」.

const htmlRef = (name = '上线公告.html', ext = 'html', token = 'att-1'): AttachmentChipItem => ({
  token,
  name,
  ext,
  size: 1_820,
  kind: 'text',
});

const docxRef: AttachmentChipItem = { token: 'att-2', name: '会议记录.docx', ext: 'docx', size: 48_320, kind: 'office' };
const mdRef: AttachmentChipItem = { token: 'att-3', name: '笔记.md', ext: 'md', size: 3_480, kind: 'text' };
const pngRef: AttachmentChipItem = { token: 'att-4', name: '设计稿.png', ext: 'png', size: 2_310_000, kind: 'image' };

function makeBridge(preview?: AttachmentBridge['preview']): AttachmentBridge {
  return {
    pick: async () => ({ ok: true, data: [] }),
    addFile: async () => ({ ok: false, code: 'INVALID' }),
    discard: async () => ({ ok: true, data: { discarded: true } }),
    ...(preview ? { preview } : {}),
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

const OK_HTML = '<!doctype html><h1>上线公告</h1>';

describe('HTML attachment preview (S137)', () => {
  beforeEach(() => {
    setAttachmentBridge(null);
  });

  afterEach(() => {
    cleanup();
    setAttachmentBridge(null);
    vi.restoreAllMocks();
  });

  it('shows 预览 only on read-only html/htm chips when the bridge has preview', () => {
    const calls: unknown[] = [];
    setAttachmentBridge(makeBridge(async (req) => { calls.push(req); return { ok: true, data: { html: OK_HTML } }; }));
    renderChips([htmlRef(), htmlRef('备用.htm', 'htm', 'att-5'), docxRef, mdRef, pngRef]);

    const buttons = screen.getAllByRole('button');
    expect(buttons.map((b) => b.textContent)).toEqual(['预览', '预览']);
    expect(screen.getByRole('button', { name: '预览 上线公告.html' })).toBeTruthy();
    expect(screen.getByRole('button', { name: '预览 备用.htm' })).toBeTruthy();
    expect(calls).toEqual([]);
  });

  it('hides 预览 without a preview bridge, in compose mode (onRemove), and on expired chips', () => {
    renderChips([htmlRef()]);
    expect(screen.queryByRole('button')).toBeNull();
    cleanup();

    setAttachmentBridge(makeBridge(async () => ({ ok: true, data: { html: OK_HTML } })));
    renderChips([htmlRef()], { onRemove: () => {} });
    expect(screen.queryByRole('button', { name: '预览 上线公告.html' })).toBeNull();
    expect(screen.getByRole('button', { name: '移除 上线公告.html' })).toBeTruthy();
    cleanup();

    renderChips([{ ...htmlRef(), expired: true }]);
    expect(screen.queryByRole('button', { name: '预览 上线公告.html' })).toBeNull();
  });

  it('opens a dialog named after the file and shows the html in a sandboxed iframe without same-origin', async () => {
    const preview = vi.fn(async () => ({ ok: true as const, data: { html: OK_HTML } }));
    setAttachmentBridge(makeBridge(preview));
    renderChips([htmlRef()]);

    fireEvent.click(screen.getByRole('button', { name: '预览 上线公告.html' }));
    const dialog = await screen.findByRole('dialog', { name: '上线公告.html' });
    expect(within(dialog).getByText('上线公告.html')).toBeTruthy();

    const frame = (await waitFor(() => {
      const el = dialog.querySelector('iframe');
      expect(el).toBeTruthy();
      return el!;
    })) as HTMLIFrameElement;
    expect(preview).toHaveBeenCalledWith({ id: 'att-1', ext: 'html' });
    expect(frame.getAttribute('title')).toBe('上线公告.html');
    expect(frame.getAttribute('srcdoc')).toBe(OK_HTML);
    const sandbox = frame.getAttribute('sandbox') ?? '';
    expect(sandbox.split(/\s+/).filter(Boolean)).toEqual(['allow-scripts']);
    for (const forbidden of ['allow-same-origin', 'allow-popups', 'allow-top-navigation', 'allow-forms']) {
      expect(sandbox).not.toContain(forbidden);
    }
    expect(frame.getAttribute('referrerpolicy')).toBe('no-referrer');
  });

  it('shows exactly one line 打不开这个文件 when the bridge answers NOT_PREVIEW, with no iframe', async () => {
    setAttachmentBridge(makeBridge(async () => ({ ok: false, code: 'NOT_PREVIEW' })));
    renderChips([htmlRef()]);

    fireEvent.click(screen.getByRole('button', { name: '预览 上线公告.html' }));
    const dialog = await screen.findByRole('dialog', { name: '上线公告.html' });
    const error = await within(dialog).findByText('打不开这个文件');
    expect(error.tagName).toBe('P');
    expect(error.textContent).toBe('打不开这个文件');
    expect(within(dialog).getByText('上线公告.html')).toBeTruthy();
    expect(within(dialog).queryByRole('alert')?.textContent).toBe('打不开这个文件');
    expect(dialog.querySelector('iframe')).toBeNull();
    // Only the title, the close button and the single failure line — no extra explanation.
    expect(Array.from(dialog.querySelectorAll('.html-preview-body *')).map((el) => el.tagName)).toEqual(['P']);
  });

  it('shows the same failure line when the bridge throws', async () => {
    setAttachmentBridge(makeBridge(async () => { throw new Error('boom'); }));
    renderChips([htmlRef()]);

    fireEvent.click(screen.getByRole('button', { name: '预览 上线公告.html' }));
    expect(await screen.findByText('打不开这个文件')).toBeTruthy();
    expect(screen.getByRole('dialog', { name: '上线公告.html' }).querySelector('iframe')).toBeNull();
  });

  it('shows only the title while loading, then the iframe', async () => {
    let resolve!: (value: { ok: true; data: { html: string } }) => void;
    const pending = new Promise<{ ok: true; data: { html: string } }>((r) => { resolve = r; });
    setAttachmentBridge(makeBridge(() => pending));
    renderChips([htmlRef()]);

    fireEvent.click(screen.getByRole('button', { name: '预览 上线公告.html' }));
    const dialog = await screen.findByRole('dialog', { name: '上线公告.html' });
    expect(within(dialog).getByText('上线公告.html')).toBeTruthy();
    expect(dialog.querySelector('iframe')).toBeNull();
    expect(within(dialog).queryByText('打不开这个文件')).toBeNull();

    resolve({ ok: true, data: { html: OK_HTML } });
    await waitFor(() => expect(dialog.querySelector('iframe')?.getAttribute('srcdoc')).toBe(OK_HTML));
  });

  it('closes with Escape, the close button and a backdrop click, and returns focus to 预览', async () => {
    setAttachmentBridge(makeBridge(async () => ({ ok: true, data: { html: OK_HTML } })));
    renderChips([htmlRef()]);
    const button = screen.getByRole('button', { name: '预览 上线公告.html' });

    // Escape
    fireEvent.click(button);
    await screen.findByRole('dialog', { name: '上线公告.html' });
    expect(document.activeElement?.className).toContain('html-preview-close');
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(document.activeElement).toBe(button);

    // close button
    fireEvent.click(button);
    const dialog = await screen.findByRole('dialog', { name: '上线公告.html' });
    // clicking inside the box does not close
    fireEvent.click(within(dialog).getByText('上线公告.html'));
    expect(screen.queryByRole('dialog')).toBeTruthy();
    fireEvent.click(within(dialog).getByRole('button', { name: '关闭' }));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(document.activeElement).toBe(button);

    // backdrop
    fireEvent.click(button);
    const dialog2 = await screen.findByRole('dialog', { name: '上线公告.html' });
    fireEvent.click(dialog2);
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(document.activeElement).toBe(button);
  });

  it('ignores a late answer after the dialog was closed', async () => {
    let resolve!: (value: { ok: true; data: { html: string } }) => void;
    const pending = new Promise<{ ok: true; data: { html: string } }>((r) => { resolve = r; });
    setAttachmentBridge(makeBridge(() => pending));
    renderChips([htmlRef()]);

    fireEvent.click(screen.getByRole('button', { name: '预览 上线公告.html' }));
    await screen.findByRole('dialog', { name: '上线公告.html' });
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByRole('dialog')).toBeNull();
    resolve({ ok: true, data: { html: OK_HTML } });
    await Promise.resolve();
    await Promise.resolve();
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('uses four locales for 预览, the failure line and the close button', async () => {
    const table: Array<[Locale, string, string, string]> = [
      ['zh-CN', '预览', '打不开这个文件', '关闭'],
      ['zh-TW', '預覽', '打不開這個檔案', '關閉'],
      ['ja', 'プレビュー', 'このファイルを開けません', '閉じる'],
      ['en', 'Preview', "Can't open this file", 'Close'],
    ];
    for (const [locale, label, failed, close] of table) {
      setAttachmentBridge(makeBridge(async () => ({ ok: false, code: 'NOT_PREVIEW' })));
      renderChips([htmlRef()], { locale });
      fireEvent.click(screen.getByRole('button', { name: `${label} 上线公告.html` }));
      const dialog = await screen.findByRole('dialog', { name: '上线公告.html' });
      expect(within(dialog).getByRole('button', { name: close })).toBeTruthy();
      expect(await within(dialog).findByText(failed)).toBeTruthy();
      cleanup();
    }
  });

  it('demo bridge previews html/htm and rejects other extensions', async () => {
    const bridge = createDemoAttachments();
    setAttachmentBridge(bridge);
    await expect(bridge.preview!({ id: 'demo-5', ext: 'html' })).resolves.toEqual({
      ok: true,
      data: { html: expect.stringContaining('上线公告') },
    });
    await expect(bridge.preview!({ id: 'demo-5', ext: 'htm' })).resolves.toEqual({
      ok: true,
      data: { html: expect.any(String) },
    });
    await expect(bridge.preview!({ id: 'demo-1', ext: 'docx' })).resolves.toEqual({ ok: false, code: 'NOT_PREVIEW' });
    await expect(bridge.preview!({ id: 'demo-3', ext: 'png' })).resolves.toEqual({ ok: false, code: 'NOT_PREVIEW' });

    renderChips([htmlRef()]);
    fireEvent.click(screen.getByRole('button', { name: '预览 上线公告.html' }));
    const dialog = await screen.findByRole('dialog', { name: '上线公告.html' });
    await waitFor(() => expect(dialog.querySelector('iframe')?.getAttribute('srcdoc')).toContain('上线公告'));
  });
});
