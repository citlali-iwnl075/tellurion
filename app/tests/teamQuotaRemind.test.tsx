// S143 (F2): the soft quota reminder next to the team chat input.
// One quiet line when a partner this draft goes to has used 90%+ of their 5-hour or 7-day window;
// send still works; no number, pay-as-you-go, a fresh-enough <90% or a stale observation stay silent.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { QuotaWindow } from '@/mock/data';
import { I18nProvider } from '@/i18n';
import { TeamScreen } from '@/screens/TeamScreen';
import { setServiceBridge } from '@/lib/service';
import { CURRENT_TEAM_KEY, onNavigateRequest } from '@/lib/teams';
import { createDemoService, type MemoryService } from '@/mock/memoryService';
import { resetPartnerSettings } from '@/lib/partnerSettings';
import { resetDrafts } from '@/lib/drafts';

const quotaPatch = vi.hoisted(() => ({}) as Record<string, QuotaWindow>);

vi.mock('@/lib/partnerSettings', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/partnerSettings')>();
  return {
    ...actual,
    usePartners: (partners: Parameters<typeof actual.usePartners>[0], teamId?: string) => {
      const list = actual.usePartners(partners, teamId);
      return list.map((p) => (quotaPatch[p.id] ? { ...p, quota: quotaPatch[p.id]! } : p));
    },
  };
});

let svc: MemoryService;
let offNav: () => void;

beforeEach(() => {
  localStorage.clear();
  for (const key of Object.keys(quotaPatch)) delete quotaPatch[key];
  resetPartnerSettings();
  resetDrafts();
  svc = createDemoService(new Date(2026, 11, 17, 1, 30).getTime());
  setServiceBridge(svc);
  svc.teamActivities.clear(); // nobody busy: a send goes straight out, not to the draft box (S482)
  localStorage.setItem(CURRENT_TEAM_KEY, 'tellurion');
  offNav = onNavigateRequest(() => {});
});

afterEach(() => {
  cleanup();
  offNav();
  setServiceBridge(undefined);
});

const team = () => render(<I18nProvider locale="zh-CN"><TeamScreen /></I18nProvider>);
const composer = () => document.querySelector('.team-composer') as HTMLElement;
const textbox = () => screen.getByRole('textbox', { name: /对伙伴说点什么/ }) as HTMLTextAreaElement;
const picker = () => screen.getByRole('group', { name: '发给' });
const sendButton = () => within(composer()).getByRole('button', { name: '发送' });
const reminder = () => composer().querySelector('.composer-quota');
const newestText = async () => {
  const page = await svc.messages('tellurion', null, 1);
  return page.ok ? page.data.items[0]!.text : null;
};

describe('S143 — soft quota reminder in the team chat composer', () => {
  it('shows one line at 90%+ of the 5-hour window and still sends to that partner', async () => {
    quotaPatch.claude = { kind: 'h5', usedPercent: 92 };
    team();
    await screen.findByText(/后端第一版已提交/);
    const box = textbox();

    fireEvent.change(box, { target: { value: '@Claude 你好' } });
    expect(reminder()?.textContent).toBe('Claude · 5 小时额度已用 92%');
    // Soft only: not an error, no alert role, send button stays usable.
    expect(within(composer()).queryByRole('alert')).toBeNull();
    expect(sendButton().hasAttribute('disabled')).toBe(false);

    fireEvent.click(sendButton());
    await waitFor(async () => expect(await newestText()).toBe('@Claude 你好'));
    expect([...svc.sentRecipients.values()]).toEqual([['claude']]);
    expect(reminder()).toBeNull();
  });

  it('also reminds for the 7-day window', async () => {
    quotaPatch.claude = { kind: 'week', usedPercent: 94 };
    team();
    await screen.findByText(/后端第一版已提交/);
    fireEvent.change(textbox(), { target: { value: '@Claude 看一下' } });
    expect(reminder()?.textContent).toBe('Claude · 7 天额度已用 94%');
  });

  it('only reminds about partners this draft is going to', async () => {
    quotaPatch.claude = { kind: 'h5', usedPercent: 95 };
    team();
    await screen.findByText(/后端第一版已提交/);
    const box = textbox();

    fireEvent.change(box, { target: { value: '@Codex 你好' } });
    expect(reminder()).toBeNull();
    // Going to everyone includes Claude, so the reminder shows.
    fireEvent.change(box, { target: { value: '大家好' } });
    expect(reminder()?.textContent).toBe('Claude · 5 小时额度已用 95%');
  });

  it('narrows to the「发给」picks when no leading @ is typed', async () => {
    quotaPatch.claude = { kind: 'h5', usedPercent: 91 };
    team();
    await screen.findByText(/后端第一版已提交/);
    const p = picker();
    fireEvent.click(within(p).getByRole('button', { name: /发给 全体/ }));
    fireEvent.click(within(p).getByRole('menuitemcheckbox', { name: /Codex/ }));

    fireEvent.change(textbox(), { target: { value: '你好' } });
    expect(reminder()).toBeNull();
  });

  it('stays silent below 90%', async () => {
    quotaPatch.claude = { kind: 'h5', usedPercent: 89 };
    team();
    await screen.findByText(/后端第一版已提交/);
    fireEvent.change(textbox(), { target: { value: '@Claude 你好' } });
    expect(reminder()).toBeNull();
  });

  it('stays silent when the number is stale, missing, or pay as you go', async () => {
    quotaPatch.claude = { kind: 'h5', usedPercent: 95, staleMinutes: 30 };
    quotaPatch.codex = { kind: 'week', usedPercent: null };
    quotaPatch.gemini = { kind: 'metered', usedPercent: null };
    team();
    await screen.findByText(/后端第一版已提交/);
    const box = textbox();

    fireEvent.change(box, { target: { value: '@Claude 你好' } });
    expect(reminder()).toBeNull();
    fireEvent.change(box, { target: { value: '@Codex 你好' } });
    expect(reminder()).toBeNull();
    fireEvent.change(box, { target: { value: '@Gemini 你好' } });
    expect(reminder()).toBeNull();
    // DeepSeek (deepseek) is metered in the demo data too.
    fireEvent.change(box, { target: { value: '@DeepSeek 你好' } });
    expect(reminder()).toBeNull();
    // Everyone includes the stale Claude, and stale means silent.
    fireEvent.change(box, { target: { value: '大家好' } });
    expect(reminder()).toBeNull();
  });
});
