import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { I18nProvider } from '@/i18n';
import { TeamScreen } from '@/screens/TeamScreen';
import { setServiceBridge } from '@/lib/service';
import { createDemoService, type MemoryService } from '@/mock/memoryService';
import { resetDrafts } from '@/lib/drafts';
import { resetPartnerSettings } from '@/lib/partnerSettings';

let svc: MemoryService;

function ui() {
  return render(
    <I18nProvider locale="zh-CN">
      <TeamScreen />
    </I18nProvider>,
  );
}

const LONG_STEP = `provider.veryLongStepName-${'x'.repeat(160)}`;

describe('S94 parallel view: thinking and steps fold like the chat room', () => {
  beforeEach(() => {
    localStorage.clear();
    localStorage.setItem('tellurion.teamView.tellurion', 'parallel');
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

  it('a finished run collapses to 「思考 N 秒 · M 步」, expands on click, and keeps keyboard + aria working', async () => {
    ui();
    const codex = await screen.findByRole('region', { name: 'Codex' });
    await within(codex).findByText(/检查完了/);
    const page = await svc.messages('d-tellurion-codex', null, 50);
    if (!page.ok) throw new Error('messages failed');
    const last = page.data.items[page.data.items.length - 1];
    svc.setActivity('d-tellurion-codex', {
      phase: 'completed',
      runId: 'run-s94-c',
      messageId: last.id,
      thinkingSeconds: 8,
      steps: ['provider.request', 'provider.reply'],
      busySince: Date.now() - 8000,
    });

    const btn = await within(codex).findByRole('button', { name: '查看步骤：思考 8 秒，2 步' });
    expect(btn.textContent).toBe('思考 8 秒 · 2 步');
    expect(btn.getAttribute('aria-expanded')).toBe('false');
    expect(btn.getAttribute('aria-controls')).toBe('team-steps-pv-d-tellurion-codex-' + last.id);
    // Collapsed by default: neither thinking nor step lines are in the column.
    expect(codex.querySelector('.team-steps-panel')).toBeNull();
    expect(within(codex).queryByText('发给伙伴')).toBeNull();

    fireEvent.click(btn);
    expect(btn.getAttribute('aria-expanded')).toBe('true');
    expect(btn.textContent).toBe('思考 8 秒 · 2 步');
    const panel = document.getElementById('team-steps-pv-d-tellurion-codex-' + last.id);
    expect(panel).toBeTruthy();
    expect(within(panel as HTMLElement).getByText('思考 8 秒')).toBeTruthy();
    expect(within(panel as HTMLElement).getByText('发给伙伴')).toBeTruthy();
    expect(within(panel as HTMLElement).getByText('收到回复')).toBeTruthy();

    // Keyboard: Space closes, Enter opens again.
    fireEvent.keyDown(btn, { key: ' ' });
    expect(btn.getAttribute('aria-expanded')).toBe('false');
    expect(document.getElementById('team-steps-pv-d-tellurion-codex-' + last.id)).toBeNull();
    fireEvent.keyDown(btn, { key: 'Enter' });
    expect(btn.getAttribute('aria-expanded')).toBe('true');
    // Other keys do nothing.
    fireEvent.keyDown(btn, { key: 'a' });
    expect(btn.getAttribute('aria-expanded')).toBe('true');
  });

  it('a run with only steps has no thinking part in the summary', async () => {
    ui();
    const codex = await screen.findByRole('region', { name: 'Codex' });
    await within(codex).findByText(/检查完了/);
    const page = await svc.messages('d-tellurion-codex', null, 50);
    if (!page.ok) throw new Error('messages failed');
    const last = page.data.items[page.data.items.length - 1];
    svc.setActivity('d-tellurion-codex', {
      phase: 'completed',
      runId: 'run-s94-s',
      messageId: last.id,
      thinkingSeconds: 0,
      steps: ['provider.request'],
      busySince: Date.now(),
    });
    const btn = await within(codex).findByRole('button', { name: '查看步骤：1 步' });
    expect(btn.textContent).toBe('1 步');
  });

  it('the running run stays live: thinking line and every step visible, no summary toggle', async () => {
    ui();
    const codex = await screen.findByRole('region', { name: 'Codex' });
    await within(codex).findByText(/检查完了/);
    const page = await svc.messages('d-tellurion-codex', null, 50);
    if (!page.ok) throw new Error('messages failed');
    const last = page.data.items[page.data.items.length - 1];
    svc.setActivity('d-tellurion-codex', {
      phase: 'running',
      runId: 'run-s94-r',
      messageId: last.id,
      thinkingSeconds: 4,
      steps: ['provider.request', 'provider.reply'],
      busySince: Date.now() - 4000,
    });
    expect(await within(codex).findByText('思考 4 秒')).toBeTruthy();
    expect(within(codex).getByText('发给伙伴')).toBeTruthy();
    expect(within(codex).getByText('收到回复')).toBeTruthy();
    expect(within(codex).queryByRole('button', { name: /查看步骤/ })).toBeNull();
    // The live list still sits inside the shared ReplyStepsPanel (so the step keys/titles are shared too).
    expect(codex.querySelector('.team-steps-panel')?.textContent).toContain('发给伙伴');
  });

  it('very long single steps are truncated with an ellipsis and keep the full text in title', async () => {
    ui();
    const codex = await screen.findByRole('region', { name: 'Codex' });
    await within(codex).findByText(/检查完了/);
    const page = await svc.messages('d-tellurion-codex', null, 50);
    if (!page.ok) throw new Error('messages failed');
    const last = page.data.items[page.data.items.length - 1];
    svc.setActivity('d-tellurion-codex', {
      phase: 'completed',
      runId: 'run-s94-l',
      messageId: last.id,
      thinkingSeconds: 3,
      steps: [LONG_STEP, 'provider.reply'],
      busySince: Date.now(),
    });
    const btn = await within(codex).findByRole('button', { name: '查看步骤：思考 3 秒，2 步' });
    fireEvent.click(btn);
    const panel = codex.querySelector('.team-steps-panel') as HTMLElement;
    const items = Array.from(panel.querySelectorAll('li'));
    expect(items).toHaveLength(2);
    expect(items[0].textContent).toBe(LONG_STEP);
    expect(items[0].getAttribute('title')).toBe(LONG_STEP);
    expect(items[1].getAttribute('title')).toBe('收到回复');
    // The truncation rule lives in app.css on the parallel column's list items.
    const css = (await import('node:fs')).readFileSync('src/renderer/src/styles/app.css', 'utf8');
    expect(css).toMatch(/\.pv-col \.team-steps-list li \{ white-space: nowrap; overflow: hidden; text-overflow: ellipsis; \}/);
    expect(css).toMatch(/\.pv-col \.team-steps-panel \{ max-width: 100%;/);
  });

  it('sample columns fold the same way: finished run collapsed, busy tail live', async () => {
    const origChannels = svc.channels.bind(svc);
    svc.channels = async () => {
      const page = await origChannels();
      if (!page.ok) return page;
      const drop = ['d-tellurion-claude', 'd-tellurion-codex'];
      return { ok: true, data: { items: page.data.items.filter((c) => !drop.includes(c.id)) } } as typeof page;
    };
    ui();
    const claude = await screen.findByRole('region', { name: 'Claude' });
    const codex = await screen.findByRole('region', { name: 'Codex' });

    // claude is busy: the finished 12s run is folded; the trailing thinking+steps stays live.
    const done = within(claude).getByRole('button', { name: '查看步骤：思考 12 秒，3 步' });
    expect(done.textContent).toBe('思考 12 秒 · 3 步');
    expect(done.getAttribute('aria-expanded')).toBe('false');
    expect(within(claude).queryByText('读取设计稿')).toBeNull();
    expect(within(claude).getByText('思考 5 秒')).toBeTruthy();
    expect(within(claude).getByText('打包前端')).toBeTruthy();
    expect(within(claude).getByText('截图检查')).toBeTruthy();
    expect(within(claude).queryByRole('button', { name: /思考 5 秒/ })).toBeNull();

    fireEvent.click(done);
    expect(done.getAttribute('aria-expanded')).toBe('true');
    expect(within(claude).getByText('读取设计稿')).toBeTruthy();
    expect(within(claude).getByText('跑单元测试')).toBeTruthy();

    // codex (idle sample) has only a steps run: summary is just 「3 步」, collapsed.
    await waitFor(() => expect(within(codex).getByRole('button', { name: '查看步骤：3 步' })).toBeTruthy());
    const stepsBtn = within(codex).getByRole('button', { name: '查看步骤：3 步' });
    expect(stepsBtn.textContent).toBe('3 步');
    expect(within(codex).queryByText('读取桌宠主进程程序代码')).toBeNull();
    fireEvent.keyDown(stepsBtn, { key: ' ' });
    expect(within(codex).getByText('读取桌宠主进程程序代码')).toBeTruthy();
  });
});
