import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { I18nProvider } from '@/i18n';
import { HomeScreen } from '@/screens/HomeScreen';
import { SettingsScreen } from '@/screens/SettingsScreen';
import { TeamScreen } from '@/screens/TeamScreen';
import { setServiceBridge } from '@/lib/service';
import { createDemoService, type MemoryService } from '@/mock/memoryService';
import { resetDrafts } from '@/lib/drafts';
import { resetPartnerSettings } from '@/lib/partnerSettings';
import { handleSendKey, sendKeyHintKey, shouldSend } from '@/lib/sendKey';

let svc: MemoryService;

function teamUi() {
  return render(
    <I18nProvider locale="zh-CN">
      <TeamScreen />
    </I18nProvider>,
  );
}

function homeUi() {
  return render(
    <I18nProvider locale="zh-CN">
      <HomeScreen />
    </I18nProvider>,
  );
}

describe('S94 send-key preference: every composer follows it', () => {
  beforeEach(() => {
    localStorage.clear();
    resetPartnerSettings();
    resetDrafts();
    svc = createDemoService(new Date(2026, 11, 17, 1, 30).getTime());
    setServiceBridge(svc);
  });
  afterEach(() => {
    cleanup();
    setServiceBridge(undefined);
  });

  it('shouldSend: keyCode 229 (IME composition reported only by keyCode) never sends, in either mode', () => {
    const enter = { key: 'Enter' };
    expect(shouldSend({ ...enter, keyCode: 229 }, 'enter')).toBe(false);
    expect(shouldSend({ ...enter, keyCode: 229 }, 'ctrl-enter')).toBe(false);
    expect(shouldSend({ ...enter, ctrlKey: true, keyCode: 229 }, 'ctrl-enter')).toBe(false);
    expect(shouldSend({ ...enter, ctrlKey: true, nativeEvent: { keyCode: 229 } }, 'ctrl-enter')).toBe(false);
    expect(shouldSend({ ...enter, nativeEvent: { isComposing: true } }, 'enter')).toBe(false);
    expect(shouldSend({ ...enter, isComposing: true }, 'ctrl-enter')).toBe(false);
    // Sanity: the same keys without composition still send.
    expect(shouldSend(enter, 'enter')).toBe(true);
    expect(shouldSend({ ...enter, ctrlKey: true }, 'ctrl-enter')).toBe(true);
  });

  it('handleSendKey: prevents the newline only when it sends; Cmd+Enter equals Ctrl+Enter', () => {
    const sent: string[] = [];
    let prevented = 0;
    const ev = (extra: Record<string, unknown>) => ({
      key: 'Enter',
      preventDefault: () => {
        prevented += 1;
      },
      ...extra,
    });
    expect(handleSendKey(ev({ key: 'Enter', shiftKey: true }), 'enter', () => sent.push('shift'))).toBe(false);
    expect(handleSendKey(ev({}), 'enter', () => sent.push('enter'))).toBe(true);
    expect(handleSendKey(ev({}), 'ctrl-enter', () => sent.push('plain-in-ctrl'))).toBe(false);
    expect(handleSendKey(ev({ ctrlKey: true }), 'ctrl-enter', () => sent.push('ctrl'))).toBe(true);
    expect(handleSendKey(ev({ metaKey: true }), 'ctrl-enter', () => sent.push('cmd'))).toBe(true);
    expect(handleSendKey(ev({ keyCode: 229 }), 'enter', () => sent.push('ime'))).toBe(false);
    expect(handleSendKey({ key: 'a' }, 'enter', () => sent.push('a'))).toBe(false);
    expect(sent).toEqual(['enter', 'ctrl', 'cmd']);
    expect(prevented).toBe(3);
  });

  it('sendKeyHintKey follows the mode', () => {
    expect(sendKeyHintKey('enter')).toBe('team.enterHint');
    expect(sendKeyHintKey('ctrl-enter')).toBe('team.enterHintCtrl');
  });

  it('settings page: choosing Ctrl+Enter sends saves it and switching back restores the default', async () => {
    render(
      <I18nProvider locale="zh-CN">
        <SettingsScreen />
      </I18nProvider>,
    );
    fireEvent.click(screen.getByRole('button', { name: '个人' }));
    fireEvent.click(screen.getByRole('button', { name: 'Ctrl+Enter 发送' }));
    expect(localStorage.getItem('tellurion.sendKey')).toBe('ctrl-enter');
    expect(screen.getByText('Enter 换行，Ctrl+Enter 发送')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Enter 发送' }));
    expect(localStorage.getItem('tellurion.sendKey')).toBe('enter');
    expect(screen.getByText('Enter 发送，Shift+Enter 换行')).toBeTruthy();
  });

  it('home composer: Enter sends in enter mode; in ctrl-enter mode Enter keeps the text and Ctrl/Cmd+Enter sends', async () => {
    const created: string[] = [];
    const orig = svc.createTeam.bind(svc);
    svc.createTeam = async (req) => {
      created.push(req.firstMessage?.text ?? '');
      return orig(req);
    };
    homeUi();
    const box = screen.getByRole('textbox', { name: '发消息、拖入文件，或用 @ 叫某位伙伴…' }) as HTMLTextAreaElement;

    fireEvent.change(box, { target: { value: '首页Enter送出' } });
    fireEvent.keyDown(box, { key: 'Enter' });
    await waitFor(() => expect(created).toContain('首页Enter送出'));
    await waitFor(() => expect(box.value).toBe(''));

    localStorage.setItem('tellurion.sendKey', 'ctrl-enter');
    created.length = 0;
    fireEvent.change(box, { target: { value: '首页Ctrl送出' } });
    fireEvent.keyDown(box, { key: 'Enter' });
    expect(created).toEqual([]);
    expect(box.value).toBe('首页Ctrl送出');
    fireEvent.keyDown(box, { key: 'Enter', ctrlKey: true });
    await waitFor(() => expect(created).toContain('首页Ctrl送出'));
    await waitFor(() => expect(box.value).toBe(''));

    created.length = 0;
    fireEvent.change(box, { target: { value: '首页Cmd送出' } });
    fireEvent.keyDown(box, { key: 'Enter', metaKey: true });
    await waitFor(() => expect(created).toContain('首页Cmd送出'));
  });

  it('home composer: IME composition (isComposing or keyCode 229) never sends', async () => {
    const created: string[] = [];
    const orig = svc.createTeam.bind(svc);
    svc.createTeam = async (req) => {
      created.push(req.firstMessage?.text ?? '');
      return orig(req);
    };
    homeUi();
    const box = screen.getByRole('textbox', { name: '发消息、拖入文件，或用 @ 叫某位伙伴…' }) as HTMLTextAreaElement;
    fireEvent.change(box, { target: { value: '正在组字' } });
    fireEvent.keyDown(box, { key: 'Enter', isComposing: true });
    fireEvent.keyDown(box, { key: 'Enter', keyCode: 229 });
    fireEvent.keyDown(box, { key: 'Enter' });
    await waitFor(() => expect(created).toContain('正在组字'));
    expect(created).toHaveLength(1);
    expect(box.value).toBe('');
  });

  it('question answer box: both modes, Cmd+Enter, and composition never sends', async () => {
    localStorage.setItem('tellurion.sendKey', 'ctrl-enter');
    teamUi();
    await screen.findByText(/后端第一版已提交/);
    const drawer = document.querySelector('.team-drawer') as HTMLElement;
    await within(drawer).findByText('Token 战绩页要不要放首页卡片？');
    fireEvent.click(within(drawer).getByRole('button', { name: '回复' }));
    const box = within(drawer).getByRole('textbox', { name: '回复Claude' }) as HTMLTextAreaElement;
    fireEvent.change(box, { target: { value: '要，放在额度下面' } });
    fireEvent.keyDown(box, { key: 'Enter' });
    expect(svc.answers).toEqual([]);
    expect(box.value).toBe('要，放在额度下面');
    fireEvent.keyDown(box, { key: 'Enter', ctrlKey: true, isComposing: true });
    expect(svc.answers).toEqual([]);
    fireEvent.keyDown(box, { key: 'Enter', metaKey: true });
    await waitFor(() => expect(svc.answers).toEqual([expect.objectContaining({ id: 'q-1', reply: '要，放在额度下面' })]));
  });

  it('question answer box: plain Enter sends in enter mode, Shift+Enter does not', async () => {
    teamUi();
    await screen.findByText(/后端第一版已提交/);
    const drawer = document.querySelector('.team-drawer') as HTMLElement;
    await within(drawer).findByText('Token 战绩页要不要放首页卡片？');
    fireEvent.click(within(drawer).getByRole('button', { name: '回复' }));
    const box = within(drawer).getByRole('textbox', { name: '回复Claude' }) as HTMLTextAreaElement;
    fireEvent.change(box, { target: { value: '第一行' } });
    fireEvent.keyDown(box, { key: 'Enter', shiftKey: true });
    fireEvent.keyDown(box, { key: 'Enter', keyCode: 229 });
    expect(svc.answers).toEqual([]);
    fireEvent.keyDown(box, { key: 'Enter' });
    await waitFor(() => expect(svc.answers).toEqual([expect.objectContaining({ id: 'q-1', reply: '第一行' })]));
  });

  it('board new-task: the description textarea follows the mode, the single-line title keeps its Enter', async () => {
    teamUi();
    await screen.findByText(/后端第一版已提交/);
    const drawer = document.querySelector('.team-drawer') as HTMLElement;
    fireEvent.click(within(drawer).getByRole('tab', { name: '看板' }));
    await waitFor(() => expect(drawer.querySelector('.board-bar')).toBeTruthy());
    const newBtn = within(drawer).getByRole('button', { name: '新建任务' });
    fireEvent.click(newBtn);
    const form = drawer.querySelector('#board-new-form') as HTMLFormElement;
    const titleInput = within(form).getByLabelText('标题') as HTMLInputElement;
    const descInput = within(form).getByLabelText('说明（选填）') as HTMLTextAreaElement;

    // Enter mode: Enter in the description creates the card.
    fireEvent.change(titleInput, { target: { value: 'Enter 建的卡' } });
    fireEvent.change(descInput, { target: { value: '说明第一行' } });
    fireEvent.keyDown(descInput, { key: 'Enter' });
    await waitFor(() => expect(svc.collab.get('tellurion')!.board.some((r) => r.title === 'Enter 建的卡')).toBe(true));

    // Ctrl+Enter mode: Enter in the description does nothing; Ctrl+Enter creates.
    localStorage.setItem('tellurion.sendKey', 'ctrl-enter');
    fireEvent.click(newBtn);
    const form2 = drawer.querySelector('#board-new-form') as HTMLFormElement;
    const title2 = within(form2).getByLabelText('标题') as HTMLInputElement;
    const desc2 = within(form2).getByLabelText('说明（选填）') as HTMLTextAreaElement;
    fireEvent.change(title2, { target: { value: 'Ctrl 建的卡' } });
    fireEvent.change(desc2, { target: { value: '说明第二行' } });
    fireEvent.keyDown(desc2, { key: 'Enter' });
    await act(async () => {
      await Promise.resolve();
    });
    expect(svc.collab.get('tellurion')!.board.some((r) => r.title === 'Ctrl 建的卡')).toBe(false);
    fireEvent.keyDown(desc2, { key: 'Enter', metaKey: true });
    await waitFor(() => expect(svc.collab.get('tellurion')!.board.some((r) => r.title === 'Ctrl 建的卡')).toBe(true));

    // The title input: Enter is left to the browser's implicit submit, but never while composing.
    fireEvent.click(newBtn);
    const form3 = drawer.querySelector('#board-new-form') as HTMLFormElement;
    const title3 = within(form3).getByLabelText('标题') as HTMLInputElement;
    expect(fireEvent.keyDown(title3, { key: 'Enter' })).toBe(true);
    expect(fireEvent.keyDown(title3, { key: 'Enter', isComposing: true })).toBe(false);
    expect(fireEvent.keyDown(title3, { key: 'Enter', keyCode: 229 })).toBe(false);
  });

  it('parallel view columns: both modes, Cmd+Enter, composition, and the hint follows the mode', async () => {
    localStorage.setItem('tellurion.teamView.tellurion', 'parallel');
    svc.teamActivities.clear(); // S485: a busy partner's message would wait in the draft box
    teamUi();
    const codexCol = await screen.findByRole('region', { name: 'Codex' });
    const box = within(codexCol).getByRole('textbox') as HTMLTextAreaElement;
    await within(codexCol).findByText(/检查完了/);
    expect(within(codexCol).getByText('Enter 发送，Shift+Enter 换行')).toBeTruthy();

    fireEvent.change(box, { target: { value: '并排 Enter 送出' } });
    fireEvent.keyDown(box, { key: 'Enter', shiftKey: true });
    fireEvent.keyDown(box, { key: 'Enter', keyCode: 229 });
    expect(box.value).toBe('并排 Enter 送出');
    fireEvent.keyDown(box, { key: 'Enter' });
    const log = within(codexCol).getByRole('log');
    expect(await within(log).findByText('并排 Enter 送出')).toBeTruthy();
    await waitFor(() => expect(box.value).toBe(''));

    localStorage.setItem('tellurion.sendKey', 'ctrl-enter');
    cleanup();
    svc.teamActivities.clear();
    teamUi();
    const codex2 = await screen.findByRole('region', { name: 'Codex' });
    const box2 = within(codex2).getByRole('textbox') as HTMLTextAreaElement;
    await within(codex2).findByText(/检查完了/);
    expect(within(codex2).getByText('Ctrl+Enter 发送，Enter 换行')).toBeTruthy();
    fireEvent.change(box2, { target: { value: '并排 Ctrl 送出' } });
    fireEvent.keyDown(box2, { key: 'Enter' });
    expect(box2.value).toBe('并排 Ctrl 送出');
    fireEvent.keyDown(box2, { key: 'Enter', ctrlKey: true, isComposing: true });
    expect(box2.value).toBe('并排 Ctrl 送出');
    fireEvent.keyDown(box2, { key: 'Enter', ctrlKey: true });
    expect(await within(within(codex2).getByRole('log')).findByText('并排 Ctrl 送出')).toBeTruthy();
    await waitFor(() => expect(box2.value).toBe(''));

    svc.setTeamActivity('tellurion', 'codex', { runId: null, messageId: null, phase: 'completed', queued: 0, queue: [], busySince: null, thinkingSeconds: 0, steps: [] });
    fireEvent.change(box2, { target: { value: '并排 Cmd 送出' } });
    fireEvent.keyDown(box2, { key: 'Enter', metaKey: true });
    expect(await within(within(codex2).getByRole('log')).findByText('并排 Cmd 送出')).toBeTruthy();
  });

  it('the sample column composer also follows the mode', async () => {
    // Without a direct channel a partner falls back to the sample column (same composer rules).
    localStorage.setItem('tellurion.teamView.tellurion', 'parallel');
    localStorage.setItem('tellurion.sendKey', 'ctrl-enter');
    const origChannels = svc.channels.bind(svc);
    svc.channels = async () => {
      const page = await origChannels();
      if (!page.ok) return page;
      return { ok: true, data: { items: page.data.items.filter((c) => c.id !== 'd-tellurion-claude') } } as typeof page;
    };
    teamUi();
    const claude = await screen.findByRole('region', { name: 'Claude' });
    const box = within(claude).getByRole('textbox') as HTMLTextAreaElement;
    expect(within(claude).getByText('Ctrl+Enter 发送，Enter 换行')).toBeTruthy();
    fireEvent.change(box, { target: { value: '范例栏送出' } });
    const lines = () => Array.from(claude.querySelectorAll('.pv-line')).map((el) => el.textContent ?? '');
    fireEvent.keyDown(box, { key: 'Enter' });
    expect(lines().some((line) => line.includes('范例栏送出'))).toBe(false);
    fireEvent.keyDown(box, { key: 'Enter', ctrlKey: true });
    await waitFor(() => expect(lines().some((line) => line.includes('范例栏送出'))).toBe(true));
  });
});
