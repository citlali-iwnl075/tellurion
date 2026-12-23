import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { I18nProvider } from '@/i18n';
import { PetWidget } from '@/components/Pet';
import { resetPartnerSettings } from '@/lib/partnerSettings';

function renderPet(props: Partial<Parameters<typeof PetWidget>[0]> = {}) {
  const onOpen = vi.fn();
  const onHide = vi.fn();
  render(
    <I18nProvider locale="zh-CN">
      <PetWidget mode="inline" onOpen={onOpen} onHide={onHide} {...props} />
    </I18nProvider>,
  );
  return { onOpen, onHide };
}

describe('PetWidget', () => {
  beforeEach(() => {
    localStorage.clear();
    resetPartnerSettings();
  });
  afterEach(cleanup);

  it('shows the pending count and the DeepSeek peak tag while collapsed', () => {
    renderPet();
    expect(screen.getByText('2')).toBeTruthy();
    expect(screen.getByText(/^(高峰|低谷)$/)).toBeTruthy();
  });

  it('opens the panel, jumps to the team screen and closes again', () => {
    const { onOpen } = renderPet();
    fireEvent.click(screen.getByRole('button', { name: '展开桌宠' }));
    expect(screen.getByRole('dialog', { name: '桌宠' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /2 件待你拍板/ }));
    expect(onOpen).toHaveBeenCalledWith('team');
    // Inline mode closes the panel after navigating.
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('remembers the paused animation and can hide itself', () => {
    const { onHide } = renderPet({ defaultOpen: true });
    fireEvent.click(screen.getByRole('button', { name: '暂停动画' }));
    expect(localStorage.getItem('tellurion.pet.paused')).toBe('true');
    expect(screen.getByRole('button', { name: '恢复动画' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '隐藏桌宠' }));
    expect(onHide).toHaveBeenCalled();
  });

  it('opens on hover, lets the pointer cross to an action, then opens exactly that card', () => {
    const onDecision = vi.fn();
    const first = { id: 'a', partnerId: 'codex', channelId: 'one', kind: 'approval' as const };
    const second = { ...first, channelId: 'two', kind: 'question' as const };
    const { onOpen } = renderPet({ waiting: [first, second], onDecision });
    const button = screen.getByRole('button', { name: '展开桌宠' });
    expect(button.querySelectorAll('.pet-face')).toHaveLength(4);
    fireEvent.mouseEnter(button);
    expect(screen.getByText('正在干')).toBeTruthy();
    expect(screen.getByText(/等你处理/)).toBeTruthy();
    expect(screen.getByText(/百分比为已用/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /提问.*回复/ }));
    expect(onDecision).toHaveBeenCalledWith(second);
    expect(onOpen).not.toHaveBeenCalled();
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('closes on leaving and handles a deliberately empty roster', () => {
    vi.useFakeTimers();
    try {
      renderPet({ roster: [], waiting: [] });
      const button = screen.getByRole('button', { name: '展开桌宠' });
      expect(button.querySelector('.pet-count')).toBeNull();
      fireEvent.mouseEnter(button);
      expect(screen.getByText('还没有伙伴')).toBeTruthy();
      fireEvent.mouseLeave(button.parentElement!.parentElement!);
      act(() => { vi.advanceTimersByTime(250); });
      expect(screen.queryByRole('dialog')).toBeNull();
    } finally { vi.useRealTimers(); }
  });

  it('closes with Escape', () => {
    renderPet({ defaultOpen: true });
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.queryByRole('dialog')).toBeNull();
  });
});
