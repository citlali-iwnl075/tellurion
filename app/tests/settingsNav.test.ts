// S197 (#120): "管理技能" jumps to Settings and scrolls the skills card into view.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { waitFor } from '@testing-library/react';
import { openSettingsSection, scrollToSettingsSection } from '@/lib/settingsNav';

function addSkillsCard(): { card: HTMLElement; scroll: ReturnType<typeof vi.fn> } {
  const card = document.createElement('section');
  card.className = 'card skills-card';
  card.innerHTML = '<h2 class="s-card-title" id="settings-skills-title">技能</h2>';
  const scroll = vi.fn();
  card.scrollIntoView = scroll;
  document.body.appendChild(card);
  return { card, scroll };
}

afterEach(() => {
  document.body.innerHTML = '';
});

describe('settingsNav (S197 #120)', () => {
  it('switches to Settings and scrolls the skills card into view', () => {
    const screens: string[] = [];
    const onNav = (e: Event) => screens.push((e as CustomEvent<string>).detail);
    window.addEventListener('tellurion:navigate', onNav);
    const { card, scroll } = addSkillsCard();
    try {
      openSettingsSection('skills');
      expect(screens).toEqual(['settings']);
      expect(scroll).toHaveBeenCalledWith({ block: 'start' });
    } finally {
      window.removeEventListener('tellurion:navigate', onNav);
      card.remove();
    }
  });

  it('waits for the card to render after the screen switch, then scrolls it', async () => {
    // Real App renders SettingsScreen after the navigate event; the card is not in the DOM yet at click time.
    let card: HTMLElement | null = null;
    let scroll: ReturnType<typeof vi.fn> | null = null;
    openSettingsSection('skills');
    setTimeout(() => {
      const added = addSkillsCard();
      card = added.card;
      scroll = added.scroll;
    }, 70);
    await waitFor(() => expect(scroll).toHaveBeenCalledWith({ block: 'start' }), { timeout: 1500 });
    expect(card).not.toBeNull();
  });

  it('does not throw when the card is missing (e.g. skills card hidden)', () => {
    vi.useFakeTimers();
    try {
      expect(() => scrollToSettingsSection('skills')).not.toThrow();
      // Runs out the polling window instead of leaving timers behind.
      vi.advanceTimersByTime(2100);
    } finally {
      vi.useRealTimers();
    }
  });

  it('is a no-op scroll when the environment has no scrollIntoView', () => {
    const card = document.createElement('section');
    card.className = 'card skills-card';
    card.innerHTML = '<h2 id="settings-skills-title">技能</h2>';
    document.body.appendChild(card);
    expect(typeof card.scrollIntoView).toBe('undefined');
    expect(() => scrollToSettingsSection('skills')).not.toThrow();
  });
});
