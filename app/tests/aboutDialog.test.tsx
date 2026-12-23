import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { I18nProvider } from '@/i18n';
import { SettingsScreen } from '@/screens/SettingsScreen';
import { resetProfile } from '@/lib/profile';
import { resetPartnerSettings } from '@/lib/partnerSettings';
import { resetDrafts } from '@/lib/drafts';

const hostStub = {
  platform: 'win32',
  isDesktop: true,
  onNavigate: () => () => {},
  pet: { resize: () => {}, drag: () => {}, open: () => {}, setVisible: () => {}, isVisible: () => Promise.resolve(true), onVisibility: () => () => {} },
} as unknown as NonNullable<Window['tellurion']>;

describe('About dialog', () => {
  beforeEach(() => {
    vi.stubGlobal('__APP_VERSION__', '0.1.0');
    localStorage.clear();
    resetProfile();
    resetPartnerSettings();
    resetDrafts();
    window.tellurion = hostStub;
  });
  afterEach(() => {
    cleanup();
    delete window.tellurion;
    vi.unstubAllGlobals();
  });

  const open = () => {
    render(
      <I18nProvider locale="zh-CN">
        <SettingsScreen />
      </I18nProvider>,
    );
    fireEvent.click(screen.getByRole('button', { name: '其他' }));
    fireEvent.click(screen.getByRole('button', { name: '开源与关于' }));
  };

  it('opens from the general card and shows title, version and the raw notices', () => {
    open();
    expect(screen.getByRole('dialog')).toBeTruthy();
    expect(screen.getByText('关于 Tellurion')).toBeTruthy();
    expect(screen.getByText('版本 0.1.0')).toBeTruthy();
    expect(screen.getByText('第三方授权')).toBeTruthy();
    const notices = screen.getByText(/lobe-icons/i);
    expect(notices.textContent).toContain('Third-party notices');
  });

  it('closes on Escape', () => {
    open();
    expect(screen.getByRole('dialog')).toBeTruthy();
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('closes when the backdrop is clicked but not when the dialog body is clicked', () => {
    open();
    fireEvent.mouseDown(screen.getByRole('dialog'));
    expect(screen.queryByRole('dialog')).not.toBeNull();
    const backdrop = screen.getByRole('dialog').parentElement as HTMLElement;
    fireEvent.mouseDown(backdrop);
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('closes with the Close button', () => {
    open();
    fireEvent.click(screen.getByRole('button', { name: '关闭' }));
    expect(screen.queryByRole('dialog')).toBeNull();
  });
});
