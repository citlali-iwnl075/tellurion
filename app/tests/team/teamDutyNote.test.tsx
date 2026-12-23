import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { I18nProvider } from '@/i18n';
import { TeamScreen } from '@/screens/TeamScreen';
import { setServiceBridge } from '@/lib/service';
import { resetDrafts } from '@/lib/drafts';
import { resetPartnerSettings } from '@/lib/partnerSettings';
import { createDemoService, type MemoryService } from '@/mock/memoryService';

const NOW = new Date(2026, 11, 17, 1, 30).getTime();
let svc: MemoryService;

const ui = () =>
  render(
    <I18nProvider locale="zh-CN">
      <TeamScreen />
    </I18nProvider>,
  );
const drawer = () => document.querySelector('.team-drawer') as HTMLElement;
const cardsIn = (root: HTMLElement) => Array.from(root.querySelectorAll<HTMLElement>('.q-card'));

async function openAsks(): Promise<HTMLElement> {
  const d = drawer();
  fireEvent.click(within(d).getByRole('tab', { name: /给你的/ }));
  return d;
}

beforeEach(() => {
  localStorage.clear();
  resetPartnerSettings();
  resetDrafts();
  svc = createDemoService(NOW, { questions: true });
  setServiceBridge(svc);
});
afterEach(() => {
  cleanup();
  setServiceBridge(undefined);
  vi.restoreAllMocks();
});

describe('S240 duty note cards in 「给你的」', () => {
  it('renders a duty_note question as a 值班提醒 card with only a 知道了 button, and clicking it dismisses the question', async () => {
    svc.ask('tellurion', {
      questions: [{ id: 'q-duty', partnerId: 'claude', body: '额度回来了，可以先跑一批。', kind: 'duty_note' }],
    });
    const spy = vi.spyOn(svc, 'answer');
    ui();
    await screen.findByText(/后端第一版已提交/);
    const d = await openAsks();
    await waitFor(() => expect(cardsIn(d).some((c) => c.textContent?.includes('额度回来了，可以先跑一批。'))).toBe(true));
    const card = cardsIn(d).find((c) => c.textContent?.includes('额度回来了，可以先跑一批。'))!;
    expect(within(card).getByText('值班提醒')).toBeTruthy();
    expect(within(card).getByText('额度回来了，可以先跑一批。')).toBeTruthy();
    // No reply box / options / dismiss link — only the 知道了 button.
    expect(within(card).queryByRole('button', { name: '回复' })).toBeNull();
    expect(within(card).queryByRole('button', { name: '不用回了' })).toBeNull();
    expect(card.querySelector('.q-options')).toBeNull();
    expect(card.querySelector('textarea')).toBeNull();
    expect(within(card).getAllByRole('button').map((b) => b.textContent)).toEqual(['知道了']);
    // The card never names the user.
    expect(card.textContent).not.toContain('小明');

    fireEvent.click(within(card).getByRole('button', { name: '知道了' }));
    await waitFor(() => expect(spy).toHaveBeenCalledWith('q-duty', expect.any(String), null));
    await waitFor(() => expect(cardsIn(d).some((c) => c.textContent?.includes('额度回来了，可以先跑一批。'))).toBe(false));
    expect(svc.answers.some((a) => a.id === 'q-duty' && a.reply === null)).toBe(true);
  }, 15000);

  it('keeps ordinary question cards unchanged next to a duty note', async () => {
    svc.ask('tellurion', {
      questions: [
        { id: 'q-duty-2', partnerId: 'claude', body: '队列空出来了。', kind: 'duty_note' },
        { id: 'q-plain', partnerId: 'codex', body: '先写哪一个页面？' },
      ],
    });
    ui();
    await screen.findByText(/后端第一版已提交/);
    const d = await openAsks();
    await waitFor(() => expect(cardsIn(d).some((c) => c.textContent?.includes('先写哪一个页面？'))).toBe(true));
    const plain = cardsIn(d).find((c) => c.textContent?.includes('先写哪一个页面？'))!;
    expect(within(plain).getByRole('button', { name: '回复' })).toBeTruthy();
    expect(within(plain).getByRole('button', { name: '不用回了' })).toBeTruthy();
    const note = cardsIn(d).find((c) => c.textContent?.includes('队列空出来了。'))!;
    expect(within(note).getByText('值班提醒')).toBeTruthy();
    expect(within(note).getByRole('button', { name: '知道了' })).toBeTruthy();
  }, 15000);
});
