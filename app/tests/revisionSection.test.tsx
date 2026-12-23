// S294 (#108): revision section in the team drawer "提交" tab — file list, versions,
// compare diff (+/− and folding), restore / snapshot feedback and error wording.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { I18nProvider } from '@/i18n';
import { RevisionSection } from '@/screens/team/RevisionSection';
import type {
  RevisionBridge,
  RevisionDiffLine,
  RevisionErrorCode,
  RevisionFile,
  RevisionMeta,
  RevisionRestoreData,
  RevisionSnapshotData,
} from '../src/shared/revisions/types';

function meta(id: string, time: number, source: RevisionMeta['source'] = 'agent', note?: string): RevisionMeta {
  return { id, time, size: 10, sha256: 'a'.repeat(64), source, ...(note ? { note } : {}) };
}

interface Fake {
  bridge: RevisionBridge;
  calls: {
    files: number;
    pick: number;
    list: Array<[string, string]>;
    snapshot: Array<[string, string]>;
    diff: Array<[string, string, string, string | null]>;
    restore: Array<[string, string, string]>;
  };
}

function fakeBridge(over: Partial<RevisionBridge> = {}): Fake {
  const calls: Fake['calls'] = { files: 0, pick: 0, list: [], snapshot: [], diff: [], restore: [] };
  const now = Date.now();
  const bridge: RevisionBridge = {
    files: vi.fn(async () => {
      calls.files++;
      const list: RevisionFile[] = [
        { relativePath: '报表.xlsx', count: 2, latest: meta('r2', now - 2 * 60000) },
      ];
      return { ok: true as const, data: list };
    }),
    pick: vi.fn(async () => {
      calls.pick++;
      return { ok: true as const, data: null };
    }),
    list: vi.fn(async (channelId: string, relativePath: string) => {
      calls.list.push([channelId, relativePath]);
      return {
        ok: true as const,
        data: [
          meta('r1', now - 3600000, 'user', '手改格式'),
          meta('r2', now - 2 * 60000, 'agent'),
        ],
      };
    }),
    snapshot: vi.fn(async (channelId: string, relativePath: string) => {
      calls.snapshot.push([channelId, relativePath]);
      const data: RevisionSnapshotData = { entry: meta('r2', now - 60000), created: false };
      return { ok: true as const, data };
    }),
    diff: vi.fn(async (channelId: string, relativePath: string, idA: string, idB: string | null) => {
      calls.diff.push([channelId, relativePath, idA, idB]);
      const lines: RevisionDiffLine[] = [
        { type: 'same', text: 's1', section: { sheet: 'Sheet1' } },
        { type: 'same', text: 's2', section: { sheet: 'Sheet1' } },
        { type: 'same', text: 's3', section: { sheet: 'Sheet1' } },
        { type: 'same', text: 's4', section: { sheet: 'Sheet1' } },
        { type: 'add', text: '新增行', section: { sheet: 'Sheet1' } },
        { type: 'del', text: '删掉行', section: { sheet: 'Sheet1' } },
        { type: 'same', text: 't1', section: { sheet: 'Sheet2' } },
      ];
      return { ok: true as const, data: lines };
    }),
    restore: vi.fn(async (channelId: string, relativePath: string, id: string) => {
      calls.restore.push([channelId, relativePath, id]);
      const data: RevisionRestoreData = { before: meta('b1', now), restored: meta('r3', now, 'restore') };
      return { ok: true as const, data };
    }),
    ...over,
  };
  return { bridge, calls };
}

function mount(bridge: RevisionBridge | undefined, channelId = 'ch1') {
  (window as unknown as { tellurion?: unknown }).tellurion = bridge === undefined ? {} : { revisions: bridge };
  return render(
    <I18nProvider locale="zh-CN">
      <RevisionSection channelId={channelId} />
    </I18nProvider>
  );
}

function fail(code: RevisionErrorCode) {
  return { ok: false as const, code };
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  delete (window as unknown as { tellurion?: unknown }).tellurion;
});

describe('S294 RevisionSection', () => {
  it('renders nothing when host().revisions is missing (web / phone)', () => {
    const a = mount(undefined);
    expect(a.container.querySelector('[data-testid="revision-section"]')).toBeNull();
    cleanup();
    delete (window as unknown as { tellurion?: unknown }).tellurion;
    const b = render(
      <I18nProvider locale="zh-CN">
        <RevisionSection channelId="ch1" />
      </I18nProvider>
    );
    expect(b.container.querySelector('[data-testid="revision-section"]')).toBeNull();
  });

  it('lists saved files on mount with the version count and latest time', async () => {
    const f = fakeBridge();
    mount(f.bridge);
    await waitFor(() => expect(screen.getByText('报表.xlsx')).toBeTruthy());
    expect(screen.getByText('文件版本')).toBeTruthy();
    expect(screen.getByRole('button', { name: '选择文件' })).toBeTruthy();
    expect(screen.getByText(/2 个版本/)).toBeTruthy();
    expect(screen.getByText(/2 分钟前/)).toBeTruthy();
    expect(f.calls.files).toBe(1);
  });

  it('shows the empty line plus the pick button when no file has versions', async () => {
    const f = fakeBridge({ files: vi.fn(async () => ({ ok: true as const, data: [] as RevisionFile[] })) });
    mount(f.bridge);
    await waitFor(() => expect(screen.getByText('还没有留过版本的文件')).toBeTruthy());
    expect(screen.getByRole('button', { name: '选择文件' })).toBeTruthy();
  });

  it('does nothing when the file picker is cancelled', async () => {
    const f = fakeBridge();
    mount(f.bridge);
    await waitFor(() => expect(screen.getByText('报表.xlsx')).toBeTruthy());
    fireEvent.click(screen.getByRole('button', { name: '选择文件' }));
    await waitFor(() => expect(f.calls.pick).toBe(1));
    expect(f.calls.list).toHaveLength(0);
    expect(screen.queryByTestId('revision-panel')).toBeNull();
    expect(screen.getByText('报表.xlsx')).toBeTruthy();
  });

  it('opens the picked file version list, newest first, with source and note', async () => {
    const f = fakeBridge({ pick: vi.fn(async () => ({ ok: true as const, data: '报表.xlsx' })) });
    mount(f.bridge);
    await waitFor(() => expect(screen.getByText('报表.xlsx')).toBeTruthy());
    fireEvent.click(screen.getByRole('button', { name: '选择文件' }));
    await waitFor(() => expect(screen.getByTestId('revision-panel')).toBeTruthy());
    expect(f.calls.list).toEqual([['ch1', '报表.xlsx']]);
    const rows = Array.from(document.querySelectorAll('.rev-version')) as HTMLElement[];
    expect(rows).toHaveLength(2);
    expect(rows[0].textContent).toContain('伙伴改动前');
    expect(rows[1].textContent).toContain('手动留存');
    expect(rows[1].textContent).toContain('手改格式');
    expect(screen.getByRole('button', { name: '留存当前版本' })).toBeTruthy();
    expect(screen.getAllByRole('button', { name: '和现在比较' })).toHaveLength(2);
    expect(screen.getAllByRole('button', { name: '还原到这版' })).toHaveLength(2);
  });

  it('S299: version rows show a clock time so several "just now" versions stay distinguishable', async () => {
    const base = new Date();
    base.setHours(12, 0, 0, 0);
    vi.spyOn(Date, 'now').mockReturnValue(base.getTime() + 60000);
    const f = fakeBridge({
      pick: vi.fn(async () => ({ ok: true as const, data: '报表.xlsx' })),
      list: vi.fn(async () => ({
        ok: true as const,
        data: [meta('a', base.getTime() + 5000, 'user'), meta('b', base.getTime() + 20000, 'restore')],
      })),
    });
    mount(f.bridge);
    await waitFor(() => expect(screen.getByText('报表.xlsx')).toBeTruthy());
    fireEvent.click(screen.getByRole('button', { name: '选择文件' }));
    await waitFor(() => expect(document.querySelectorAll('.rev-version')).toHaveLength(2));
    const stamps = Array.from(document.querySelectorAll('.rev-version-time')).map((el) => el.textContent ?? '');
    expect(stamps[0]).toMatch(/12:00:20/);
    expect(stamps[1]).toMatch(/12:00:05/);
    expect(stamps.join(' ')).not.toContain('刚刚');
  });

  it('disables action buttons while an operation is in flight', async () => {
    const now = Date.now();
    let release: (v: unknown) => void = () => {};
    const pending = new Promise((r) => {
      release = r;
    });
    const f = fakeBridge({
      list: vi.fn(async () => {
        await pending;
        return { ok: true as const, data: [meta('r1', now - 60000, 'user')] };
      }),
    });
    mount(f.bridge);
    await waitFor(() => expect(screen.getByText('报表.xlsx')).toBeTruthy());
    fireEvent.click(screen.getByRole('button', { name: /报表\.xlsx/ }));
    await waitFor(() => expect((screen.getByRole('button', { name: '选择文件' }) as HTMLButtonElement).disabled).toBe(true));
    expect((screen.getByRole('button', { name: /报表\.xlsx/ }) as HTMLButtonElement).disabled).toBe(true);
    release(undefined);
    await waitFor(() => expect(screen.getByText('手动留存')).toBeTruthy());
    expect((screen.getByRole('button', { name: '选择文件' }) as HTMLButtonElement).disabled).toBe(false);
  });

  it('compare with current renders + / − lines, section markers and folds more than 3 same lines', async () => {
    const f = fakeBridge();
    mount(f.bridge);
    await waitFor(() => expect(screen.getByText('报表.xlsx')).toBeTruthy());
    fireEvent.click(screen.getByRole('button', { name: /报表\.xlsx/ }));
    await waitFor(() => expect(screen.getAllByRole('button', { name: '和现在比较' })).toHaveLength(2));
    fireEvent.click(screen.getAllByRole('button', { name: '和现在比较' })[0]);
    await waitFor(() => expect(screen.getByTestId('revision-diff')).toBeTruthy());
    // diff(id, null)
    expect(f.calls.diff).toEqual([['ch1', '报表.xlsx', 'r2', null]]);
    const markers = Array.from(document.querySelectorAll('.rev-marker')) as HTMLElement[];
    expect(markers.map((m) => m.textContent)).toEqual(['工作表 Sheet1', '工作表 Sheet2']);
    // 4 unchanged lines collapse into one fold
    const fold = screen.getByRole('button', { name: '… 4 行没变 …' });
    expect(screen.queryByText('s1')).toBeNull();
    expect(screen.queryByText('s4')).toBeNull();
    fireEvent.click(fold);
    expect(screen.getByText('s1')).toBeTruthy();
    expect(screen.getByText('s4')).toBeTruthy();
    const add = screen.getByText('新增行').closest('.rev-line') as HTMLElement;
    expect(add.className).toContain('rev-line-add');
    expect(add.querySelector('.rev-sign')!.textContent).toBe('+');
    const del = screen.getByText('删掉行').closest('.rev-line') as HTMLElement;
    expect(del.className).toContain('rev-line-del');
    expect(del.querySelector('.rev-sign')!.textContent).toBe('−');
    expect(screen.getByText('t1')).toBeTruthy();
  });

  it('shows "和现在的内容一样" when the diff has no changes and no marker for docx line sections', async () => {
    const lines: RevisionDiffLine[] = [
      { type: 'same', text: 'doc line', section: { line: 1 } },
      { type: 'same', text: 'doc line 2', section: { line: 1 } },
    ];
    const f = fakeBridge({ diff: vi.fn(async () => ({ ok: true as const, data: lines })) });
    mount(f.bridge);
    await waitFor(() => expect(screen.getByText('报表.xlsx')).toBeTruthy());
    fireEvent.click(screen.getByRole('button', { name: /报表\.xlsx/ }));
    await waitFor(() => expect(screen.getAllByRole('button', { name: '和现在比较' })).toHaveLength(2));
    fireEvent.click(screen.getAllByRole('button', { name: '和现在比较' })[0]);
    await waitFor(() => expect(screen.getByText('和现在的内容一样')).toBeTruthy());
    expect(document.querySelector('.rev-marker')).toBeNull();

    // docx diff with a change still has no section marker
    const changed: RevisionDiffLine[] = [
      { type: 'same', text: 'doc line', section: { line: 1 } },
      { type: 'add', text: 'doc add', section: { line: 1 } },
    ];
    const g = fakeBridge({ diff: vi.fn(async () => ({ ok: true as const, data: changed })) });
    cleanup();
    mount(g.bridge);
    await waitFor(() => expect(screen.getByText('报表.xlsx')).toBeTruthy());
    fireEvent.click(screen.getByRole('button', { name: /报表\.xlsx/ }));
    await waitFor(() => expect(screen.getAllByRole('button', { name: '和现在比较' })).toHaveLength(2));
    fireEvent.click(screen.getAllByRole('button', { name: '和现在比较' })[0]);
    await waitFor(() => expect(screen.getByText('doc add')).toBeTruthy());
    expect(document.querySelector('.rev-marker')).toBeNull();
  });

  it('shows a slide marker for pptx sections', async () => {
    const lines: RevisionDiffLine[] = [
      { type: 'same', text: 'slide a', section: { slide: 2 } },
      { type: 'del', text: 'slide gone', section: { slide: 2 } },
    ];
    const f = fakeBridge({ diff: vi.fn(async () => ({ ok: true as const, data: lines })) });
    mount(f.bridge);
    await waitFor(() => expect(screen.getByText('报表.xlsx')).toBeTruthy());
    fireEvent.click(screen.getByRole('button', { name: /报表\.xlsx/ }));
    await waitFor(() => expect(screen.getAllByRole('button', { name: '和现在比较' })).toHaveLength(2));
    fireEvent.click(screen.getAllByRole('button', { name: '和现在比较' })[0]);
    await waitFor(() => expect(screen.getByText('第 2 张幻灯片')).toBeTruthy());
  });

  it('snapshot with created=false shows the "same as latest" hint', async () => {
    const f = fakeBridge();
    mount(f.bridge);
    await waitFor(() => expect(screen.getByText('报表.xlsx')).toBeTruthy());
    fireEvent.click(screen.getByRole('button', { name: /报表\.xlsx/ }));
    await waitFor(() => expect(screen.getByRole('button', { name: '留存当前版本' })).toBeTruthy());
    fireEvent.click(screen.getByRole('button', { name: '留存当前版本' }));
    await waitFor(() => expect(screen.getByText('和最新版本一样，没有另存')).toBeTruthy());
    expect(f.calls.snapshot).toEqual([['ch1', '报表.xlsx']]);
    expect(f.calls.list).toHaveLength(1); // unchanged -> no extra list
  });


  it('ignores a late file list from a channel that is no longer visible', async () => {
    let finish!: (value: { ok: true; data: RevisionFile[] }) => void;
    const oldRoom = new Promise<{ ok: true; data: RevisionFile[] }>(resolve => { finish = resolve; });
    const f = fakeBridge({ files: async id => id === 'ch1' ? oldRoom : {
      ok: true, data: [{ relativePath: '当前频道.xlsx', count: 1, latest: meta('new', Date.now()) }],
    } });
    const view = mount(f.bridge);
    view.rerender(<I18nProvider locale="zh-CN"><RevisionSection channelId="ch2" /></I18nProvider>);
    expect(await screen.findByText('当前频道.xlsx')).toBeTruthy();
    await act(async () => {
      finish({ ok: true, data: [{ relativePath: '旧频道.docx', count: 1, latest: meta('old', Date.now()) }] });
      await oldRoom;
    });
    expect(screen.queryByText('旧频道.docx')).toBeNull();
    expect(screen.getByText('当前频道.xlsx')).toBeTruthy();
  });

  it.each(['restore', 'snapshot', 'compare', 'changed', 'cancel'] as const)(
    'keeps an existing comparison only on a cancelled restore (%s)', async operation => {
      const f = fakeBridge();
      if (operation === 'cancel' || operation === 'changed') {
        f.bridge.restore = async () => fail(operation === 'cancel' ? 'CANCELLED' : 'CHANGED');
      }
      if (operation === 'snapshot') {
        f.bridge.snapshot = async () => ({ ok: true, data: { entry: meta('r3', Date.now(), 'user'), created: true } });
      }
      mount(f.bridge);
      fireEvent.click(await screen.findByRole('button', { name: /报表\.xlsx/ }));
      const compare = (await screen.findAllByRole('button', { name: '和现在比较' }))[0];
      fireEvent.click(compare);
      expect(await screen.findByTestId('revision-diff')).toBeTruthy();
      if (operation === 'compare') {
        f.bridge.diff = async () => fail('NOT_FOUND');
        fireEvent.click(compare);
      } else if (operation === 'snapshot') {
        fireEvent.click(screen.getByRole('button', { name: '留存当前版本' }));
      } else {
        fireEvent.click(screen.getAllByRole('button', { name: '还原到这版' })[0]);
      }
      await waitFor(() => expect((compare as HTMLButtonElement).disabled).toBe(false));
      if (operation === 'cancel') expect(screen.getByTestId('revision-diff')).toBeTruthy();
      else expect(screen.queryByTestId('revision-diff')).toBeNull();
      if (operation === 'changed' || operation === 'compare') expect(screen.getByRole('alert')).toBeTruthy();
    }
  );

  it('restore CANCELLED shows no message and does not re-list', async () => {
    const f = fakeBridge();
    f.bridge.restore = vi.fn(async (channelId: string, relativePath: string, id: string) => {
      f.calls.restore.push([channelId, relativePath, id]);
      return fail('CANCELLED');
    });
    mount(f.bridge);
    await waitFor(() => expect(screen.getByText('报表.xlsx')).toBeTruthy());
    fireEvent.click(screen.getByRole('button', { name: /报表\.xlsx/ }));
    await waitFor(() => expect(screen.getAllByRole('button', { name: '还原到这版' })).toHaveLength(2));
    fireEvent.click(screen.getAllByRole('button', { name: '还原到这版' })[0]);
    await waitFor(() => expect(f.calls.restore).toHaveLength(1));
    expect(f.calls.restore[0]).toEqual(['ch1', '报表.xlsx', 'r2']);
    expect(screen.queryByText('已还原。还原前的内容也留了一份。')).toBeNull();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(f.calls.list).toHaveLength(1);
  });

  it('restore success shows the note and re-lists versions', async () => {
    const now = Date.now();
    const list = vi
      .fn()
      .mockResolvedValueOnce({ ok: true as const, data: [meta('r2', now - 2 * 60000, 'agent')] })
      .mockResolvedValue({
        ok: true as const,
        data: [meta('r3', now, 'restore'), meta('r2', now - 2 * 60000, 'agent')],
      });
    const f = fakeBridge();
    f.bridge.list = vi.fn(async (channelId: string, relativePath: string) => {
      f.calls.list.push([channelId, relativePath]);
      return list();
    });
    mount(f.bridge);
    await waitFor(() => expect(screen.getByText('报表.xlsx')).toBeTruthy());
    fireEvent.click(screen.getByRole('button', { name: /报表\.xlsx/ }));
    await waitFor(() => expect(screen.getAllByRole('button', { name: '还原到这版' })).toHaveLength(1));
    fireEvent.click(screen.getByRole('button', { name: '还原到这版' }));
    await waitFor(() => expect(screen.getByText('已还原。还原前的内容也留了一份。')).toBeTruthy());
    expect(f.calls.list).toHaveLength(2);
    const rows = Array.from(document.querySelectorAll('.rev-version')) as HTMLElement[];
    expect(rows).toHaveLength(2);
    expect(rows[0].textContent).toContain('还原');
  });

  it('maps error codes to a single line of wording (NO_WORKSPACE, FORBIDDEN, unknown)', async () => {
    const f = fakeBridge({ files: vi.fn(async () => fail('NO_WORKSPACE')) });
    mount(f.bridge);
    await waitFor(() => expect(screen.getByRole('alert').textContent).toBe('这个团队还没指定工作文件夹'));
    expect(screen.queryByText(/请重试/)).toBeNull();
    cleanup();

    const g = fakeBridge({ pick: vi.fn(async () => fail('FORBIDDEN')) });
    mount(g.bridge);
    await waitFor(() => expect(screen.getByText('报表.xlsx')).toBeTruthy());
    fireEvent.click(screen.getByRole('button', { name: '选择文件' }));
    await waitFor(() =>
      expect(screen.getByRole('alert').textContent).toBe('没有这个文件夹的权限，到团队设置里检查工作文件夹')
    );
    cleanup();

    const h = fakeBridge({ files: vi.fn(async () => fail('CORRUPT')) });
    mount(h.bridge);
    await waitFor(() => expect(screen.getByRole('alert').textContent).toBe('没成功，重新打开再试'));
  });
});
