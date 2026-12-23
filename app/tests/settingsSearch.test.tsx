import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { I18nProvider } from '@/i18n';
import { SettingsScreen } from '@/screens/SettingsScreen';
import { resetProfile } from '@/lib/profile';
import { resetPartnerSettings } from '@/lib/partnerSettings';
import { resetDrafts } from '@/lib/drafts';
import { createDemoImageGen, setImageGenBridge } from '@/lib/imageGen';

const hostStub = {
  platform: 'win32',
  isDesktop: true,
  onNavigate: () => () => {},
  pet: { resize: () => {}, drag: () => {}, open: () => {}, setVisible: () => {}, isVisible: () => Promise.resolve(true), onVisibility: () => () => {} },
} as unknown as NonNullable<Window['tellurion']>;

const ui = (locale: 'zh-CN' | 'en' = 'zh-CN') =>
  render(
    <I18nProvider locale={locale}>
      <SettingsScreen />
    </I18nProvider>,
  );

const searchBox = () => screen.getByRole('searchbox', { name: /搜索设置项|Search settings/ }) as HTMLInputElement;

describe('SettingsScreen search', () => {
  beforeEach(() => {
    localStorage.clear();
    resetProfile();
    resetPartnerSettings();
    resetDrafts();
    window.tellurion = hostStub;
  });
  afterEach(() => {
    cleanup();
    setImageGenBridge(null);
    delete window.tellurion;
  });

  it('keeps only cards whose title or description matches, case-insensitively', () => {
    ui();
    expect(screen.getByText('设置助手')).toBeTruthy();
    fireEvent.change(searchBox(), { target: { value: '发送键' } });
    expect(screen.getByText('发送键')).toBeTruthy();
    expect(screen.queryByText('设置助手')).toBeNull();
    // Escape the regex-special characters in the hint check.
    fireEvent.change(searchBox(), { target: { value: 'ctrl+enter' } });
    expect(screen.getByText('Ctrl+Enter 发送')).toBeTruthy();
    expect(screen.queryByText('设置助手')).toBeNull();
  });

  it('matches descriptions in English too', () => {
    ui('en');
    fireEvent.change(searchBox(), { target: { value: 'SEND KEY' } });
    expect(screen.getByText('Send key')).toBeTruthy();
    expect(screen.queryByText('Settings assistant')).toBeNull();
  });

  it('finds the image generation card by its title and its description', () => {
    setImageGenBridge(createDemoImageGen());
    ui();
    fireEvent.click(screen.getByRole('button', { name: '能力' }));
    expect(screen.getByRole('heading', { name: '图片生成' })).toBeTruthy();
    fireEvent.change(searchBox(), { target: { value: '图片生成' } });
    expect(screen.getByRole('heading', { name: '图片生成' })).toBeTruthy();
    expect(screen.queryByText('设置助手')).toBeNull();
    // 描述里的供应商也能搜到这张卡。
    fireEvent.change(searchBox(), { target: { value: '火山方舟' } });
    expect(screen.getByRole('heading', { name: '图片生成' })).toBeTruthy();
    expect(screen.queryByText('设置助手')).toBeNull();
  });

  it('shows the empty message with the query when nothing matches', () => {
    ui();
    fireEvent.change(searchBox(), { target: { value: 'zzzz' } });
    expect(screen.getByText('没有找到“zzzz”相关的设置')).toBeTruthy();
    expect(screen.queryByText('设置助手')).toBeNull();
    expect(screen.queryByText('发送键')).toBeNull();
  });

  it('restores only the previous category when the search is cleared', () => {
    ui();
    fireEvent.change(searchBox(), { target: { value: '发送键' } });
    expect(screen.queryByText('设置助手')).toBeNull();
    fireEvent.change(searchBox(), { target: { value: '' } });
    expect(screen.getByText('设置助手')).toBeTruthy();
    expect(screen.queryByText('发送键')).toBeNull();
  });

  it('pressing "/" focuses the search box when not typing elsewhere', () => {
    ui();
    expect(document.activeElement).not.toBe(searchBox());
    fireEvent.keyDown(document.body, { key: '/' });
    expect(document.activeElement).toBe(searchBox());
  });

  it('does not steal "/" while the user is typing in another field', () => {
    ui();
    fireEvent.click(screen.getByRole('button', { name: '个人' }));
    fireEvent.click(screen.getByRole('button', { name: '改称呼 / 换头像' }));
    const nameBox = screen.getByRole('textbox', { name: '称呼' }) as HTMLInputElement;
    nameBox.focus();
    fireEvent.keyDown(nameBox, { key: '/' });
    expect(document.activeElement).toBe(nameBox);
    expect(searchBox().value).toBe('');
  });

  it('send-key option saves Ctrl+Enter mode and updates the note', () => {
    ui();
    fireEvent.click(screen.getByRole('button', { name: '个人' }));
    const enterBtn = screen.getByRole('button', { name: 'Enter 发送' });
    const ctrlBtn = screen.getByRole('button', { name: 'Ctrl+Enter 发送' });
    expect(enterBtn.getAttribute('aria-pressed')).toBe('true');
    expect(ctrlBtn.getAttribute('aria-pressed')).toBe('false');
    expect(screen.getByText('Enter 发送，Shift+Enter 换行')).toBeTruthy();
    fireEvent.click(ctrlBtn);
    expect(localStorage.getItem('tellurion.sendKey')).toBe('ctrl-enter');
    expect(ctrlBtn.getAttribute('aria-pressed')).toBe('true');
    expect(enterBtn.getAttribute('aria-pressed')).toBe('false');
    expect(screen.getByText('Enter 换行，Ctrl+Enter 发送')).toBeTruthy();
    fireEvent.click(enterBtn);
    expect(localStorage.getItem('tellurion.sendKey')).toBe('enter');
  });
});
