import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, configure, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { I18nProvider } from '@/i18n';
import { KnowledgeCard } from '@/components/KnowledgeCard';
import { setKnowledgeBridge, type KnowledgeBridge, type KnowledgeHit, type KnowledgeRoot, type KnowledgeSkipReason } from '@/lib/knowledge';
import type { Result } from '@/lib/service';

configure({ asyncUtilTimeout: 3000 });

const ROOT: KnowledgeRoot = { id: 'r1', dir: 'D:\\Docs\\工作资料', name: '工作资料', addedAt: 1 };
const HITS: KnowledgeHit[] = [
  { name: '预算.xlsx', pe_id: 'r1', relative_path: '财务/预算.xlsx', locator: { sheet: '第三季' }, snippet: '第三季预算合计 128,000', score: 2 },
  { name: '汇报.pptx', pe_id: 'r1', relative_path: '汇报.pptx', locator: { slide: 4 }, snippet: '预算先按九成编列', score: 1 },
  { name: '记录.md', pe_id: 'r1', relative_path: '记录.md', locator: { line: 12 }, snippet: '预算再检讨', score: 0.5 },
];

function fakeKnowledge(initial: KnowledgeRoot[] = [ROOT]) {
  let roots = initial.slice();
  let release: (() => void) | null = null;
  const bridge = {
    roots: vi.fn(async () => ({ ok: true as const, data: roots.slice() })),
    addRoot: vi.fn(async () => {
      const root = { id: 'r2', dir: 'D:\\Projects\\产品文件', name: '产品文件', addedAt: 2 };
      roots = [...roots, root];
      return { ok: true as const, data: root };
    }),
    removeRoot: vi.fn(async (id: string) => {
      roots = roots.filter((r) => r.id !== id);
      return { ok: true as const, data: { id } };
    }),
    search: vi.fn(async (_q: string, _limit: number): Promise<Result<{ hits: KnowledgeHit[]; skipped: number; skippedReasons?: Partial<Record<KnowledgeSkipReason, number>> }>> => ({ ok: true, data: { hits: HITS, skipped: 2 } })),
    cancelSearch: vi.fn(async () => {
      release?.();
      return { ok: true as const, data: { cancelled: true } };
    }),
    /** Make the next search wait until cancelSearch is called, then report CANCELLED. */
    hangNextSearch() {
      bridge.search.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            release = () => resolve({ ok: false, code: 'CANCELLED' } as never);
          }),
      );
    },
  };
  setKnowledgeBridge(bridge as unknown as KnowledgeBridge);
  return bridge;
}

function mount() {
  return render(
    <I18nProvider locale="zh-CN">
      <KnowledgeCard />
    </I18nProvider>,
  );
}

describe('资料库卡 (办公三件套)', () => {
  afterEach(() => {
    cleanup();
    setKnowledgeBridge(null);
  });

  it('is absent without the knowledge bridge', () => {
    mount();
    expect(screen.queryByRole('heading', { name: '资料库' })).toBeNull();
  });

  it('lists folders; adding asks main to pick one (no path sent) and shows it', async () => {
    const bridge = fakeKnowledge();
    mount();
    expect(await screen.findByText('工作资料')).toBeTruthy();
    expect(screen.getByText('D:\\Docs\\工作资料')).toBeTruthy();
    const add = screen.getByRole('button', { name: '加入文件夹' });
    await waitFor(() => expect((add as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(add);
    expect(await screen.findByText('产品文件')).toBeTruthy();
    expect(bridge.addRoot).toHaveBeenCalledWith();
  });

  it('removes a folder by id', async () => {
    const bridge = fakeKnowledge();
    mount();
    const remove = await screen.findByRole('button', { name: '移除「工作资料」' });
    await waitFor(() => expect((remove as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(remove);
    await waitFor(() => expect(screen.queryByText('工作资料')).toBeNull());
    expect(bridge.removeRoot).toHaveBeenCalledWith('r1');
  });

  it('S86: the folder row is a single flex row (kb-row): path + remove stay together, the full path is in title', async () => {
    fakeKnowledge();
    mount();
    const remove = await screen.findByRole('button', { name: '移除「工作资料」' });
    const row = remove.closest('li')!;
    expect(row.classList.contains('kb-row')).toBe(true);
    expect(row.classList.contains('skills-row')).toBe(true);
    const body = row.querySelector('.kb-row-main') as HTMLElement;
    expect(body).toBeTruthy();
    expect(body.classList.contains('skills-body')).toBe(true);
    expect(body.contains(remove)).toBe(false);
    expect(remove.closest('.skills-action')!.parentElement).toBe(row);
    const dir = within(body).getByText('D:\\Docs\\工作资料');
    expect(dir.className).toBe('kb-dir');
    expect(dir.getAttribute('title')).toBe('D:\\Docs\\工作资料');
    expect(row.querySelector('.kb-row-main')!.textContent).toBe('工作资料D:\\Docs\\工作资料');
  });

  it('with no folders there is no search box', async () => {
    const bridge = fakeKnowledge([]);
    mount();
    await waitFor(() => expect(bridge.roots).toHaveBeenCalled());
    expect(screen.queryByRole('searchbox')).toBeNull();
    expect(screen.getByRole('button', { name: '加入文件夹' })).toBeTruthy();
  });

  it('searches and shows each hit with its file and place, plus the unread count', async () => {
    const bridge = fakeKnowledge();
    mount();
    const box = await screen.findByRole('searchbox', { name: '搜索资料库' });
    fireEvent.change(box, { target: { value: '  预算 ' } });
    fireEvent.click(screen.getByRole('button', { name: '搜索' }));
    await waitFor(() => expect(screen.getByText('财务/预算.xlsx')).toBeTruthy());
    expect(bridge.search).toHaveBeenCalledWith('预算', 10);
    const xlsx = screen.getByText('财务/预算.xlsx').closest('li')!;
    expect(within(xlsx).getByText('工作表「第三季」')).toBeTruthy();
    expect(within(xlsx).getByText('工作资料')).toBeTruthy();
    expect(within(screen.getByText('汇报.pptx').closest('li')!).getByText('第 4 页投影片')).toBeTruthy();
    expect(within(screen.getByText('记录.md').closest('li')!).getByText('第 12 行')).toBeTruthy();
    expect(screen.getByText('有 2 个文件读不了，没算进去')).toBeTruthy();
  });

  it('says so when nothing matches', async () => {
    const bridge = fakeKnowledge();
    bridge.search.mockResolvedValueOnce({ ok: true, data: { hits: [], skipped: 0 } });
    mount();
    fireEvent.change(await screen.findByRole('searchbox'), { target: { value: 'zzz' } });
    fireEvent.click(screen.getByRole('button', { name: '搜索' }));
    expect(await screen.findByText('没有找到相关内容')).toBeTruthy();
  });

  it('stop cancels the running search quietly', async () => {
    const bridge = fakeKnowledge();
    bridge.hangNextSearch();
    mount();
    fireEvent.change(await screen.findByRole('searchbox'), { target: { value: '预算' } });
    fireEvent.click(screen.getByRole('button', { name: '搜索' }));
    expect(await screen.findByText('正在搜索…')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '停止' }));
    await waitFor(() => expect(screen.queryByText('正在搜索…')).toBeNull());
    expect(bridge.cancelSearch).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.getByRole('button', { name: '搜索' })).toBeTruthy();
  });

  it('explains a full list and a bad location in plain words', async () => {
    const bridge = fakeKnowledge();
    bridge.addRoot.mockResolvedValueOnce({ ok: false, code: 'LIMIT' } as never).mockResolvedValueOnce({ ok: false, code: 'INVALID_PATH' } as never);
    mount();
    const add = await screen.findByRole('button', { name: '加入文件夹' });
    await waitFor(() => expect((add as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(add);
    expect(await screen.findByText('最多加入 20 个文件夹')).toBeTruthy();
    expect(screen.queryByRole('button', { name: '重试' })).toBeNull();
    await waitFor(() => expect((add as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(add);
    expect(await screen.findByText('这个位置不能加入，要选普通的文件夹')).toBeTruthy();
  });

  it('S426: says why skipped files were left out (encrypted / scanned / damaged PDF)', async () => {
    const bridge = fakeKnowledge();
    bridge.search.mockResolvedValueOnce({
      ok: true,
      data: {
        hits: HITS,
        skipped: 3,
        skippedReasons: { 'pdf-encrypted': 1, 'pdf-no-text': 1, 'pdf-corrupt': 1 },
      },
    });
    mount();
    fireEvent.change(await screen.findByRole('searchbox'), { target: { value: '预算' } });
    fireEvent.click(screen.getByRole('button', { name: '搜索' }));
    expect(await screen.findByText('1 个 PDF 有密码，读不了')).toBeTruthy();
    expect(screen.getByText('1 个 PDF 是扫描图片，没有文字可以读')).toBeTruthy();
    expect(screen.getByText('1 个 PDF 损坏，读不了')).toBeTruthy();
    const list = document.querySelector('.kb-skip-reasons') as HTMLElement;
    expect(list.querySelectorAll('li[data-reason]').length).toBe(3);
  });

  it('a cancelled folder picker says nothing', async () => {
    const bridge = fakeKnowledge();
    bridge.addRoot.mockResolvedValueOnce({ ok: false, code: 'CANCELLED' } as never);
    mount();
    const add = await screen.findByRole('button', { name: '加入文件夹' });
    await waitFor(() => expect((add as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(add);
    await waitFor(() => expect(bridge.roots).toHaveBeenCalledTimes(2));
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('S427 列表刷新重试不清掉添加文件夹的错误，也不重复添加', async () => {
    const bridge = fakeKnowledge();
    mount();
    await screen.findByText('工作资料');
    bridge.addRoot.mockResolvedValueOnce({ ok: false, code: 'LIMIT' } as never);
    bridge.roots.mockResolvedValueOnce({ ok: false, code: 'UNAVAILABLE' } as never);
    fireEvent.click(screen.getByRole('button', { name: '加入文件夹' }));
    fireEvent.click(await screen.findByRole('button', { name: '重试' }));
    await waitFor(() => expect(screen.queryByRole('button', { name: '重试' })).toBeNull());
    expect(screen.getByText('最多加入 20 个文件夹')).toBeTruthy();
    expect(bridge.addRoot).toHaveBeenCalledTimes(1);
  });

  it('S427 刷新失败时保留旧内容，说明没更新成功，重试后恢复', async () => {
    const bridge = fakeKnowledge();
    mount();
    const remove = await screen.findByRole('button', { name: '移除「工作资料」' });
    await waitFor(() => expect((remove as HTMLButtonElement).disabled).toBe(false));

    // 移除成功后重新读列表时失败。
    bridge.roots.mockRejectedValueOnce(new Error('boom'));
    fireEvent.click(remove);
    expect(await screen.findByText('资料库列表没更新成功，现在显示的是之前读到的内容')).toBeTruthy();
    // 旧内容还在，没有整块消失。
    expect(screen.getByText('工作资料')).toBeTruthy();

    // 按重试：列表更新了（文件夹已移除），提示消失。
    fireEvent.click(screen.getByRole('button', { name: '重试' }));
    await waitFor(() => expect(screen.queryByText('工作资料')).toBeNull());
    expect(screen.queryByText('资料库列表没更新成功，现在显示的是之前读到的内容')).toBeNull();
  });
});
