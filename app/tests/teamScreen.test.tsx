import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { I18nProvider } from '@/i18n';
import { TeamScreen } from '@/screens/TeamScreen';
import { setServiceBridge } from '@/lib/service';
import { createDemoService, type MemoryService } from '@/mock/memoryService';
import { resetPartnerSettings } from '@/lib/partnerSettings';
import { resetDrafts } from '@/lib/drafts';

let svc: MemoryService;

function renderTeam() {
  return render(
    <I18nProvider locale="zh-CN">
      <TeamScreen />
    </I18nProvider>,
  );
}

const box = () => screen.getByRole('textbox', { name: /对伙伴说点什么/ }) as HTMLTextAreaElement;

describe('TeamScreen (chat view)', () => {
  beforeEach(() => {
    localStorage.clear();
    resetPartnerSettings();
    resetDrafts();
    svc = createDemoService(new Date(2026, 11, 17, 1, 30).getTime());
    setServiceBridge(svc);
    svc.teamActivities.clear(); // nobody busy: a send goes straight out, not to the draft box (S482)
  });
  afterEach(() => {
    cleanup();
    setServiceBridge(undefined);
  });

  it('shows the newest page of the first team', async () => {
    renderTeam();
    await screen.findByText(/后端第一版已提交/);
    expect(screen.getByText('继续往上滑加载更早的消息')).toBeTruthy();
  });

  it('with no team picked yet, opens the team that talked most recently', async () => {
    svc.writeMessage('physics', 'newest', '物理这边刚有新消息', 'desktop', { id: 'gemini', name: 'gemini' }, Date.now() + 60_000);
    renderTeam();
    await screen.findByText('物理这边刚有新消息', { selector: '.script-text p' });
    expect(document.querySelector<HTMLElement>('.tl-rooms [aria-current]')?.dataset.roomId).toBe('physics');
  });

  it('a team the user picked stays open even when another one is newer', async () => {
    localStorage.setItem('tellurion.currentTeam', 'budget');
    svc.writeMessage('physics', 'newest', '物理这边刚有新消息', 'desktop', { id: 'gemini', name: 'gemini' }, Date.now() + 60_000);
    renderTeam();
    await waitFor(() => expect(document.querySelector<HTMLElement>('.tl-rooms [aria-current]')?.dataset.roomId).toBe('budget'));
  });

  it('keeps the draft when switching team and coming back', async () => {
    renderTeam();
    await screen.findByText(/后端第一版已提交/);
    fireEvent.change(box(), { target: { value: '打到一半' } });
    fireEvent.click(document.querySelector('.tl-rooms [data-room-id="physics"]')!);
    await screen.findByText(/会议的要点/);
    expect(box().value).toBe('');
    await waitFor(() => expect(svc.drafts.get('tellurion')?.text).toBe('打到一半'));
    fireEvent.click(document.querySelector('.tl-rooms [data-room-id="tellurion"]')!);
    await waitFor(() => expect(box().value).toBe('打到一半'));
  });

  it('sends with Enter, shows the message once and empties the box', async () => {
    renderTeam();
    await screen.findByText(/后端第一版已提交/);
    fireEvent.change(box(), { target: { value: '大家辛苦了' } });
    fireEvent.keyDown(box(), { key: 'Enter' });
    await waitFor(() => expect(box().value).toBe(''));
    expect(screen.getAllByText('大家辛苦了', { selector: '.script-text p' })).toHaveLength(1);
    // "Everyone" is sent as the explicit member list, so the service delivers it.
    expect([...svc.sentRecipients.values()]).toEqual([['claude', 'codex', 'gemini', 'deepseek']]);
  });

  it('only-some partners get @names in front', async () => {
    renderTeam();
    await screen.findByText(/后端第一版已提交/);
    fireEvent.click(screen.getByRole('button', { name: /发给 全体/ }));
    fireEvent.click(screen.getByRole('menuitemcheckbox', { name: /Codex/ }));
    fireEvent.change(box(), { target: { value: '看一下' } });
    fireEvent.keyDown(box(), { key: 'Enter' });
    expect(await screen.findByText('@Codex 看一下')).toBeTruthy();
    expect([...svc.sentRecipients.values()]).toEqual([['codex']]);
  });

  it('a message sent from the phone appears live, marked as another device', async () => {
    renderTeam();
    await screen.findByText(/后端第一版已提交/);
    act(() => {
      svc.writeMessage('tellurion', 'from-phone', '我在手机上', 'phone');
    });
    expect(await screen.findByText('我在手机上')).toBeTruthy();
  });

  it('remembers the chosen team', async () => {
    renderTeam();
    await screen.findByText(/后端第一版已提交/);
    fireEvent.click(document.querySelector('.tl-rooms [data-room-id="budget"]')!);
    cleanup();
    renderTeam();
    await waitFor(() => expect(document.querySelector<HTMLElement>('.tl-rooms [aria-current]')?.dataset.roomId).toBe('budget'));
  });

  it('"给你的" lists the service approvals and questions; answering removes them', async () => {
    renderTeam();
    await screen.findByText(/后端第一版已提交/);
    const drawer = document.querySelector('.team-drawer') as HTMLElement;
    await within(drawer).findByText('Token 战绩页要不要放首页卡片？');
    expect(within(drawer).getByRole('tab', { name: '给你的 (2)' })).toBeTruthy();
    // Reply to the question inline.
    fireEvent.click(within(drawer).getByRole('button', { name: '回复' }));
    const answerBox = within(drawer).getByRole('textbox', { name: '回复Claude' });
    fireEvent.change(answerBox, { target: { value: '要，放在额度下面' } });
    fireEvent.click(within(drawer).getByRole('button', { name: '发送' }));
    await waitFor(() => expect(within(drawer).queryByText('Token 战绩页要不要放首页卡片？')).toBeNull());
    expect(svc.answers).toEqual([expect.objectContaining({ id: 'q-1', reply: '要，放在额度下面' })]);
    // Allow the approval once.
    fireEvent.click(within(drawer).getByRole('button', { name: '允许一次' }));
    await waitFor(() => expect(within(drawer).getByText('现在没有要你处理的事')).toBeTruthy());
    expect(svc.decisions).toEqual([expect.objectContaining({ id: 'ap-1', allowed: true })]);
    expect(within(drawer).getByRole('tab', { name: '给你的 (0)' })).toBeTruthy();
  });

  it('an approval that changed meanwhile says so instead of failing silently', async () => {
    renderTeam();
    await screen.findByText(/后端第一版已提交/);
    const drawer = document.querySelector('.team-drawer') as HTMLElement;
    await within(drawer).findByText('Token 战绩页要不要放首页卡片？');
    // The screen shows v1; the request changes on the service without an event.
    const c = svc.collab.get('tellurion')!;
    c.approvals = c.approvals.map((a) => ({ ...a, resourceVersion: 'v2' }));
    fireEvent.click(within(drawer).getByRole('button', { name: '允许一次' }));
    expect(await within(drawer).findByRole('alert')).toHaveProperty('textContent', '这项已经处理过或过期了');
    // The panel reads again, so the next click is about v2, with a new request id.
    await waitFor(() => expect(svc.decisions).toEqual([]));
    fireEvent.click(within(drawer).getByRole('button', { name: '允许一次' }));
    await waitFor(() => expect(svc.decisions).toHaveLength(1));
    expect(within(drawer).queryByRole('button', { name: '允许一次' })).toBeNull();
  });

  it('a new question arriving keeps a half-written reply open', async () => {
    renderTeam();
    await screen.findByText(/后端第一版已提交/);
    const drawer = document.querySelector('.team-drawer') as HTMLElement;
    await within(drawer).findByText('Token 战绩页要不要放首页卡片？');
    fireEvent.click(within(drawer).getByRole('button', { name: '回复' }));
    fireEvent.change(within(drawer).getByRole('textbox', { name: '回复Claude' }), { target: { value: '写到一半' } });
    act(() => {
      svc.ask('tellurion', { questions: [{ id: 'q-2', partnerId: 'codex', body: '测试要不要跑两遍？' }] });
    });
    await within(drawer).findByText('测试要不要跑两遍？');
    expect((within(drawer).getByRole('textbox', { name: '回复Claude' }) as HTMLTextAreaElement).value).toBe('写到一半');
  });

  it('"不用回了" closes a question with no reply; board and submissions come from the service', async () => {
    renderTeam();
    await screen.findByText(/后端第一版已提交/);
    const drawer = document.querySelector('.team-drawer') as HTMLElement;
    await within(drawer).findByText('Token 战绩页要不要放首页卡片？');
    fireEvent.click(within(drawer).getByRole('button', { name: '不用回了' }));
    await waitFor(() => expect(svc.answers).toEqual([expect.objectContaining({ id: 'q-1', reply: null })]));
    fireEvent.click(within(drawer).getByRole('tab', { name: '看板' }));
    expect(await within(drawer).findByText('最后截图验收')).toBeTruthy();
    expect(within(drawer).getByText('已完成', { selector: '.pill' })).toBeTruthy();
    expect(within(drawer).getByText('待处理', { selector: '.pill' })).toBeTruthy();
    fireEvent.click(within(drawer).getByRole('tab', { name: '提交' }));
    expect(await within(drawer).findByText('docs/pricing.md')).toBeTruthy();
  });

  it('the board loads more tasks page by page', async () => {
    svc.boardPage = 2;
    renderTeam();
    await screen.findByText(/后端第一版已提交/);
    const drawer = document.querySelector('.team-drawer') as HTMLElement;
    fireEvent.click(within(drawer).getByRole('tab', { name: '看板' }));
    await within(drawer).findByText('整理季度预算表');
    expect(within(drawer).queryByText('最后截图验收')).toBeNull();
    fireEvent.click(within(drawer).getByRole('button', { name: '更多任务' }));
    expect(await within(drawer).findByText('最后截图验收')).toBeTruthy();
    expect(within(drawer).getByText('导入 Housemates 旧资料')).toBeTruthy();
    expect(within(drawer).queryByRole('button', { name: '更多任务' })).toBeNull();
  });

  it('an author the partner list does not know keeps their own name (not shown as the user)', async () => {
    renderTeam();
    await screen.findByText(/后端第一版已提交/);
    act(() => {
      svc.writeMessage('tellurion', 'imp-1', '旧团队的一句', 'desktop', { id: 'hm-slot-9', name: 'Gemini（旧）' });
    });
    const text = await screen.findByText('旧团队的一句', { selector: '.script-text p' });
    const row = text.closest('.script-entry')!;
    expect(row.classList.contains('script-other')).toBe(true);
    expect(row.querySelector('.script-speaker')!.textContent).toBe('Gemini（旧）');
  });
});
