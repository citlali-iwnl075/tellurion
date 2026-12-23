// S130: 「提交」drawer cards + 【提交】 block stripping in team chat.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { I18nProvider } from '@/i18n';
import { TeamScreen } from '@/screens/TeamScreen';
import { setServiceBridge } from '@/lib/service';
import { resetDrafts } from '@/lib/drafts';
import { resetPartnerSettings } from '@/lib/partnerSettings';
import { createDemoService, type MemoryService } from '@/mock/memoryService';

const NOW = new Date(2026, 11, 17, 1, 30).getTime();
const GOOD_BLOCK =
  '【提交】\n成果：导出功能\n摘要：加上 CSV 导出与测试\n提交：4f5e6d7c8b9a\n文件：src/export.ts\n【/提交】';
let svc: MemoryService;

const ui = () =>
  render(
    <I18nProvider locale="zh-CN">
      <TeamScreen />
    </I18nProvider>,
  );
const drawer = () => document.querySelector('.team-drawer') as HTMLElement;
const subCard = (root: HTMLElement, title: string) => {
  const card = Array.from(root.querySelectorAll<HTMLElement>('.sub-card')).find((c) => c.textContent?.includes(title));
  if (!card) throw new Error(`no submission card with: ${title}`);
  return card;
};
async function openFiles(): Promise<HTMLElement> {
  const d = drawer();
  fireEvent.click(within(d).getByRole('tab', { name: /提交/ }));
  return d;
}

beforeEach(() => {
  localStorage.clear();
  resetPartnerSettings();
  resetDrafts();
  svc = createDemoService(NOW);
  setServiceBridge(svc);
});
afterEach(() => {
  cleanup();
  setServiceBridge(undefined);
  vi.restoreAllMocks();
});

describe('S130 「提交」cards', () => {
  it('shows title, version, state, partner · time, summary, mono commit and file paths; pending cards keep their actions', async () => {
    ui();
    await screen.findByText(/后端第一版已提交/);
    const d = await openFiles();
    await waitFor(() => expect(subCard(d, '季度预算表')).toBeTruthy());

    const pending = subCard(d, '季度预算表');
    expect(pending.getAttribute('data-state')).toBe('submitted');
    expect(pending.querySelector('.sub-title')?.textContent).toBe('季度预算表');
    expect(pending.querySelector('.sub-version')?.textContent).toBe('v2');
    expect(pending.querySelector('.sub-state')?.textContent).toBe('待验收');
    expect(pending.querySelector('.sub-meta')?.textContent).toMatch(/DeepSeek · /);
    expect(pending.querySelector('.sub-summary')?.textContent).toContain('季度预算的月报／年报');
    const hash = pending.querySelector('.sub-commit-hash')!;
    expect(hash.textContent).toBe('a1b2c3d4e5f6');
    expect(hash.classList.contains('mono')).toBe(true);
    expect(Array.from(pending.querySelectorAll('.sub-file-list li')).map((li) => li.textContent)).toEqual([
      'docs/pricing.md',
      'src/pricing.ts',
    ]);
    expect(within(pending).getByRole('button', { name: '验收' })).toBeTruthy();
    expect(within(pending).getByRole('button', { name: '退回' })).toBeTruthy();

    const accepted = subCard(d, '团队首页改版示意');
    expect(accepted.getAttribute('data-state')).toBe('accepted');
    expect(accepted.querySelector('.sub-state')?.textContent).toBe('已验收');
    expect(within(accepted).queryByRole('button', { name: '验收' })).toBeNull();
    expect(within(accepted).queryByRole('button', { name: '退回' })).toBeNull();

    const returned = subCard(d, '团队频道架构说明');
    expect(returned.getAttribute('data-state')).toBe('returned');
    expect(returned.querySelector('.sub-state')?.textContent).toBe('已退回');
    expect(returned.querySelector('.sub-reason-text')?.textContent).toContain('断线重连');
    expect(within(returned).queryByRole('button', { name: '验收' })).toBeNull();
  }, 15000);

  it('accept sends reviewSubmission(id, requestId, accept, null) and the card turns 已验收', async () => {
    const spy = vi.spyOn(svc, 'reviewSubmission');
    ui();
    await screen.findByText(/后端第一版已提交/);
    const d = await openFiles();
    await waitFor(() => expect(subCard(d, '季度预算表')).toBeTruthy());
    fireEvent.click(within(subCard(d, '季度预算表')).getByRole('button', { name: '验收' }));
    await waitFor(() => expect(subCard(d, '季度预算表').getAttribute('data-state')).toBe('accepted'));
    expect(spy).toHaveBeenCalledTimes(1);
    const [id, rid, decision, reply] = spy.mock.calls[0]!;
    expect(id).toBe('sub-3');
    expect(typeof rid).toBe('string');
    expect((rid as string).length).toBeGreaterThan(0);
    expect(decision).toBe('accept');
    expect(reply).toBeNull();
    expect(svc.submissionReviews).toMatchObject([{ submissionId: 'sub-3', decision: 'accept', reply: null }]);
    expect(within(subCard(d, '季度预算表')).queryByRole('button', { name: '验收' })).toBeNull();
  }, 15000);

  it('return needs a non-blank reason first; confirming sends it and shows 已退回 with the reason', async () => {
    const spy = vi.spyOn(svc, 'reviewSubmission');
    ui();
    await screen.findByText(/后端第一版已提交/);
    const d = await openFiles();
    await waitFor(() => expect(subCard(d, '季度预算表')).toBeTruthy());
    const card = subCard(d, '季度预算表');
    fireEvent.click(within(card).getByRole('button', { name: '退回' }));
    const box = await within(card).findByRole('textbox', { name: '退回理由' });
    const confirm = within(card).getByRole('button', { name: '确认退回' }) as HTMLButtonElement;
    expect(confirm.disabled).toBe(true);
    // whitespace only still does not count
    fireEvent.change(box, { target: { value: '   \n  ' } });
    expect(confirm.disabled).toBe(true);
    expect(spy).not.toHaveBeenCalled();
    // Enter with a blank reason must not send either
    fireEvent.keyDown(box, { key: 'Enter', ctrlKey: true });
    expect(spy).not.toHaveBeenCalled();

    fireEvent.change(box, { target: { value: ' 第 2 个公式写错了，改完再交 ' } });
    expect(confirm.disabled).toBe(false);
    fireEvent.click(confirm);
    await waitFor(() => expect(subCard(d, '季度预算表').getAttribute('data-state')).toBe('returned'));
    expect(spy).toHaveBeenCalledTimes(1);
    const [id, rid, decision, reply] = spy.mock.calls[0]!;
    expect(id).toBe('sub-3');
    expect(typeof rid).toBe('string');
    expect(decision).toBe('return');
    expect(reply).toBe('第 2 个公式写错了，改完再交');
    expect(svc.submissionReviews).toMatchObject([
      { submissionId: 'sub-3', decision: 'return', reply: '第 2 个公式写错了，改完再交' },
    ]);
    const done = subCard(d, '季度预算表');
    expect(done.querySelector('.sub-state')?.textContent).toBe('已退回');
    expect(done.querySelector('.sub-reason-text')?.textContent).toContain('第 2 个公式写错了');
    expect(within(done).queryByRole('button', { name: '验收' })).toBeNull();
  }, 15000);

  it('shows a plain-language message on 409 ALREADY_REVIEWED', async () => {
    vi.spyOn(svc, 'reviewSubmission').mockResolvedValue({ ok: false, code: 'ALREADY_REVIEWED', status: 409 });
    ui();
    await screen.findByText(/后端第一版已提交/);
    const d = await openFiles();
    await waitFor(() => expect(subCard(d, '季度预算表')).toBeTruthy());
    fireEvent.click(within(subCard(d, '季度预算表')).getByRole('button', { name: '验收' }));
    const alert = await within(subCard(d, '季度预算表')).findByRole('alert');
    expect(alert.textContent).toBe('这份提交已经验收或退回了');
    // stays pending locally; the user can look again after the snapshot refreshes
    expect(subCard(d, '季度预算表').getAttribute('data-state')).toBe('submitted');
  }, 15000);
});

describe('S130 【提交】 blocks in chat', () => {
  it('strips the block from a team-channel partner reply, leaves a 「交了一份成果」 hint, and the hint opens the 「提交」 tab', async () => {
    svc.writeMessage(
      'tellurion',
      'req-sub-ok',
      `导出做完了，放在下面。\n\n${GOOD_BLOCK}\n\n还有问题跟我说。`,
      'desktop',
      { id: 'codex', name: '龙娘' },
      NOW - 20_000,
    );
    ui();
    await screen.findByText(/导出做完了/);
    const row = screen.getByText(/导出做完了/).closest('[data-mid]') as HTMLElement;
    expect(row.textContent).not.toContain('【提交】');
    expect(row.textContent).not.toContain('【/提交】');
    expect(row.textContent).not.toContain('导出功能');
    expect(row.textContent).toContain('还有问题跟我说。');
    const hint = within(row).getByRole('button', { name: '交了一份成果' });
    expect(row.querySelectorAll('.msg-subhint')).toHaveLength(1);

    fireEvent.click(hint);
    const d = drawer();
    await waitFor(() => expect(within(d).getByRole('tab', { name: /提交/ }).getAttribute('aria-selected')).toBe('true'));
    await waitFor(() => expect(subCard(d, '季度预算表')).toBeTruthy());
  }, 15000);

  it('malformed blocks stay as plain text with no hint; two valid blocks still give one hint line', async () => {
    svc.writeMessage('tellurion', 'req-sub-bad', '坏的：\n【提交】只有成果：没有摘要【/提交】', 'desktop', { id: 'codex', name: '龙娘' }, NOW - 20_000);
    svc.writeMessage(
      'tellurion',
      'req-sub-two',
      `两份：\n${GOOD_BLOCK}\n${GOOD_BLOCK}`,
      'desktop',
      { id: 'codex', name: '龙娘' },
      NOW - 10_000,
    );
    ui();
    await screen.findByText(/坏的/);
    const bad = screen.getByText(/坏的/).closest('[data-mid]') as HTMLElement;
    await waitFor(() => expect(bad.textContent).toContain('【提交】只有成果：没有摘要【/提交】'));
    expect(bad.querySelector('.msg-subhint')).toBeNull();

    const two = screen.getByText(/两份/).closest('[data-mid]') as HTMLElement;
    await waitFor(() => expect(two.textContent).not.toContain('【提交】'));
    expect(two.querySelectorAll('.msg-subhint')).toHaveLength(1);
    expect(within(two).getByRole('button', { name: '交了一份成果' })).toBeTruthy();
  }, 15000);

  it('direct (partner column) replies are not stripped', async () => {
    localStorage.setItem('tellurion.currentTeam', 'tellurion');
    localStorage.setItem('tellurion.teamView.tellurion', 'parallel');
    const ev = svc.writeMessage(
      'd-tellurion-codex',
      'req-pv-sub',
      `直接交：\n${GOOD_BLOCK}`,
      'desktop',
      { id: 'codex', name: '龙娘' },
      NOW - 10_000,
    );
    ui();
    const col = await waitFor(() => screen.getByRole('region', { name: 'Codex' }));
    const row = await waitFor(() => {
      const el = col.querySelector(`[data-seq="${ev.channelSeq}"]`) as HTMLElement | null;
      expect(el).toBeTruthy();
      return el!;
    });
    expect(row.textContent).toContain('【提交】');
    expect(row.textContent).toContain('导出功能');
    expect(row.querySelector('.msg-subhint')).toBeNull();
  }, 15000);
});
