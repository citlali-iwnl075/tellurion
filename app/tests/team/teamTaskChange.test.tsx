// S245: 「给你的」分页的改项目提议卡（question kind 'task_change'，payload TaskChange）。
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { I18nProvider } from '@/i18n';
import { TeamScreen } from '@/screens/TeamScreen';
import { setServiceBridge } from '@/lib/service';
import { resetDrafts } from '@/lib/drafts';
import { resetPartnerSettings } from '@/lib/partnerSettings';
import { createDemoService, type MemoryService } from '@/mock/memoryService';
import zhCN from '@/i18n/locales/zh-CN';
import zhTW from '@/i18n/locales/zh-TW';
import en from '@/i18n/locales/en';
import ja from '@/i18n/locales/ja';
import type { TaskChange } from '../../../protocol/index';

const NOW = new Date(2026, 11, 17, 1, 30).getTime();
let svc: MemoryService;

const change = (patch: Partial<TaskChange> = {}): TaskChange => ({
  taskId: 't1',
  field: 'title',
  from: '原始标题',
  to: '更清楚的标题',
  reason: '原标题太模糊',
  discussedBy: ['codex', 'gemini'],
  expectedUpdatedAt: 100,
  ...patch,
});

const ui = (locale: 'zh-CN' | 'zh-TW' | 'en' | 'ja' = 'zh-CN') =>
  render(
    <I18nProvider locale={locale}>
      <TeamScreen />
    </I18nProvider>,
  );
const drawer = () => document.querySelector('.team-drawer') as HTMLElement;
const cardsIn = (root: HTMLElement) => Array.from(root.querySelectorAll<HTMLElement>('.q-card'));

async function openAsks(tab: RegExp = /给你的/): Promise<HTMLElement> {
  const d = drawer();
  fireEvent.click(within(d).getByRole('tab', { name: tab }));
  return d;
}

function askTaskChange(id: string, body: string, payload: unknown) {
  svc.ask('tellurion', {
    questions: [
      {
        id,
        partnerId: 'claude',
        body,
        kind: 'task_change',
        payload: payload as TaskChange,
      },
    ],
  });
}

async function waitForCards(d: HTMLElement, header: string): Promise<HTMLElement[]> {
  await waitFor(() => expect(cardsIn(d).some((c) => c.textContent?.includes(header))).toBe(true));
  return cardsIn(d).filter((c) => c.textContent?.includes(header));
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

describe('S245 task change proposal cards in 「给你的」', () => {
  it('renders a task_change question as a 改项目 card with field, from/to, reason, discussed names and two buttons', async () => {
    askTaskChange('q-tc', '小克 提议改标题『原始标题』', change());
    ui();
    await screen.findByText(/后端第一版已提交/);
    const d = await openAsks();
    const [card] = await waitForCards(d, '改项目');
    expect(within(card).getByText('改项目')).toBeTruthy();
    expect(within(card).getByText('要改的栏位：标题')).toBeTruthy();
    expect(within(card).getByText('原本：原始标题')).toBeTruthy();
    expect(within(card).getByText('改成：更清楚的标题')).toBeTruthy();
    expect(within(card).getByText('理由：原标题太模糊')).toBeTruthy();
    // discussedBy ids ('codex' / 'gemini') become the team's display names.
    expect(within(card).getByText('讨论过：Codex、Gemini')).toBeTruthy();
    expect(card.querySelector('textarea')).toBeNull();
    expect(card.querySelector('.q-options')).toBeNull();
    expect(within(card).getAllByRole('button').map((b) => b.textContent)).toEqual(['同意', '不同意']);
    // The plain question body is not shown on this card, and the card never names the user.
    expect(card.textContent).not.toContain('小克 提议改标题');
    expect(card.textContent).not.toContain('小明');
  }, 15000);

  it('approves: sends choice approve, disables both buttons while sending, then removes the card', async () => {
    askTaskChange('q-tc-ok', '改标题', change());
    const orig = svc.answer.bind(svc);
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const spy = vi.spyOn(svc, 'answer').mockImplementationOnce(async (id, rid, reply, choice) => {
      await gate;
      return orig(id, rid, reply, choice);
    });
    ui();
    await screen.findByText(/后端第一版已提交/);
    const d = await openAsks();
    const [card] = await waitForCards(d, '改项目');
    fireEvent.click(within(card).getByRole('button', { name: '同意' }));
    await waitFor(() => expect(spy).toHaveBeenCalledWith('q-tc-ok', expect.any(String), null, 'approve'));
    expect((within(card).getByRole('button', { name: '同意' }) as HTMLButtonElement).disabled).toBe(true);
    expect((within(card).getByRole('button', { name: '不同意' }) as HTMLButtonElement).disabled).toBe(true);
    release();
    await waitFor(() => expect(cardsIn(d).some((c) => c.textContent?.includes('改项目'))).toBe(false));
    expect(svc.answers.some((a) => a.id === 'q-tc-ok' && a.reply === null && a.choice === 'approve')).toBe(true);
  }, 15000);

  it('rejects: sends choice reject', async () => {
    askTaskChange('q-tc-no', '改标题', change());
    const spy = vi.spyOn(svc, 'answer');
    ui();
    await screen.findByText(/后端第一版已提交/);
    const d = await openAsks();
    const [card] = await waitForCards(d, '改项目');
    fireEvent.click(within(card).getByRole('button', { name: '不同意' }));
    await waitFor(() => expect(spy).toHaveBeenCalledWith('q-tc-no', expect.any(String), null, 'reject'));
    await waitFor(() => expect(cardsIn(d).some((c) => c.textContent?.includes('改项目'))).toBe(false));
    expect(svc.answers.some((a) => a.id === 'q-tc-no' && a.reply === null && a.choice === 'reject')).toBe(true);
  }, 15000);

  it('shows the existing stale message on a 409 and keeps the card usable', async () => {
    askTaskChange('q-tc-stale', '改标题', change());
    vi.spyOn(svc, 'answer').mockImplementationOnce(async () => ({ ok: false, code: 'REVISION', status: 409 }));
    ui();
    await screen.findByText(/后端第一版已提交/);
    const d = await openAsks();
    const [card] = await waitForCards(d, '改项目');
    fireEvent.click(within(card).getByRole('button', { name: '同意' }));
    await waitFor(() => expect(within(card).getByRole('alert').textContent).toBe('这项已经处理过或过期了'));
    expect((within(card).getByRole('button', { name: '同意' }) as HTMLButtonElement).disabled).toBe(false);
    expect((within(card).getByRole('button', { name: '不同意' }) as HTMLButtonElement).disabled).toBe(false);
  }, 15000);

  it('shows the existing failed message on any other error', async () => {
    askTaskChange('q-tc-fail', '改标题', change());
    vi.spyOn(svc, 'answer').mockImplementationOnce(async () => ({ ok: false, code: 'BOOM', status: 500 }));
    ui();
    await screen.findByText(/后端第一版已提交/);
    const d = await openAsks();
    const [card] = await waitForCards(d, '改项目');
    fireEvent.click(within(card).getByRole('button', { name: '不同意' }));
    await waitFor(() => expect(within(card).getByRole('alert').textContent).toBe('没发出去，再试一次'));
  }, 15000);

  it('falls back to the plain QuestionCard when payload is missing or malformed', async () => {
    askTaskChange('q-tc-missing', '缺 payload 的提议', undefined);
    askTaskChange('q-tc-field', '栏位不对的提议', change({ field: 'status' }));
    askTaskChange('q-tc-shape', '格式不对的提议', { taskId: 't1', field: 'title' });
    const spy = vi.spyOn(svc, 'answer');
    ui();
    await screen.findByText(/后端第一版已提交/);
    const d = await openAsks();
    await waitFor(() =>
      expect(cardsIn(d).some((c) => c.textContent?.includes('格式不对的提议'))).toBe(true),
    );
    // None of them becomes a 改项目 card.
    expect(cardsIn(d).some((c) => c.textContent?.includes('改项目'))).toBe(false);
    for (const body of ['缺 payload 的提议', '栏位不对的提议', '格式不对的提议']) {
      const plain = cardsIn(d).find((c) => c.textContent?.includes(body))!;
      expect(plain.querySelector('textarea')).toBeNull();
      expect(within(plain).getByRole('button', { name: '回复' })).toBeTruthy();
      expect(within(plain).getByRole('button', { name: '不用回了' })).toBeTruthy();
    }
    // The fallback card still answers as a normal question (no choice field).
    const plain = cardsIn(d).find((c) => c.textContent?.includes('缺 payload 的提议'))!;
    fireEvent.click(within(plain).getByRole('button', { name: '回复' }));
    const box = within(plain).getByRole('textbox') as HTMLTextAreaElement;
    fireEvent.change(box, { target: { value: '先不改' } });
    fireEvent.click(within(plain).getByRole('button', { name: '发送' }));
    await waitFor(() => expect(spy).toHaveBeenCalledWith('q-tc-missing', expect.any(String), '先不改'));
  }, 15000);

  it('accepts a JSON-string payload and renders description changes with null from/to', async () => {
    askTaskChange(
      'q-tc-desc',
      '改说明',
      JSON.stringify(
        change({ field: 'description', from: null, to: null, reason: '要补说明', discussedBy: [] }),
      ),
    );
    ui();
    await screen.findByText(/后端第一版已提交/);
    const d = await openAsks();
    const [card] = await waitForCards(d, '改项目');
    expect(within(card).getByText('要改的栏位：说明')).toBeTruthy();
    expect(within(card).getByText('原本：（无）')).toBeTruthy();
    expect(within(card).getByText('改成：（无）')).toBeTruthy();
    expect(card.textContent).not.toContain('讨论过：');
  }, 15000);

  it('renders the English copy with an English list separator', async () => {
    askTaskChange('q-tc-en', 'change title', change());
    ui('en');
    await screen.findByText(/后端第一版已提交/);
    const d = await openAsks(/For you/);
    const [card] = await waitForCards(d, 'Task change');
    expect(within(card).getByText('Field: Title')).toBeTruthy();
    expect(within(card).getByText('Before: 原始标题')).toBeTruthy();
    expect(within(card).getByText('After: 更清楚的标题')).toBeTruthy();
    expect(within(card).getByText('Reason: 原标题太模糊')).toBeTruthy();
    expect(within(card).getByText('Discussed with: Codex, Gemini')).toBeTruthy();
    expect(within(card).getAllByRole('button').map((b) => b.textContent)).toEqual(['Approve', 'Reject']);
  }, 15000);

  it('defines the new copy in all four locales', () => {
    const keys = [
      'team.asks.taskChange.title',
      'team.asks.taskChange.fieldLabel',
      'team.asks.taskChange.field.title',
      'team.asks.taskChange.field.description',
      'team.asks.taskChange.field.move',
      'team.asks.taskChange.field.delete',
      'team.asks.taskChange.from',
      'team.asks.taskChange.to',
      'team.asks.taskChange.reason',
      'team.asks.taskChange.discussed',
      'team.asks.taskChange.approve',
      'team.asks.taskChange.reject',
      'team.asks.taskChange.empty',
    ];
    for (const [name, loc] of [
      ['zh-CN', zhCN],
      ['zh-TW', zhTW],
      ['en', en],
      ['ja', ja],
    ] as Array<[string, Record<string, string>]>) {
      for (const key of keys) expect(typeof loc[key], `${name} ${key}`).toBe('string');
    }
    expect(en['team.asks.taskChange.approve']).toBe('Approve');
    expect(ja['team.asks.taskChange.reject']).toBe('同意しない');
  });
});
