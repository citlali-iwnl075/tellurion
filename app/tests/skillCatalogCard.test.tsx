import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { I18nProvider } from '@/i18n';
import { SkillCatalogCard } from '@/components/SkillCatalogCard';
import { setSkillsBridge, type SkillListing, type SkillsBridge } from '@/lib/skills';
import { SKILL_CATALOG } from '../src/shared/batch8/skillCatalog';

function fakeSkills(installed: string[] = [], localSkills: Array<{ name: string; description: string }> = []) {
  const have = new Set(installed);
  const locals = new Map(localSkills.map((s) => [s.name, s]));
  const listing = (): SkillListing[] => [
    ...SKILL_CATALOG.map((e) => ({ id: e.id, name: e.skillName, commit: 'a'.repeat(40), fileCount: 1, installed: have.has(e.id) })),
    ...Array.from(locals.values()).map((s) => ({
      id: `local:${s.name}`,
      name: s.name,
      commit: '',
      fileCount: 1,
      installed: true,
      source: 'local' as const,
      description: s.description,
    })),
  ];
  const bridge = {
    list: vi.fn(async () => ({ ok: true as const, data: listing() })),
    install: vi.fn(async (id: string) => {
      have.add(id);
      return { ok: true as const, data: { id, name: id } };
    }) as unknown as ReturnType<typeof vi.fn> & SkillsBridge['install'],
    remove: vi.fn(async (id: string) => {
      const localName = id.startsWith('local:') ? id.slice('local:'.length) : null;
      const removed = localName !== null ? locals.delete(localName) : have.delete(id);
      return { ok: true as const, data: { id, removed } };
    }) as unknown as ReturnType<typeof vi.fn> & SkillsBridge['remove'],
    createLocal: vi.fn(async (input: { name: string; description: string }) => ({
      ok: true as const,
      data: { name: input.name, description: input.description, createdAt: '2026-12-18T00:00:00.000Z' },
    })) as unknown as ReturnType<typeof vi.fn> & SkillsBridge['createLocal'],
  };
  setSkillsBridge(bridge);
  return bridge;
}

function mount() {
  return render(
    <I18nProvider locale="zh-CN">
      <SkillCatalogCard />
    </I18nProvider>,
  );
}

describe('技能下载区 (第 8 批)', () => {
  afterEach(() => {
    cleanup();
    setSkillsBridge(null);
  });

  it('is absent without the skills bridge', () => {
    mount();
    expect(screen.queryByRole('heading', { name: '技能' })).toBeNull();
  });

  it('lists every catalog skill under its category, with source and needs', async () => {
    fakeSkills(['anthropic-pdf']);
    mount();
    expect(await screen.findByRole('heading', { name: '技能' })).toBeTruthy();
    for (const cat of ['办公文档', '数据与图表', '规划与写作', '设计与开发']) expect(screen.getByRole('heading', { name: cat })).toBeTruthy();
    expect(screen.getAllByRole('listitem')).toHaveLength(SKILL_CATALOG.length);
    const pdf = screen.getByText('PDF 处理').closest('li')!;
    await waitFor(() => expect(within(pdf).getByText('已安装')).toBeTruthy());
    expect(within(pdf).getByRole('button', { name: '移除「PDF 处理」' })).toBeTruthy();
    const docx = screen.getByText('Word 文档').closest('li')!;
    expect(within(docx).getByText('需要 Python、LibreOffice')).toBeTruthy();
    expect(within(docx).getByRole('link', { name: '来源' }).getAttribute('href')).toBe('https://github.com/anthropics/skills');
  });

  it('downloads by id only, then shows it installed', async () => {
    const bridge = fakeSkills();
    mount();
    const btn = await screen.findByRole('button', { name: '下载「先写计划」' });
    await waitFor(() => expect((btn as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(btn);
    expect(await screen.findByText('已安装「先写计划」')).toBeTruthy();
    expect(bridge.install).toHaveBeenCalledWith('writing-plans');
    expect(await screen.findByRole('button', { name: '移除「先写计划」' })).toBeTruthy();
  });

  it('explains a failed download by its code, and a generic failure otherwise', async () => {
    const bridge = fakeSkills();
    bridge.install.mockResolvedValueOnce({ ok: false, code: 'LIMIT' }).mockResolvedValueOnce({ ok: false, code: 'HASH_MISMATCH' });
    mount();
    const btn = await screen.findByRole('button', { name: '下载「整套简报」' });
    await waitFor(() => expect((btn as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(btn);
    expect(await screen.findByText('「整套简报」太大，没有安装')).toBeTruthy();
    fireEvent.click(await screen.findByRole('button', { name: '下载「整套简报」' }));
    expect(await screen.findByText('「整套简报」下载失败，等一下再试')).toBeTruthy();
  });

  it('only one action at a time: other buttons wait while a download runs', async () => {
    const bridge = fakeSkills();
    let finish: (v: { ok: true; data: { id: string; name: string } }) => void = () => {};
    bridge.install.mockImplementationOnce(() => new Promise((r) => (finish = r)));
    mount();
    const btn = await screen.findByRole('button', { name: '下载「Mermaid 图表」' });
    await waitFor(() => expect((btn as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(btn);
    expect(await screen.findByText('正在下载「Mermaid 图表」')).toBeTruthy();
    expect(within(screen.getByText('Mermaid 图表').closest('li')!).getByText('下载中')).toBeTruthy();
    expect((screen.getByRole('button', { name: '下载「Word 文档」' }) as HTMLButtonElement).disabled).toBe(true);
    finish({ ok: true, data: { id: 'mermaid', name: 'mermaid' } });
    expect(await screen.findByText('已安装「Mermaid 图表」')).toBeTruthy();
    expect((screen.getByRole('button', { name: '下载「Word 文档」' }) as HTMLButtonElement).disabled).toBe(false);
  });

  it('removes and offers the download again', async () => {
    const bridge = fakeSkills(['mcp-builder']);
    mount();
    fireEvent.click(await screen.findByRole('button', { name: '移除「做 MCP 工具」' }));
    expect(await screen.findByText('已移除「做 MCP 工具」')).toBeTruthy();
    expect(bridge.remove).toHaveBeenCalledWith('mcp-builder');
    expect(await screen.findByRole('button', { name: '下载「做 MCP 工具」' })).toBeTruthy();
  });

  it('shows the star snapshot, the license review mark and the scripts warning', async () => {
    fakeSkills();
    mount();
    await screen.findByRole('heading', { name: '技能' });
    const pdf = screen.getByText('PDF 处理').closest('li')!;
    const stars = within(pdf).getByText('★ 209k · 截至 12/18');
    const starsTitle = stars.getAttribute('title') ?? '';
    expect(starsTitle).toContain('2026-12-18');
    expect(starsTitle).toContain('不是即时数字');
    expect(within(pdf).getByText('Apache-2.0 · 授权已审').getAttribute('title')).toContain('MIT / Apache-2.0');
    expect(within(pdf).getByText('含脚本').getAttribute('title')).toContain('脚本');
    const mermaid = screen.getByText('Mermaid 图表').closest('li')!;
    expect(within(mermaid).getByText('★ 307 · 截至 12/18')).toBeTruthy();
    expect(within(mermaid).queryByText('含脚本')).toBeNull();
    const waza = screen.getByText('中文写作').closest('li')!;
    expect(within(waza).getByText('★ 7.7k · 截至 12/18')).toBeTruthy();
    expect(within(waza).getByText('含脚本')).toBeTruthy();
    const design = screen.getByText('界面设计').closest('li')!;
    expect(within(design).getByText('★ 209k · 截至 12/18')).toBeTruthy();
    expect(within(design).queryByText('含脚本')).toBeNull();
  });

  it('shows the local custom skills section, with an empty hint when there are none (S194)', async () => {
    fakeSkills();
    mount();
    expect(await screen.findByRole('heading', { name: '本机自订技能' })).toBeTruthy();
    expect(
      await screen.findByText('还没有自订技能。对话里的回复可以用「存成技能」存下来。'),
    ).toBeTruthy();
    // The catalogue list is untouched by the extra section.
    expect(screen.getAllByRole('listitem')).toHaveLength(SKILL_CATALOG.length);
  });

  it('lists a local skill with its description and removes it by local:<name> id (S194)', async () => {
    const bridge = fakeSkills([], [{ name: 'weekly-report', description: '把一周的工作写成周报' }]);
    mount();
    const row = (await screen.findByText('weekly-report')).closest('li')!;
    expect(within(row).getByText('把一周的工作写成周报')).toBeTruthy();
    expect(within(row).queryByText('本机')).toBeNull(); // the section title carries the 'local' badge, rows do not
    const removeBtn = within(row).getByRole('button', { name: '移除「weekly-report」' });
    await waitFor(() => expect((removeBtn as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(removeBtn);
    expect(await screen.findByText('已移除「weekly-report」')).toBeTruthy();
    expect(bridge.remove).toHaveBeenCalledWith('local:weekly-report');
    expect(await screen.findByText('还没有自订技能。对话里的回复可以用「存成技能」存下来。')).toBeTruthy();
  });

  it('explains a failed local removal and keeps the row (S194)', async () => {
    const bridge = fakeSkills([], [{ name: 'weekly-report', description: '把一周的工作写成周报' }]);
    bridge.remove.mockResolvedValueOnce({ ok: false, code: 'STORAGE' });
    mount();
    const removeBtn = await screen.findByRole('button', { name: '移除「weekly-report」' });
    await waitFor(() => expect((removeBtn as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(removeBtn);
    expect(await screen.findByText('「weekly-report」没有移除成功')).toBeTruthy();
    expect(screen.getByText('weekly-report')).toBeTruthy();
  });

  it('S427 刷新失败时保留旧内容，说明没更新成功，重试后恢复', async () => {
    const bridge = fakeSkills(['anthropic-pdf']);
    mount();
    await screen.findByRole('heading', { name: '技能' });
    const pdfRow = () => screen.getByText('PDF 处理').closest('li')!;
    await waitFor(() => expect(within(pdfRow()).getByText('已安装')).toBeTruthy());

    // 移除成功后重新读列表时失败。
    bridge.list.mockRejectedValueOnce(new Error('boom'));
    fireEvent.click(screen.getByRole('button', { name: '移除「PDF 处理」' }));
    expect(await screen.findByText('技能列表没更新成功，现在显示的是之前读到的内容')).toBeTruthy();
    // 旧内容还在，没有整块消失。
    expect(screen.getAllByRole('listitem')).toHaveLength(SKILL_CATALOG.length);
    expect(within(pdfRow()).getByText('已安装')).toBeTruthy();

    // 按重试：列表更新了，提示消失。
    fireEvent.click(screen.getByRole('button', { name: '重试' }));
    await waitFor(() => expect(screen.queryByText('技能列表没更新成功，现在显示的是之前读到的内容')).toBeNull());
    expect(await screen.findByRole('button', { name: '下载「PDF 处理」' })).toBeTruthy();
  });
});
