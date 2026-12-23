import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { I18nProvider } from '@/i18n';
import { TeamScreen } from '@/screens/TeamScreen';
import { setServiceBridge } from '@/lib/service';
import { resetDrafts } from '@/lib/drafts';
import { createDemoService, type MemoryService } from '@/mock/memoryService';
import { resetPartnerSettings } from '@/lib/partnerSettings';
import { setProviderBridge } from '@/lib/providers';

let svc: MemoryService;
const ui = () => render(<I18nProvider locale="zh-CN"><TeamScreen /></I18nProvider>);
const column = (name: string) => screen.getByRole('region', { name });

describe('Team screen with members and per-partner threads', () => {
  beforeEach(() => {
    localStorage.clear();
    resetPartnerSettings();
    resetDrafts();
    svc = createDemoService(new Date(2026, 11, 17, 1, 30).getTime());
    svc.teamActivities.clear();
    setServiceBridge(svc);
  });
  afterEach(() => {
    cleanup();
    setServiceBridge(undefined);
  });

  it('shows only the members of the chosen team', async () => {
    localStorage.setItem('tellurion.currentTeam', 'physics');
    ui();
    await screen.findByText(/会议的要点/);
    const chips = document.querySelectorAll('.team-top .partner-chip-bar .partner-chip-name');
    expect([...chips].map((c) => c.textContent)).toEqual(['Claude', 'Gemini']);
    // S117: the bottom-row「发给」dropdown defaults to everyone.
    const trigger = document.querySelector('.team-composer .sendto-trigger');
    expect(trigger?.textContent).toContain('发给');
    expect(trigger?.textContent).toContain('全体');
  });

  it('a message another partner forwarded into a column shows who sent it', async () => {
    localStorage.setItem('tellurion.teamView.tellurion', 'parallel');
    ui();
    const claude = await waitFor(() => column('Claude'));
    await within(claude).findByText('把 Token 战绩页做出来，四个分页都要有。');
    act(() => {
      svc.writeMessage('d-tellurion-claude', 'fwd-1', 'Claude，测试样本档做好了', 'desktop', { id: 'deepseek', name: 'DeepSeek' });
      svc.writeMessage('d-tellurion-claude', 'fwd-2', '旧署名的一句', 'desktop', { id: 'hm-unknown', name: 'Gemini（旧）' });
    });
    const line = (text: string) => within(claude).getByText(text).closest('.pv-line')!.querySelector('.pv-name')!.textContent;
    await waitFor(() => expect(line('Claude，测试样本档做好了')).toBe('DeepSeek'));
    expect(line('旧署名的一句')).toBe('Gemini（旧）');
  });

  it('parallel view: each column is that partner’s own thread with live status', async () => {
    localStorage.setItem('tellurion.teamView.tellurion', 'parallel');
    ui();
    const claude = await waitFor(() => column('Claude'));
    expect(await within(claude).findByText('把 Token 战绩页做出来，四个分页都要有。')).toBeTruthy();
    expect(within(claude).getByText('正在处理')).toBeTruthy();
    expect(within(claude).getByText('已排队 1 条')).toBeTruthy();
    // S94: the running run stays live (unfolded), with every step visible.
    expect(within(claude).getByText('思考 17 秒')).toBeTruthy();
    expect(within(claude).getByText('打包前端')).toBeTruthy();
    expect(within(claude).getByText('读取设计稿')).toBeTruthy();
    // Nothing from Claude's thread leaks into Codex's column.
    expect(within(column('Codex')).queryByText('把 Token 战绩页做出来，四个分页都要有。')).toBeNull();

    // The runner reports that Gemini started working.
    act(() => {
      svc.setActivity('d-tellurion-gemini', { phase: 'running', busySince: Date.now() });
    });
    await waitFor(() => expect(within(column('Gemini')).getByText('正在处理')).toBeTruthy());
  });

  it('sending in one column goes to that partner only, queues it, and keeps the other drafts', async () => {
    localStorage.setItem('tellurion.teamView.tellurion', 'parallel');
    ui();
    const codexCol = await waitFor(() => column('Codex'));
    const geminiCol = await waitFor(() => column('Gemini'));
    // Wait for both live columns to finish their initial load (effects flushed, draft store subscribed)
    // before typing: a change + Enter fired before the subscription exists is not rendered or sent.
    await within(codexCol).findByText('检查完了：其他窗口的请求会被拦，尺寸限制有效。建议关闭改成隐藏，展开时整块留在屏幕内。');
    await within(geminiCol).findByText('最后整合完我再截图验收，现在先待命。');
    const codexBox = within(codexCol).getByRole('textbox');
    const geminiBox = within(geminiCol).getByRole('textbox');
    fireEvent.change(geminiBox, { target: { value: '等一下再说' } });
    fireEvent.change(codexBox, { target: { value: '再看一次 IPC' } });
    fireEvent.keyDown(codexBox, { key: 'Enter' });
    // Match inside the message log (role="log"): findByText on the whole column would match the textarea itself.
    expect(await within(within(codexCol).getByRole('log')).findByText('再看一次 IPC')).toBeTruthy();
    await waitFor(() => expect(within(codexCol).getByText('已排队 1 条')).toBeTruthy());
    expect((codexBox as HTMLTextAreaElement).value).toBe('');
    expect((geminiBox as HTMLTextAreaElement).value).toBe('等一下再说');
    expect([...svc.sentRecipients.values()]).toEqual([['codex']]);
    expect((await svc.messages('d-tellurion-codex', null, 50)).data.items.some(m => m.text === '再看一次 IPC')).toBe(false);
    const sent = (await svc.messages('tellurion', null, 100)).data.items.filter(m => m.text === '再看一次 IPC');
    expect(sent).toHaveLength(1);
    expect(sent[0]?.recipientIds).toEqual(['codex']);
  });
  it('a running reply can be stopped; a stop that comes too late says so', async () => {
    localStorage.setItem('tellurion.teamView.tellurion', 'parallel');
    ui();
    const claude = await waitFor(() => column('Claude'));
    await within(claude).findByText('正在处理');
    fireEvent.click(within(claude).getByRole('button', { name: '中断' }));
    await within(claude).findByText('上一个任务被中断了 · 你按了停止');
    expect(svc.interrupts).toEqual(['run-claude']);
    expect(within(claude).queryByRole('button', { name: '中断' })).toBeNull();

    // Gemini starts and finishes before the stop arrives: the service answers 409.
    act(() => {
      svc.setActivity('d-tellurion-gemini', { phase: 'running', runId: 'run-g2', busySince: Date.now() });
    });
    const gemini = column('Gemini');
    const stop = await within(gemini).findByRole('button', { name: '中断' });
    svc.directActivities.set('d-tellurion-gemini', { ...svc.directActivities.get('d-tellurion-gemini')!, phase: 'completed' });
    fireEvent.click(stop);
    expect((await within(gemini).findByRole('alert')).textContent).toBe('没停下来，可能刚好做完了');
  });

  it('a failed reply says why in words, and steps are readable', async () => {
    setProviderBridge({
      state: async () => ({ ok: true, data: [{ id: 'gemini', kind: 'cli', path: 'C:/a/agy.exe', source: 'detected', hasKey: false, billing: 'subscription', workDir: 'D:/u/local/agy-work' }] }),
      pickPath: async () => ({ ok: false, code: 'X' }),
      clearPath: async () => ({ ok: false, code: 'X' }),
      setKey: async () => ({ ok: false, code: 'X' }),
      setDefaults: async () => ({ ok: true, data: true }),
    });
    localStorage.setItem('tellurion.teamView.tellurion', 'parallel');
    ui();
    const gemini = await waitFor(() => column('Gemini'));
    act(() => {
      svc.setActivity('d-tellurion-gemini', { phase: 'failed', runId: 'run-g3', steps: ['provider.request', 'provider.trustRequired'] });
    });
    const hint = await within(gemini).findByRole('alert');
    expect(hint.textContent).toContain('Antigravity CLI 还不信任它的工作文件夹');
    expect(await within(hint).findByText('D:/u/local/agy-work')).toBeTruthy();
    // The generic "failed" line is replaced by the reason.
    expect(within(gemini).queryByText('上一个任务失败了')).toBeNull();

    act(() => {
      svc.setActivity('d-tellurion-gemini', { phase: 'failed', runId: 'run-g4', steps: ['provider.request', 'provider.failed'] });
    });
    await within(gemini).findByText('上一个任务失败了');
    expect(within(gemini).queryByRole('alert')).toBeNull();
    setProviderBridge(undefined);
  });
  it('a late answer to stopping one run does not show on, or block, the next run', async () => {
    localStorage.setItem('tellurion.teamView.tellurion', 'parallel');
    let answer: (r: { ok: false; code: string; status: number }) => void = () => {};
    svc.interrupt = () => new Promise((res) => (answer = res));
    ui();
    const claude = await waitFor(() => column('Claude'));
    fireEvent.click(await within(claude).findByRole('button', { name: '中断' }));
    // run-claude finishes and the next one starts before the stop is answered.
    act(() => {
      svc.setActivity('d-tellurion-claude', { phase: 'running', runId: 'run-next', busySince: Date.now() });
    });
    await waitFor(() => expect((within(claude).getByRole('button', { name: '中断' }) as HTMLButtonElement).disabled).toBe(false));
    await act(async () => answer({ ok: false, code: 'REVISION_CONFLICT', status: 409 }));
    expect(within(claude).queryByRole('alert')).toBeNull();
  });
});
