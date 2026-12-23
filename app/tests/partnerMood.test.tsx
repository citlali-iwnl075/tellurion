import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { cleanup, render, screen, within } from '@testing-library/react';
import { I18nProvider } from '@/i18n';
import { PARTNERS, type Partner, type QuotaWindow } from '@/mock/data';
import { PartnerChipBar } from '@/components/PartnerCard';
import { partnerMood } from '@/lib/mood';
import { resetPartnerSettings } from '@/lib/partnerSettings';

function withQuota(id: string, quota: QuotaWindow, status?: Partner['status']): Partner {
  const base = PARTNERS.find((p) => p.id === id)!;
  return { ...base, quota, ...(status ? { status } : {}) };
}

function renderBar(partners: Partner[], locale: 'zh-CN' | 'zh-TW' | 'en' | 'ja' = 'zh-CN') {
  return render(
    <I18nProvider locale={locale}>
      <PartnerChipBar partners={partners} teamId="team-a" />
    </I18nProvider>,
  );
}

describe('#49 F5 partnerMood', () => {
  it('shows sweat at 90% and above, even while working', () => {
    expect(partnerMood('idle', { kind: 'h5', usedPercent: 90 })).toBe('tired');
    expect(partnerMood('working', { kind: 'week', usedPercent: 92 })).toBe('tired');
    expect(partnerMood('offline', { kind: 'h5', usedPercent: 99 })).toBe('tired');
  });

  it('sleeps at 100% only when not working', () => {
    expect(partnerMood('idle', { kind: 'h5', usedPercent: 100 })).toBe('sleeping');
    expect(partnerMood('offline', { kind: 'week', usedPercent: 100 })).toBe('sleeping');
    expect(partnerMood('working', { kind: 'h5', usedPercent: 100 })).toBeNull();
  });

  it('stays quiet below 90%, when stale, metered or missing', () => {
    expect(partnerMood('idle', { kind: 'h5', usedPercent: 89 })).toBeNull();
    expect(partnerMood('working', { kind: 'h5', usedPercent: 34 })).toBeNull();
    expect(partnerMood('idle', { kind: 'h5', usedPercent: 100, staleMinutes: 20 })).toBeNull();
    expect(partnerMood('idle', { kind: 'h5', usedPercent: 95, staleMinutes: 16 })).toBeNull();
    expect(partnerMood('idle', { kind: 'metered', usedPercent: null })).toBeNull();
    expect(partnerMood('idle', { kind: 'h5', usedPercent: null })).toBeNull();
    expect(partnerMood('idle', undefined)).toBeNull();
    expect(partnerMood('idle', null)).toBeNull();
  });
});

describe('#49 F5 PartnerChipBar mood glyphs', () => {
  beforeEach(() => {
    localStorage.clear();
    resetPartnerSettings();
  });
  afterEach(cleanup);

  it('puts a sweat drop on a nearly empty working partner and z z on a rested idle one', () => {
    renderBar([
      withQuota('claude', { kind: 'h5', usedPercent: 92 }, 'working'),
      withQuota('codex', { kind: 'week', usedPercent: 100 }, 'idle'),
      PARTNERS.find((p) => p.id === 'gemini')!,
      PARTNERS.find((p) => p.id === 'deepseek')!,
    ]);

    const claude = screen.getByRole('button', { name: /Claude/ });
    const tired = within(claude).getByRole('img', { name: '额度快用完了，有点累' });
    expect(tired.className).toContain('mood-tired');
    expect(tired.querySelector('.mood-drop')).toBeTruthy();
    expect(claude.querySelector('.partner-chip-avatar')!.getAttribute('data-mood')).toBe('tired');

    const codex = screen.getByRole('button', { name: /Codex/ });
    const sleeping = within(codex).getByRole('img', { name: '额度用完了，正在休息' });
    expect(sleeping.className).toContain('mood-sleeping');
    expect(sleeping.querySelectorAll('.mood-z')).toHaveLength(2);
    expect(sleeping.textContent).toBe('zz');
    expect(codex.querySelector('.partner-chip-avatar')!.getAttribute('data-mood')).toBe('sleeping');

    // Plenty of quota, and pay-as-you-go: no glyph at all.
    for (const name of [/Gemini/, /DeepSeek/]) {
      const chip = screen.getByRole('button', { name });
      expect(chip.querySelector('.mood-glyph')).toBeNull();
      expect(chip.querySelector('.partner-chip-avatar')!.getAttribute('data-mood')).toBeNull();
    }
  });

  it('no glyph for a full partner that is still working, nor for a stale number', () => {
    renderBar([
      withQuota('claude', { kind: 'h5', usedPercent: 100 }, 'working'),
      withQuota('codex', { kind: 'week', usedPercent: 95, staleMinutes: 25 }, 'idle'),
    ]);
    for (const name of [/Claude/, /Codex/]) {
      const chip = screen.getByRole('button', { name });
      expect(chip.querySelector('.mood-glyph')).toBeNull();
    }
  });

  it('speaks the four languages like the rest of the team room', () => {
    const partners = [withQuota('claude', { kind: 'h5', usedPercent: 93 }, 'working')];
    const { unmount } = renderBar(partners, 'en');
    expect(screen.getByRole('img', { name: 'Almost out of quota' })).toBeTruthy();
    unmount();

    const { unmount: unmountTw } = renderBar(partners, 'zh-TW');
    expect(screen.getByRole('img', { name: '額度快用完了，有點累' })).toBeTruthy();
    unmountTw();

    const { unmount: unmountJa } = renderBar(partners, 'ja');
    expect(screen.getByRole('img', { name: '利用枠がもうすぐ尽きます' })).toBeTruthy();
    unmountJa();

    renderBar([withQuota('codex', { kind: 'week', usedPercent: 100 }, 'idle')], 'en');
    expect(screen.getByRole('img', { name: 'Out of quota — resting' })).toBeTruthy();
  });
});
