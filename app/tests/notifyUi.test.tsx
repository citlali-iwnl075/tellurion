// S154 (#113): renderer side — settings switch (default ON) + toast-click routing into the team / private chat.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { NotifyBridge, NotifyOpenTarget, NotifySettingsResult } from '../src/shared/notify/settings';
import { I18nProvider } from '@/i18n';
import { NotifyCard } from '@/components/NotifyCard';
import { SettingsScreen } from '@/screens/SettingsScreen';
import { App } from '@/App';
import { setServiceBridge } from '@/lib/service';
import { createDemoService } from '@/mock/memoryService';
import { resetProfile } from '@/lib/profile';
import { resetPartnerSettings } from '@/lib/partnerSettings';
import { resetDrafts } from '@/lib/drafts';

vi.mock('@/lib/teams', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/teams')>();
  return { ...actual, openTeam: vi.fn(actual.openTeam) };
});

import { openTeam } from '@/lib/teams';

const NOW = new Date(2026, 11, 18, 10, 0).getTime();

function installHost(notify?: Partial<NotifyBridge>) {
  const opened: Array<(target: NotifyOpenTarget) => void> = [];
  const setLocale = vi.fn();
  const bridge: NotifyBridge = {
    get: async () => ({ ok: true, data: { enabled: true } }),
    patch: async (patch): Promise<NotifySettingsResult> => ({ ok: true, data: { enabled: patch.enabled } }),
    setLocale: (locale: string) => setLocale(locale),
    onOpen: (cb) => {
      opened.push(cb);
      return () => undefined;
    },
    ...notify,
  };
  (window as unknown as { tellurion?: unknown }).tellurion = {
    platform: 'win32',
    isDesktop: true,
    onNavigate: () => () => {},
    pet: {
      resize: () => {},
      drag: () => {},
      open: () => {},
      setVisible: () => {},
      isVisible: () => Promise.resolve(true),
      onVisibility: () => () => {},
    },
    notify: bridge,
  };
  return { opened, setLocale };
}

const wrap = (children: React.ReactNode, locale: 'zh-CN' | 'zh-TW' | 'en' | 'ja' = 'zh-CN') => (
  <I18nProvider locale={locale}>{children}</I18nProvider>
);

beforeEach(() => {
  localStorage.clear();
  resetProfile();
  resetPartnerSettings();
  resetDrafts();
  setServiceBridge(createDemoService(NOW));
  vi.mocked(openTeam).mockClear();
});

afterEach(() => {
  cleanup();
  delete window.tellurion;
});

describe('S154 notification settings card', () => {
  it('shows the switch ON by default from main and flips only after a confirmed write', async () => {
    const patch = vi.fn(async (p: { enabled: boolean }): Promise<NotifySettingsResult> => ({ ok: true, data: { enabled: p.enabled } }));
    const { setLocale } = installHost({ patch });
    render(wrap(<NotifyCard />));
    const sw = await screen.findByRole('switch', { name: '有动静时提醒我' });
    expect(sw.getAttribute('aria-checked')).toBe('true');
    // I18nProvider pushes the app language so main localizes toast text.
    expect(setLocale).toHaveBeenCalledWith('zh-CN');

    fireEvent.click(sw);
    await waitFor(() => expect(sw.getAttribute('aria-checked')).toBe('false'));
    expect(patch).toHaveBeenCalledWith({ enabled: false });

    fireEvent.click(sw);
    await waitFor(() => expect(sw.getAttribute('aria-checked')).toBe('true'));
    expect(patch).toHaveBeenLastCalledWith({ enabled: true });
  });

  it('reads a stored OFF from main and keeps the old value when the write fails', async () => {
    const patch = vi.fn(async (): Promise<NotifySettingsResult> => ({ ok: false, code: 'IO' }));
    installHost({ get: async () => ({ ok: true, data: { enabled: false } }), patch });
    render(wrap(<NotifyCard />));
    const sw = await screen.findByRole('switch', { name: '有动静时提醒我' });
    await waitFor(() => expect(sw.getAttribute('aria-checked')).toBe('false'));

    fireEvent.click(sw);
    await waitFor(() => expect(patch).toHaveBeenCalledWith({ enabled: true }));
    await waitFor(() => expect(sw.getAttribute('aria-checked')).toBe('false'));
  });

  it('works in a plain browser without a bridge (default ON, remembered locally)', () => {
    delete window.tellurion;
    render(wrap(<NotifyCard />));
    const sw = screen.getByRole('switch', { name: '有动静时提醒我' });
    expect(sw.getAttribute('aria-checked')).toBe('true');
    fireEvent.click(sw);
    expect(sw.getAttribute('aria-checked')).toBe('false');
    expect(localStorage.getItem('tellurion.notify.enabled')).toBe('false');
  });

  it('appears in the Settings screen, matches search, and is labelled in all four languages', () => {
    installHost();
    render(wrap(<SettingsScreen />, 'zh-CN'));
    const box = screen.getByRole('searchbox', { name: /搜索设置项/ }) as HTMLInputElement;
    fireEvent.change(box, { target: { value: '进度通知' } });
    expect(screen.getByTestId('notify-card')).toBeTruthy();
    expect(screen.queryByText('发送键')).toBeNull();
    cleanup();

    for (const [locale, label] of [
      ['zh-CN', '有动静时提醒我'],
      ['zh-TW', '有動靜時提醒我'],
      ['en', 'Notify me about partner activity'],
      ['ja', 'パートナーの動きを通知する'],
    ] as const) {
      render(wrap(<NotifyCard />, locale));
      expect(screen.getByRole('switch', { name: label })).toBeTruthy();
      cleanup();
    }
  });
});

describe('S154 toast click routing', () => {
  it('opens the team, or the team parallel view for a private chat, when a toast is clicked', async () => {
    const { opened } = installHost();
    render(wrap(<App />));
    await waitFor(() => expect(opened).toHaveLength(1));

    opened[0]({ channelId: 'tellurion', teamId: 'tellurion', direct: false });
    expect(openTeam).toHaveBeenCalledWith('tellurion');

    opened[0]({ channelId: 'd-tellurion-claude', teamId: 'tellurion', direct: true });
    expect(openTeam).toHaveBeenCalledWith('tellurion', { view: 'parallel', teamId: 'tellurion' });
  });

  it('does nothing when the preload has no notify bridge (older desktop / browser)', () => {
    (window as unknown as { tellurion?: unknown }).tellurion = {
      platform: 'win32',
      isDesktop: true,
      onNavigate: () => () => {},
      pet: {
        resize: () => {},
        drag: () => {},
        open: () => {},
        setVisible: () => {},
        isVisible: () => Promise.resolve(true),
        onVisibility: () => () => {},
      },
    };
    expect(() => render(wrap(<App />))).not.toThrow();
  });
});
