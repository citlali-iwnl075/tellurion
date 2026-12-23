// S142 (#4): typing "@name" / "＠name" at the front of a team-room draft resolves the recipients.
// An unknown name, a name several partners share, or one that disagrees with「发给」blocks the send,
// keeps the draft, and explains in one line next to the input — never falls back to everyone.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { I18nProvider } from '@/i18n';
import { TeamScreen } from '@/screens/TeamScreen';
import { setServiceBridge } from '@/lib/service';
import { CURRENT_TEAM_KEY, onNavigateRequest } from '@/lib/teams';
import { createDemoService, type MemoryService } from '@/mock/memoryService';
import { resetPartnerSettings, setPartnerDefaults } from '@/lib/partnerSettings';
import { resetDrafts } from '@/lib/drafts';

let svc: MemoryService;
let offNav: () => void;

beforeEach(() => {
  localStorage.clear();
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
const hintAlert = () => within(composer()).queryByRole('alert');
const newestText = async () => {
  const page = await svc.messages('tellurion', null, 1);
  return page.ok ? page.data.items[0]!.text : null;
};
const settle = () => new Promise((resolve) => setTimeout(resolve, 40));

describe('S142 typed leading @ in the team chat composer', () => {
  it('sends @Claude 你好 only to Claude, keeping the @Claude prefix as typed', async () => {
    team();
    await screen.findByText(/后端第一版已提交/);
    const box = textbox();

    fireEvent.change(box, { target: { value: '@Claude 你好' } });
    expect(hintAlert()).toBeNull();
    // S142b: nothing picked manually, so the「发给」trigger already names Claude (the resolved @name).
    expect(within(picker()).getByRole('button', { name: '发给 Claude' })).toBeTruthy();

    fireEvent.click(sendButton());
    await waitFor(async () => expect(await newestText()).toBe('@Claude 你好'));
    expect([...svc.sentRecipients.values()]).toEqual([['claude']]);
    expect(box.value).toBe('');
  });

  it('accepts a full-width ＠ and punctuation right after the name', async () => {
    team();
    await screen.findByText(/后端第一版已提交/);
    const box = textbox();

    fireEvent.change(box, { target: { value: '＠Codex，先估时间' } });
    expect(hintAlert()).toBeNull();
    fireEvent.click(sendButton());
    await waitFor(async () => expect(await newestText()).toBe('@Codex 先估时间'));
    expect([...svc.sentRecipients.values()]).toEqual([['codex']]);
  });

  it('sends to everyone when no leading @ is typed (unchanged behavior)', async () => {
    team();
    await screen.findByText(/后端第一版已提交/);
    const box = textbox();

    fireEvent.change(box, { target: { value: '大家好' } });
    // A mention in the middle of the text stays plain text and does not narrow the audience.
    fireEvent.change(box, { target: { value: '麻烦 @Claude 看一下' } });
    expect(hintAlert()).toBeNull();
    fireEvent.click(sendButton());
    await waitFor(async () => expect(await newestText()).toBe('麻烦 @Claude 看一下'));
    const sent = [...svc.sentRecipients.values()][0]!;
    expect([...sent].sort()).toEqual(['claude', 'codex', 'deepseek', 'gemini']);
  });

  it('blocks an @ that names nobody, keeps the draft, explains in one line, and recovers once fixed', async () => {
    team();
    await screen.findByText(/后端第一版已提交/);
    const box = textbox();

    fireEvent.change(box, { target: { value: '@没有这个人 你好' } });
    expect(hintAlert()?.textContent).toBe('没有叫「没有这个人」的伙伴');
    fireEvent.click(sendButton());
    await settle();
    expect(svc.sentRecipients.size).toBe(0);
    expect(box.value).toBe('@没有这个人 你好');
    expect(composer().querySelector('.spot-tools .btn.primary')?.hasAttribute('disabled')).toBe(false);

    // Fixing the name clears the line and lets the same draft go out to that partner only.
    fireEvent.change(box, { target: { value: '@Claude 你好' } });
    expect(hintAlert()).toBeNull();
    fireEvent.click(sendButton());
    await waitFor(async () => expect(await newestText()).toBe('@Claude 你好'));
    expect([...svc.sentRecipients.values()]).toEqual([['claude']]);
  });

  it('blocks a name several partners share (whether two or more) and points at the list', async () => {
    setPartnerDefaults('claude', { nickname: '同名' });
    setPartnerDefaults('codex', { nickname: '同名' });
    team();
    await screen.findByText(/后端第一版已提交/);
    const box = textbox();

    fireEvent.change(box, { target: { value: '＠同名 你好' } });
    expect(hintAlert()?.textContent).toBe('有几位伙伴都叫「同名」，从名单里选');
    fireEvent.click(sendButton());
    await settle();
    expect(svc.sentRecipients.size).toBe(0);
    expect(box.value).toBe('＠同名 你好');

    // Typing a name that is still unique goes through as usual.
    fireEvent.change(box, { target: { value: '@DeepSeek 你好' } });
    expect(hintAlert()).toBeNull();
    fireEvent.click(sendButton());
    await waitFor(async () => expect(await newestText()).toBe('@DeepSeek 你好'));
    expect([...svc.sentRecipients.values()]).toEqual([['deepseek']]);
  });

  it('stays quiet while the @ picker is open, and explains a bare @ once it closes', async () => {
    team();
    await screen.findByText(/后端第一版已提交/);
    const box = textbox();

    // Mid-typing: the list is open, no「没有叫…」line yet.
    fireEvent.change(box, { target: { value: '@' } });
    expect(composer().querySelector('.mention-menu')).toBeTruthy();
    expect(hintAlert()).toBeNull();
    fireEvent.change(box, { target: { value: '＠C' } });
    expect(composer().querySelector('.mention-menu')).toBeTruthy();
    expect(hintAlert()).toBeNull();

    // A bare mark followed by text is not a name: blocked, and the line names the mark itself.
    fireEvent.change(box, { target: { value: '@ 你好' } });
    expect(composer().querySelector('.mention-menu')).toBeNull();
    expect(hintAlert()?.textContent).toBe('没有叫「@」的伙伴');
    fireEvent.click(sendButton());
    await settle();
    expect(svc.sentRecipients.size).toBe(0);
    expect(box.value).toBe('@ 你好');
  });

  it('wraps the name in locale quotes (en straight quotes, ja 「」)', async () => {
    render(<I18nProvider locale="en"><TeamScreen /></I18nProvider>);
    await screen.findByText(/后端第一版已提交/);
    fireEvent.change(composer().querySelector('textarea.team-textarea') as HTMLTextAreaElement, {
      target: { value: '@没有这个人 你好' },
    });
    expect(hintAlert()?.textContent).toBe('No partner named "没有这个人"');
    cleanup();

    render(<I18nProvider locale="ja"><TeamScreen /></I18nProvider>);
    await screen.findByText(/后端第一版已提交/);
    fireEvent.change(composer().querySelector('textarea.team-textarea') as HTMLTextAreaElement, {
      target: { value: '@没有这个人 你好' },
    });
    expect(hintAlert()?.textContent).toBe('「没有这个人」というパートナーはいません');
  });

  it('blocks when the typed @ disagrees with the「发给」picks, and agrees when they match', async () => {
    team();
    await screen.findByText(/后端第一版已提交/);
    const p = picker();
    fireEvent.click(within(p).getByRole('button', { name: /发给 全体/ }));
    fireEvent.click(within(p).getByRole('menuitemcheckbox', { name: /Claude/ }));
    const box = textbox();

    fireEvent.change(box, { target: { value: '@Codex 你好' } });
    expect(hintAlert()?.textContent).toBe('@ 的伙伴和发送对象不一致');
    fireEvent.click(sendButton());
    await settle();
    expect(svc.sentRecipients.size).toBe(0);
    expect(box.value).toBe('@Codex 你好');
    expect(within(p).getByRole('button', { name: /发给 Claude/ })).toBeTruthy();

    // Now the typed @ matches the picked partner: one @Claude prefix, routed to Claude only.
    fireEvent.change(box, { target: { value: '@Claude 你好' } });
    expect(hintAlert()).toBeNull();
    fireEvent.click(sendButton());
    await waitFor(async () => expect(await newestText()).toBe('@Claude 你好'));
    expect([...svc.sentRecipients.values()]).toEqual([['claude']]);
  });
});

describe('S142b — the「发给」trigger follows the typed leading @names', () => {
  it('shows the resolved partners when nothing is picked, keeps manual picks, and stays on 全体 when blocked', async () => {
    team();
    await screen.findByText(/后端第一版已提交/);
    const box = textbox();
    const trigger = () => within(picker()).getByRole('button');
    const value = () => picker().querySelector('.sendto-value')?.textContent;

    // No leading @ → everyone, as before.
    fireEvent.change(box, { target: { value: '大家好' } });
    expect(trigger().getAttribute('aria-label')).toBe('发给 全体');
    expect(value()).toBe('全体');
    expect(trigger().className).not.toContain('picked');

    // Half-width @: the trigger names Claude and looks picked.
    fireEvent.change(box, { target: { value: '@Claude 你好' } });
    expect(trigger().getAttribute('aria-label')).toBe('发给 Claude');
    expect(value()).toBe('Claude');
    expect(trigger().className).toContain('picked');

    // Full-width ＠ and two names (partner order): Claude、Codex.
    fireEvent.change(box, { target: { value: '＠Codex @Claude 你好' } });
    expect(trigger().getAttribute('aria-label')).toBe('发给 Claude、Codex');
    expect(value()).toBe('Claude、Codex');

    // Blocked by an unknown @ → stays on 全体; once fixed it follows again.
    fireEvent.change(box, { target: { value: '@没有这个人 你好' } });
    expect(trigger().getAttribute('aria-label')).toBe('发给 全体');
    expect(value()).toBe('全体');
    fireEvent.change(box, { target: { value: '@Codex 你好' } });
    expect(trigger().getAttribute('aria-label')).toBe('发给 Codex');

    // Manual picks win over the typed @ and stay unchanged (conflict keeps the picked name).
    fireEvent.click(trigger());
    fireEvent.click(within(picker()).getByRole('menuitemcheckbox', { name: /Claude/ }));
    fireEvent.change(box, { target: { value: '@Claude 你好' } });
    expect(trigger().getAttribute('aria-label')).toBe('发给 Claude');
    fireEvent.change(box, { target: { value: '@Codex 你好' } });
    expect(trigger().getAttribute('aria-label')).toBe('发给 Claude');
    expect(hintAlert()?.textContent).toBe('@ 的伙伴和发送对象不一致');
  });
});
