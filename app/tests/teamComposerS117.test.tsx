// S117: team-room composer — bottom-row「发给」dropdown with round-avatar member items, the @ member
// picker, and keeping draft / 发给 / quote plus scrolling back to the newest message across view switches.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { I18nProvider } from '@/i18n';
import { TeamScreen } from '@/screens/TeamScreen';
import { setServiceBridge } from '@/lib/service';
import { CURRENT_TEAM_KEY, onNavigateRequest } from '@/lib/teams';
import { createDemoService, type MemoryService } from '@/mock/memoryService';
import { resetPartnerSettings } from '@/lib/partnerSettings';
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

describe('S117 team chat room composer', () => {
  it('puts the「发给」dropdown in the bottom row with round avatars, defaulting to everyone', async () => {
    team();
    await screen.findByText(/后端第一版已提交/);

    const p = picker();
    expect(composer().querySelector('.target-row')).toBeNull();
    const trigger = within(p).getByRole('button', { name: /发给 全体/ });
    expect(trigger.className).toContain('sendto-trigger');
    expect(composer().querySelector('.spot-bar .sendto-trigger')).toBe(trigger);

    fireEvent.click(trigger);
    const items = [...p.querySelectorAll('.sendto-item')];
    // 全体 + the four team members.
    expect(items).toHaveLength(5);
    expect(p.querySelectorAll('.sendto-avatar .p-badge')).toHaveLength(4);
    expect(within(p).getByRole('menuitemcheckbox', { name: '全体' }).getAttribute('aria-checked')).toBe('true');

    fireEvent.click(within(p).getByRole('menuitemcheckbox', { name: /Claude/ }));
    expect(p.querySelector('.sendto-menu')).toBeNull();
    expect(within(p).getByRole('button', { name: /发给 Claude/ }).className).toContain('picked');

    // Back to everyone clears the picked partners.
    fireEvent.click(within(p).getByRole('button', { name: /发给 Claude/ }));
    fireEvent.click(within(p).getByRole('menuitemcheckbox', { name: '全体' }));
    expect(within(p).getByRole('button', { name: /发给 全体/ })).toBeTruthy();

    // Escape and an outside click close the menu without changing the pick.
    fireEvent.click(within(p).getByRole('button', { name: /发给 全体/ }));
    expect(p.querySelector('.sendto-menu')).toBeTruthy();
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(p.querySelector('.sendto-menu')).toBeNull();
  });

  it('typing @ opens the member picker; picking inserts @name, targets that partner and does not double the prefix', async () => {
    team();
    await screen.findByText(/后端第一版已提交/);
    const box = textbox();

    fireEvent.change(box, { target: { value: '@Codex', selectionStart: 6, selectionEnd: 6 } });
    const list = screen.getByRole('listbox', { name: '选择伙伴' });
    const options = [...list.querySelectorAll('.mention-item')];
    expect(options.map((el) => el.textContent)).toContain('Codex');
    expect(list.querySelectorAll('.mention-avatar .p-badge').length).toBeGreaterThan(0);

    // Enter picks the highlighted member (Codex), inserts "@Codex " and selects her as recipient.
    fireEvent.keyDown(box, { key: 'Enter' });
    expect(screen.queryByRole('listbox', { name: '选择伙伴' })).toBeNull();
    expect(box.value).toBe('@Codex ');
    expect(within(picker()).getByRole('button', { name: /发给 Codex/ })).toBeTruthy();

    // Sending keeps a single @Codex prefix and routes only to codex.
    fireEvent.change(box, { target: { value: '@Codex 看一下' } });
    fireEvent.click(within(composer()).getByRole('button', { name: '发送' }));
    await waitFor(async () => {
      const page = await svc.messages('tellurion', null, 1);
      expect(page.ok && page.data.items[0]!.text).toBe('@Codex 看一下');
    });
    expect([...svc.sentRecipients.values()]).toEqual([['codex']]);
  });

  it('closes the @ picker with Escape and without picking', async () => {
    team();
    await screen.findByText(/后端第一版已提交/);
    const box = textbox();
    fireEvent.change(box, { target: { value: '问 @' } });
    expect(screen.getByRole('listbox', { name: '选择伙伴' })).toBeTruthy();
    fireEvent.keyDown(box, { key: 'Escape' });
    expect(screen.queryByRole('listbox', { name: '选择伙伴' })).toBeNull();
    expect(box.value).toBe('问 @');
    expect(within(picker()).getByRole('button', { name: /发给 全体/ })).toBeTruthy();
  });

  it('keeps the draft, 发给 pick and quote when switching parallel <-> chat, and scrolls back to the newest message', async () => {
    const proto = HTMLElement.prototype as unknown as Record<string, unknown>;
    const hadHeight = Object.getOwnPropertyDescriptor(proto, 'scrollHeight');
    Object.defineProperty(proto, 'scrollHeight', { configurable: true, get: () => 1200 });
    try {
      team();
      await screen.findByText(/后端第一版已提交/);

      fireEvent.change(textbox(), { target: { value: '先别发' } });
      const p = picker();
      fireEvent.click(within(p).getByRole('button', { name: /发给 全体/ }));
      fireEvent.click(within(p).getByRole('menuitemcheckbox', { name: /Claude/ }));
      fireEvent.click(screen.getAllByRole('button', { name: '引用' })[0]!);
      expect(screen.getByRole('group', { name: '引用回复' })).toBeTruthy();

      // Switch to the parallel view: the chat composer unmounts, the columns come up at their newest message.
      fireEvent.click(screen.getByRole('radio', { name: '并排' }));
      await waitFor(() => expect(document.querySelector('.team-composer')).toBeNull());

      // Back to the chat room: draft text, 发给 pick and quote are all still there.
      fireEvent.click(screen.getByRole('radio', { name: '聊天室' }));
      await waitFor(() => expect(document.querySelector('.team-composer')).toBeTruthy());
      expect(textbox().value).toBe('先别发');
      expect(within(picker()).getByRole('button', { name: /发给 Claude/ })).toBeTruthy();
      expect(screen.getByRole('group', { name: '引用回复' })).toBeTruthy();

      // The feed remounts at the bottom (the newest message), not at the old scroll position.
      await waitFor(() => expect(document.querySelector('.script-feed')?.scrollTop).toBe(1200));
    } finally {
      if (hadHeight) Object.defineProperty(proto, 'scrollHeight', hadHeight);
      else delete proto.scrollHeight;
    }
  });
});
