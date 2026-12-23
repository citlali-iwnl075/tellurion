// S323「关于我」— renderer hook + the card in SettingsScreen (aboutMe bridge from preload).
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { I18nProvider, type Locale } from '@/i18n';
import { SettingsScreen } from '@/screens/SettingsScreen';
import { resetProfile } from '@/lib/profile';
import { resetPartnerSettings } from '@/lib/partnerSettings';
import { resetDrafts } from '@/lib/drafts';
import { setAboutMeBridge, type AboutMeBridge } from '@/lib/aboutMe';
import type { AboutMeResult } from '../src/shared/aboutMe/types';

const hostStub = {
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
} as unknown as NonNullable<Window['tellurion']>;

const ui = (locale: Locale = 'zh-CN') => {
  render(
    <I18nProvider locale={locale}>
      <SettingsScreen />
    </I18nProvider>
  );
  fireEvent.click(document.querySelector('[data-settings-category="personal"]')!);
};

function makeBridge(initial = '', options: { failSet?: string } = {}) {
  let text = initial;
  const get = vi.fn(async (): Promise<AboutMeResult> => ({ ok: true, data: { text } }));
  const set = vi.fn(async (value: string): Promise<AboutMeResult> => {
    if (options.failSet) return { ok: false, code: options.failSet as 'STORAGE' };
    if (typeof value !== 'string') return { ok: false, code: 'INVALID' };
    if (value.length > 1500) return { ok: false, code: 'TOO_LONG' };
    text = value;
    return { ok: true, data: { text } };
  });
  return { bridge: { get, set } as AboutMeBridge, get, set };
}

const textarea = (name = '关于我') => screen.getByRole('textbox', { name }) as HTMLTextAreaElement;
const saveButton = (name = '保存') => screen.getByRole('button', { name }) as HTMLButtonElement;
const count = () => screen.getByTestId('about-me-count').textContent;

describe('S323「关于我」card in SettingsScreen', () => {
  beforeEach(() => {
    localStorage.clear();
    resetProfile();
    resetPartnerSettings();
    resetDrafts();
    window.tellurion = hostStub;
  });
  afterEach(() => {
    cleanup();
    setAboutMeBridge(null);
    delete window.tellurion;
  });

  it('reads the saved text on mount and shows the character count', async () => {
    const { bridge, get } = makeBridge('我是小明，喜欢把话说清楚。');
    setAboutMeBridge(bridge);
    ui();
    expect(screen.getByText('关于我')).toBeTruthy();
    expect(screen.getByText('写一次，所有伙伴开工时都会看到。只存在这台电脑。')).toBeTruthy();
    await waitFor(() => expect(get).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(textarea().value).toBe('我是小明，喜欢把话说清楚。'));
    expect(count()).toBe('13 / 1500');
    expect(saveButton().disabled).toBe(true); // nothing changed yet
  });

  it('saving writes through the bridge and shows the saved hint', async () => {
    const { bridge, set } = makeBridge('');
    setAboutMeBridge(bridge);
    ui();
    await waitFor(() => expect(textarea().value).toBe(''));
    fireEvent.change(textarea(), { target: { value: '你好，我是小明。' } });
    expect(count()).toBe('8 / 1500');
    expect(saveButton().disabled).toBe(false);

    fireEvent.click(saveButton());
    expect(set).toHaveBeenLastCalledWith('你好，我是小明。');
    await waitFor(() => expect(screen.getByText('已保存')).toBeTruthy());
    expect(saveButton().disabled).toBe(true);
    // Reload after saving: a fresh screen sees the stored text.
    cleanup();
    ui();
    await waitFor(() => expect(textarea().value).toBe('你好，我是小明。'));
  });

  it('blocks saving when the text is over 1500 characters', async () => {
    const { bridge, set } = makeBridge('');
    setAboutMeBridge(bridge);
    ui();
    await waitFor(() => expect(textarea().value).toBe(''));

    const tooLong = '字'.repeat(1501);
    fireEvent.change(textarea(), { target: { value: tooLong } });
    expect(count()).toBe('1501 / 1500');
    expect(screen.getByRole('alert').textContent).toBe('超过 1500 字了，请删短一点再保存。');
    expect(saveButton().disabled).toBe(true);
    fireEvent.click(saveButton());
    expect(set).not.toHaveBeenCalled();

    // 1500 characters is fine again.
    fireEvent.change(textarea(), { target: { value: '字'.repeat(1500) } });
    expect(count()).toBe('1500 / 1500');
    expect(screen.queryByRole('alert')).toBeNull();
    expect(saveButton().disabled).toBe(false);
    fireEvent.click(saveButton());
    expect(set).toHaveBeenLastCalledWith('字'.repeat(1500));
    await waitFor(() => expect(screen.getByText('已保存')).toBeTruthy());
  });

  it('shows the failure hint when the store rejects the write', async () => {
    const { bridge, set } = makeBridge('', { failSet: 'STORAGE' });
    setAboutMeBridge(bridge);
    ui();
    await waitFor(() => expect(textarea().value).toBe(''));
    fireEvent.change(textarea(), { target: { value: '试一次' } });
    fireEvent.click(saveButton());
    await waitFor(() => expect(screen.getByText('保存失败，请再试一次。')).toBeTruthy());
    expect(set).toHaveBeenCalledWith('试一次');
    expect(saveButton().disabled).toBe(false); // can try again
  });

  it('is hidden when no bridge exists (browser / phone shell / older preload)', () => {
    ui();
    expect(screen.queryByTestId('about-me-card')).toBeNull();
    expect(screen.queryByRole('textbox', { name: '关于我' })).toBeNull();
  });

  it('is found by the settings search (title and description)', async () => {
    const { bridge } = makeBridge('');
    setAboutMeBridge(bridge);
    ui();
    const searchBox = screen.getByRole('searchbox', { name: /搜索设置项/ }) as HTMLInputElement;
    fireEvent.change(searchBox, { target: { value: '关于我' } });
    expect(screen.getByTestId('about-me-card')).toBeTruthy();
    expect(screen.queryByText('设置助手')).toBeNull();
    fireEvent.change(searchBox, { target: { value: '只存在这台电脑' } });
    expect(screen.getByTestId('about-me-card')).toBeTruthy();
  });

  it('has the four locale texts (zh-CN, zh-TW, en, ja)', async () => {
    const expected: Array<[Locale, string, string]> = [
      ['zh-CN', '关于我', '写一次，所有伙伴开工时都会看到。只存在这台电脑。'],
      ['zh-TW', '關於我', '寫一次，所有夥伴開工時都會看到。只存在這台電腦。'],
      ['en', 'About me', 'Write it once and every partner sees it when they start. Stored only on this computer.'],
      ['ja', 'わたしについて', '一度書けば、どのパートナーも作業を始める時に見られます。このパソコンにだけ保存されます。'],
    ];
    for (const [locale, title, desc] of expected) {
      const { bridge } = makeBridge('');
      setAboutMeBridge(bridge);
      ui(locale);
      expect(screen.getByText(title)).toBeTruthy();
      expect(screen.getByText(desc)).toBeTruthy();
      expect(screen.getByRole('textbox', { name: title })).toBeTruthy();
      cleanup();
    }
  });
});
