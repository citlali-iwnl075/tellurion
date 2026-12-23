import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, configure, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { I18nProvider, useI18n } from '@/i18n';
import { AttachmentChips } from '@/components/AttachmentChips';
import { AttachButton, useFileDrop } from '@/components/AttachButton';
import { QuoteBar, QuotedMessage } from '@/components/QuoteBar';
import {
  MAX_DRAFT_ATTACHMENTS,
  attachmentBridge,
  attachmentErrorKey,
  attachmentKindOf,
  createDemoAttachments,
  fileNameExt,
  formatSize,
  middleTruncate,
  setAttachmentBridge,
  useAttachmentDraft,
  type AttachmentBridge,
  type AttachmentDraft,
  type AttachmentRef,
} from '@/lib/attachments';
import type { Result } from '@/lib/service';

configure({ asyncUtilTimeout: 2000 });

afterEach(() => {
  setAttachmentBridge(null);
  cleanup();
});

const wrapper = ({ children }: { children: ReactNode }) => <I18nProvider locale="zh-CN">{children}</I18nProvider>;

function ref(over: Partial<AttachmentRef> = {}): AttachmentRef {
  return { token: 't1', name: '笔记.md', ext: 'md', size: 3_480, kind: 'text', ...over };
}

function fakeBridge(over: Partial<AttachmentBridge> = {}) {
  let n = 0;
  const bridge: AttachmentBridge = {
    pick: vi.fn(async () => ({ ok: true as const, data: [ref({ token: `p${++n}` })] }) as Result<AttachmentRef[]>),
    addFile: vi.fn(async (file: File) =>
      ({ ok: true as const, data: ref({ token: `f${++n}`, name: file.name, size: file.size }) }) as Result<AttachmentRef>,
    ),
    discard: vi.fn(async () => ({ ok: true as const, data: { discarded: true } }) as Result<{ discarded: boolean }>),
    ...over,
  };
  setAttachmentBridge(bridge);
  return bridge;
}

/* -------------------------------------------------------------------------- */

describe('attachments helpers', () => {
  it('extracts the extension and picks an icon kind', () => {
    expect(fileNameExt('Report.DOCX')).toBe('docx');
    expect(fileNameExt('noext')).toBe('');
    expect(fileNameExt('.hidden')).toBe('');
    expect(attachmentKindOf('a.xlsx')).toBe('office');
    expect(attachmentKindOf('a.png')).toBe('image');
    expect(attachmentKindOf('a.md')).toBe('text');
  });

  it('formats sizes as B / KB / MB', () => {
    expect(formatSize(820)).toBe('820 B');
    expect(formatSize(3_480)).toBe('3.4 KB');
    expect(formatSize(48_320)).toBe('47 KB');
    expect(formatSize(1_572_864)).toBe('1.5 MB');
    expect(formatSize(20 * 1024 * 1024)).toBe('20 MB');
    expect(formatSize(-1)).toBe('');
  });

  it('shortens long names in the middle and keeps the extension', () => {
    const long = '季度报告（终稿）第三次修订版2026 最终确认版.docx';
    const short = middleTruncate(long, 20);
    expect(Array.from(short).length).toBeLessThanOrEqual(20);
    expect(short).toContain('…');
    expect(short.endsWith('.docx')).toBe(true);
    expect(middleTruncate('笔记.md', 26)).toBe('笔记.md');
  });

  it('maps error codes to plain-language keys with a fallback', () => {
    expect(attachmentErrorKey('TOO_MANY_ATTACHMENTS')).toBe('attach.error.TOO_MANY_ATTACHMENTS');
    expect(attachmentErrorKey('TOO_LARGE')).toBe('attach.error.TOO_LARGE');
    expect(attachmentErrorKey('UNSUPPORTED_TYPE')).toBe('attach.error.UNSUPPORTED_TYPE');
    expect(attachmentErrorKey('WHATEVER')).toBe('attach.error.other');
    expect(attachmentErrorKey(null)).toBe('attach.error.other');
  });

  it('demo bridge lists, adds and discards refs', async () => {
    setAttachmentBridge(createDemoAttachments());
    const bridge = attachmentBridge();
    expect(bridge).not.toBeNull();
    const picked = await bridge!.pick();
    expect(picked.ok).toBe(true);
    if (picked.ok) {
      expect(picked.data).toHaveLength(1);
      expect(picked.data[0]!.token).toBeTruthy();
      expect(picked.data[0]!.kind).toBe('office');
    }
    const added = await bridge!.addFile(new File(['hello'], 'photo.png'));
    expect(added.ok && added.data.kind).toBe('image');
    expect(await bridge!.discard('demo-1')).toEqual({ ok: true, data: { discarded: true } });
  });
});

/* -------------------------------------------------------------------------- */

describe('AttachmentChips', () => {
  const items = [
    ref({ token: 'a', name: '会议记录.docx', ext: 'docx', size: 48_320, kind: 'office' }),
    ref({ token: 'b', name: '设计稿.png', ext: 'png', size: 2_310_000, kind: 'image' }),
    ref({ token: 'c', name: '笔记.md', ext: 'md', size: 3_480, kind: 'text' }),
  ];

  it('renders one chip per attachment with kind, name and size', () => {
    const { container } = render(<AttachmentChips items={items} onRemove={() => {}} />, { wrapper });
    const chips = container.querySelectorAll('li.att-chip');
    expect(chips).toHaveLength(3);
    expect(Array.from(chips).map((c) => c.getAttribute('data-kind'))).toEqual(['office', 'image', 'text']);
    expect(screen.getByText('会议记录.docx')).toBeTruthy();
    expect(screen.getByText('47 KB')).toBeTruthy();
    expect(screen.getByText('2.2 MB')).toBeTruthy();
    expect(screen.getByText('3.4 KB')).toBeTruthy();
    // 图示是 SVG
    expect(container.querySelectorAll('li.att-chip svg')).toHaveLength(3);
  });

  it('truncates a long name in the middle but keeps the full name in title', () => {
    const long = '季度报告（终稿）第三次修订版2026 最终确认版.docx';
    render(<AttachmentChips items={[ref({ name: long, ext: 'docx', kind: 'office' })]} onRemove={() => {}} />, { wrapper });
    const nameEl = screen.getByTitle(long);
    expect(nameEl.textContent).toContain('…');
    expect(nameEl.textContent).not.toBe(long);
  });

  it('remove button has aria-label and calls onRemove with the token', () => {
    const onRemove = vi.fn();
    render(<AttachmentChips items={items} onRemove={onRemove} />, { wrapper });
    const btn = screen.getByRole('button', { name: '移除 设计稿.png' });
    fireEvent.click(btn);
    expect(onRemove).toHaveBeenCalledWith('b');
    expect(screen.getAllByRole('button')).toHaveLength(3);
  });

  it('read-only mode (no onRemove) has no remove buttons', () => {
    const { container } = render(<AttachmentChips items={items} />, { wrapper });
    expect(container.querySelectorAll('li.att-chip')).toHaveLength(3);
    expect(screen.queryAllByRole('button')).toHaveLength(0);
    expect(container.querySelector('ul.att-chips')!.className).toContain('att-chips-readonly');
  });

  it('renders nothing when there are no attachments', () => {
    const { container } = render(<AttachmentChips items={[]} onRemove={() => {}} />, { wrapper });
    expect(container.firstChild).toBeNull();
  });
});

/* -------------------------------------------------------------------------- */

describe('AttachButton', () => {
  it('returns null when there is no bridge', () => {
    setAttachmentBridge(null);
    const { container } = render(<AttachButton onPick={() => {}} />, { wrapper });
    expect(container.firstChild).toBeNull();
  });

  it('shows 「附件」 and calls onPick', async () => {
    fakeBridge();
    const onPick = vi.fn();
    render(<AttachButton onPick={onPick} />, { wrapper });
    const btn = screen.getByRole('button', { name: '附件' });
    fireEvent.click(btn);
    await waitFor(() => expect(onPick).toHaveBeenCalledTimes(1));
  });

  it('keeps the same text while busy and only disables', async () => {
    fakeBridge();
    let finish: () => void = () => {};
    const onPick = vi.fn(() => new Promise<void>((resolve) => (finish = resolve)));
    render(<AttachButton onPick={onPick} />, { wrapper });
    const btn = screen.getByRole('button', { name: '附件' }) as HTMLButtonElement;
    fireEvent.click(btn);
    await waitFor(() => expect(btn.disabled).toBe(true));
    expect(btn.textContent).toBe('附件');
    await act(async () => finish());
    await waitFor(() => expect(btn.disabled).toBe(false));
  });

  it('respects the disabled prop', () => {
    fakeBridge();
    render(<AttachButton onPick={() => {}} disabled />, { wrapper });
    expect((screen.getByRole('button', { name: '附件' }) as HTMLButtonElement).disabled).toBe(true);
  });
});

/* -------------------------------------------------------------------------- */

describe('useFileDrop', () => {
  function DropHost({ onFiles }: { onFiles: (files: File[]) => void }) {
    const { dragging, dropProps } = useFileDrop(onFiles);
    return (
      <div data-testid="zone" className={dragging ? 'att-drop-over' : 'zone'} {...dropProps}>
        zone
      </div>
    );
  }

  it('hands dropped files to onFiles', async () => {
    const onFiles = vi.fn();
    render(<DropHost onFiles={onFiles} />, { wrapper });
    const zone = screen.getByTestId('zone');
    const file = new File(['hello'], 'notes.txt', { type: 'text/plain' });
    const notPrevented = fireEvent.drop(zone, { dataTransfer: { files: [file], types: ['Files'] } });
    expect(notPrevented).toBe(false);
    await waitFor(() => expect(onFiles).toHaveBeenCalledTimes(1));
    expect(onFiles.mock.calls[0]![0]).toHaveLength(1);
    expect((onFiles.mock.calls[0]![0] as File[])[0]!.name).toBe('notes.txt');
  });

  it('toggles dragging on dragenter / dragleave / drop and highlights with att-drop-over', () => {
    const onFiles = vi.fn();
    render(<DropHost onFiles={onFiles} />, { wrapper });
    const zone = screen.getByTestId('zone');
    fireEvent.dragEnter(zone, { dataTransfer: { types: ['Files'], files: [] } });
    expect(zone.className).toContain('att-drop-over');
    fireEvent.dragLeave(zone, { dataTransfer: { types: ['Files'], files: [] } });
    expect(zone.className).not.toContain('att-drop-over');
    fireEvent.dragEnter(zone, { dataTransfer: { types: ['Files'], files: [] } });
    fireEvent.drop(zone, { dataTransfer: { files: [], types: ['Files'] } });
    expect(zone.className).not.toContain('att-drop-over');
  });

  it('ignores dropped text (no Files type)', () => {
    const onFiles = vi.fn();
    render(<DropHost onFiles={onFiles} />, { wrapper });
    const zone = screen.getByTestId('zone');
    fireEvent.dragEnter(zone, { dataTransfer: { types: ['text/plain'], files: [] } });
    expect(zone.className).not.toContain('att-drop-over');
  });

  it('picks up pasted files (screenshot) and leaves plain text pastes alone', async () => {
    const onFiles = vi.fn();
    render(<DropHost onFiles={onFiles} />, { wrapper });
    const zone = screen.getByTestId('zone');
    const textNotPrevented = fireEvent.paste(zone, { clipboardData: { files: [], getData: () => 'hello' } });
    expect(textNotPrevented).toBe(true);
    expect(onFiles).not.toHaveBeenCalled();

    const shot = new File(['png'], 'screenshot.png', { type: 'image/png' });
    const notPrevented = fireEvent.paste(zone, { clipboardData: { files: [shot] } });
    expect(notPrevented).toBe(false);
    await waitFor(() => expect(onFiles).toHaveBeenCalledTimes(1));
    expect((onFiles.mock.calls[0]![0] as File[])[0]!.name).toBe('screenshot.png');
  });

  it('picks up a Windows screenshot that is only in clipboardData.items (S348)', async () => {
    const onFiles = vi.fn();
    render(<DropHost onFiles={onFiles} />, { wrapper });
    const zone = screen.getByTestId('zone');
    const shot = new File(['png'], 'image.png', { type: 'image/png' });
    // Chromium often exposes the clipboard image through items only and leaves files empty.
    const notPrevented = fireEvent.paste(zone, {
      clipboardData: {
        files: [],
        items: [{ kind: 'file', type: 'image/png', getAsFile: () => shot }],
        getData: () => '',
      },
    });
    expect(notPrevented).toBe(false);
    await waitFor(() => expect(onFiles).toHaveBeenCalledTimes(1));
    expect((onFiles.mock.calls[0]![0] as File[]).map((f) => f.name)).toEqual(['image.png']);
  });

  it('takes only file items from a mixed clipboard (text item ignored) and still pastes plain text as text', async () => {
    const onFiles = vi.fn();
    render(<DropHost onFiles={onFiles} />, { wrapper });
    const zone = screen.getByTestId('zone');
    const textItems = {
      clipboardData: {
        files: [],
        items: [{ kind: 'string', type: 'text/plain', getAsFile: () => null }],
        getData: () => 'hello',
      },
    };
    expect(fireEvent.paste(zone, textItems)).toBe(true);
    expect(onFiles).not.toHaveBeenCalled();

    const shot = new File(['png'], 'image.png', { type: 'image/png' });
    const mixed = {
      clipboardData: {
        files: [new File(['other'], 'ignored.png', { type: 'image/png' })],
        items: [
          { kind: 'string', type: 'text/plain', getAsFile: () => null },
          { kind: 'file', type: 'image/png', getAsFile: () => shot },
        ],
        getData: () => 'hello',
      },
    };
    expect(fireEvent.paste(zone, mixed)).toBe(false);
    await waitFor(() => expect(onFiles).toHaveBeenCalledTimes(1));
    expect((onFiles.mock.calls[0]![0] as File[]).map((f) => f.name)).toEqual(['image.png']);
  });
});

/* -------------------------------------------------------------------------- */

describe('useAttachmentDraft', () => {
  function DraftHost({ latest }: { latest: { current: AttachmentDraft | null } }) {
    const draft = useAttachmentDraft();
    const { t } = useI18n();
    latest.current = draft;
    return (
      <div>
        <AttachmentChips items={draft.items} onRemove={draft.remove} />
        {draft.error && (
          <p className="att-error" role="alert">
            {t(attachmentErrorKey(draft.error))}
          </p>
        )}
      </div>
    );
  }
  const renderDraft = () => {
    const latest: { current: AttachmentDraft | null } = { current: null };
    render(<DraftHost latest={latest} />, { wrapper });
    const draft = () => latest.current!;
    return { draft };
  };

  it('adds files via addFile, rejects the 6th with plain-language copy', async () => {
    const bridge = fakeBridge();
    const { draft } = renderDraft();
    const files = ['a.txt', 'b.txt', 'c.txt', 'd.txt', 'e.txt'].map((n) => new File(['x'], n));
    await act(async () => {
      await draft().addFiles(files);
    });
    expect(draft().items).toHaveLength(MAX_DRAFT_ATTACHMENTS);
    expect(draft().error).toBeNull();
    expect(bridge.addFile).toHaveBeenCalledTimes(5);
    expect(screen.getAllByRole('button', { name: /^移除 / })).toHaveLength(5);

    await act(async () => {
      await draft().addFiles([new File(['x'], 'f.txt')]);
    });
    expect(draft().items).toHaveLength(5);
    expect(bridge.addFile).toHaveBeenCalledTimes(5);
    expect(draft().error).toBe('TOO_MANY_ATTACHMENTS');
    expect(screen.getByRole('alert').textContent).toBe('一条消息最多 5 个附件');
  });

  it('remove drops the chip and calls discard with its token', async () => {
    const bridge = fakeBridge();
    const { draft } = renderDraft();
    await act(async () => {
      await draft().addFiles([new File(['x'], 'a.txt'), new File(['x'], 'b.txt')]);
    });
    const first = draft().items[0]!;
    fireEvent.click(screen.getByRole('button', { name: '移除 a.txt' }));
    expect(draft().items.map((i) => i.name)).toEqual(['b.txt']);
    expect(bridge.discard).toHaveBeenCalledWith(first.token);
    expect(screen.queryByRole('button', { name: '移除 a.txt' })).toBeNull();
  });

  it('shows plain-language copy for TOO_LARGE, UNSUPPORTED_TYPE and a generic fallback', async () => {
    fakeBridge({
      addFile: vi
        .fn()
        .mockResolvedValueOnce({ ok: false, code: 'TOO_LARGE' })
        .mockResolvedValueOnce({ ok: false, code: 'UNSUPPORTED_TYPE' })
        .mockResolvedValueOnce({ ok: false, code: 'SOMETHING_NEW' }),
    });
    const { draft } = renderDraft();
    await act(async () => {
      await draft().addFiles([new File(['x'], 'big.pdf')]);
    });
    expect(draft().error).toBe('TOO_LARGE');
    expect(screen.getByRole('alert').textContent).toBe('文件超过 20 MB');

    await act(async () => {
      await draft().addFiles([new File(['x'], 'app.exe')]);
    });
    expect(screen.getByRole('alert').textContent).toBe('不支持这种文件');

    await act(async () => {
      await draft().addFiles([new File(['x'], 'weird.bin')]);
    });
    expect(screen.getByRole('alert').textContent).toBe('附件没有加上，再试一次');
  });

  it('a throwing bridge becomes the generic fallback instead of crashing', async () => {
    fakeBridge({
      addFile: vi.fn(async () => {
        throw new Error('bridge gone');
      }),
    });
    const { draft } = renderDraft();
    await act(async () => {
      await draft().addFiles([new File(['x'], 'a.txt')]);
    });
    expect(draft().items).toHaveLength(0);
    expect(screen.getByRole('alert').textContent).toBe('附件没有加上，再试一次');
  });

  it('pick adds refs, trims to the limit and discards overflow', async () => {
    const picked = Array.from({ length: 4 }, (_, i) => ref({ token: `k${i}`, name: `f${i}.md` }));
    const bridge = fakeBridge({
      pick: vi.fn(async () => ({ ok: true as const, data: picked }) as Result<AttachmentRef[]>),
      addFile: vi.fn(async (file: File) => ({ ok: true as const, data: ref({ token: `x-${file.name}`, name: file.name }) }) as Result<AttachmentRef>),
    });
    const { draft } = renderDraft();
    await act(async () => {
      await draft().addFiles([new File(['x'], 'a.txt'), new File(['x'], 'b.txt'), new File(['x'], 'c.txt')]);
    });
    expect(draft().items).toHaveLength(3);
    await act(async () => {
      await draft().pick();
    });
    expect(draft().items).toHaveLength(5);
    expect(draft().error).toBe('TOO_MANY_ATTACHMENTS');
    expect(bridge.discard).toHaveBeenCalledWith('k2');
    expect(bridge.discard).toHaveBeenCalledWith('k3');
  });

  it('pick cancel clears the error, other pick failures show their code', async () => {
    fakeBridge({ pick: vi.fn(async () => ({ ok: false as const, code: 'DIALOG_FAILED' }) as Result<AttachmentRef[]>) });
    const { draft } = renderDraft();
    await act(async () => {
      await draft().pick();
    });
    expect(screen.getByRole('alert').textContent).toBe('打不开选文件的窗口');

    fakeBridge({ pick: vi.fn(async () => ({ ok: false as const, code: 'CANCELLED' }) as Result<AttachmentRef[]>) });
    await act(async () => {
      await draft().pick();
    });
    expect(draft().error).toBeNull();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('clear removes everything and discards all tokens', async () => {
    const bridge = fakeBridge();
    const { draft } = renderDraft();
    await act(async () => {
      await draft().addFiles([new File(['x'], 'a.txt'), new File(['x'], 'b.txt')]);
    });
    const tokens = draft().items.map((i) => i.token);
    act(() => draft().clear());
    expect(draft().items).toHaveLength(0);
    for (const token of tokens) expect(bridge.discard).toHaveBeenCalledWith(token);
  });
});

/* -------------------------------------------------------------------------- */

describe('QuoteBar', () => {
  const quote = { authorName: '小克', text: '请把这段\n  改成两行截断。' };

  it('shows 「回复 作者」 and the collapsed quoted text', () => {
    render(<QuoteBar quote={quote} onCancel={() => {}} />, { wrapper });
    expect(screen.getByText('回复 小克')).toBeTruthy();
    expect(screen.getByText('请把这段 改成两行截断。')).toBeTruthy();
    // 没有 onJump 时原文不是按钮
    expect(screen.queryByRole('button', { name: '请把这段 改成两行截断。' })).toBeNull();
  });

  it('× and Esc both cancel the quote', () => {
    const onCancel = vi.fn();
    render(<QuoteBar quote={quote} onCancel={onCancel} />, { wrapper });
    fireEvent.click(screen.getByRole('button', { name: '取消引用' }));
    expect(onCancel).toHaveBeenCalledTimes(1);
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(onCancel).toHaveBeenCalledTimes(2);
  });

  it('other keys do not cancel', () => {
    const onCancel = vi.fn();
    render(<QuoteBar quote={quote} onCancel={onCancel} />, { wrapper });
    fireEvent.keyDown(window, { key: 'a' });
    fireEvent.keyDown(window, { key: 'Enter' });
    expect(onCancel).not.toHaveBeenCalled();
  });

  it('clicking the quoted text jumps when onJump is given', () => {
    const onJump = vi.fn();
    render(<QuoteBar quote={quote} onCancel={() => {}} onJump={onJump} />, { wrapper });
    fireEvent.click(screen.getByRole('button', { name: '请把这段 改成两行截断。' }));
    expect(onJump).toHaveBeenCalledTimes(1);
  });

  it('shows （没有文字） and the attachment count for attachment-only quotes', () => {
    render(<QuoteBar quote={{ authorName: '一号', text: '   ', attachmentCount: 2 }} onCancel={() => {}} />, { wrapper });
    expect(screen.getByText('回复 一号')).toBeTruthy();
    expect(screen.getByText('（没有文字） · 2 个附件')).toBeTruthy();
  });

  it('stops listening for Esc after unmount', () => {
    const onCancel = vi.fn();
    const { unmount } = render(<QuoteBar quote={quote} onCancel={onCancel} />, { wrapper });
    unmount();
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(onCancel).not.toHaveBeenCalled();
  });
});

/* -------------------------------------------------------------------------- */

describe('QuotedMessage', () => {
  const quote = { authorName: '小克', text: '上一则讯息的内容' };

  it('renders the author and text as a non-button card without onJump', () => {
    const { container } = render(<QuotedMessage quote={quote} />, { wrapper });
    expect(screen.getByText('小克')).toBeTruthy();
    expect(screen.getByText('上一则讯息的内容')).toBeTruthy();
    expect(screen.queryByRole('button')).toBeNull();
    expect(container.querySelector('.quote-card')).toBeTruthy();
    expect(container.querySelector('.quote-card-clickable')).toBeNull();
  });

  it('is clickable when onJump is given', () => {
    const onJump = vi.fn();
    const { container } = render(<QuotedMessage quote={quote} onJump={onJump} />, { wrapper });
    const card = screen.getByRole('button', { name: /上一则讯息的内容/ });
    expect(container.querySelector('.quote-card-clickable')).toBeTruthy();
    fireEvent.click(card);
    expect(onJump).toHaveBeenCalledTimes(1);
  });
});
