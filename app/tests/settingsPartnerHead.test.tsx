// S172: on a 390px phone the 伙伴 card's title was squeezed into a vertical two-line stack
// (伙 / 伴) because the long hint next to it had flex-shrink 1 and the title had none.
// Fix is inline styles only (no app.css / tellurion.css): title nowrap + no shrink, hint wraps.

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { cleanup, render } from '@testing-library/react';
import { I18nProvider } from '@/i18n';
import { SettingsScreen } from '@/screens/SettingsScreen';

const hostStub = {
  platform: 'win32',
  isDesktop: true,
  onNavigate: () => () => {},
  pet: { resize: () => {}, drag: () => {}, open: () => {}, setVisible: () => {}, isVisible: () => Promise.resolve(true), onVisibility: () => () => {} },
} as unknown as NonNullable<Window['tellurion']>;

describe('S172 设置页「伙伴」卡标题在窄屏不被挤成直排', () => {
  beforeEach(() => {
    localStorage.clear();
    window.tellurion = hostStub;
  });

  afterEach(() => {
    cleanup();
    delete window.tellurion;
  });

  it('标题 nowrap 且不收缩；标题行可换行、说明可收缩并右对齐', () => {
    render(
      <I18nProvider locale="zh-CN">
        <SettingsScreen />
      </I18nProvider>,
    );
    const title = document.getElementById('settings-partners-title') as HTMLElement | null;
    expect(title).toBeTruthy();
    expect(title!.textContent?.trim()).toBe('伙伴');
    expect(title!.style.whiteSpace).toBe('nowrap');
    expect(title!.style.flexShrink).toBe('0');

    const head = title!.parentElement as HTMLElement;
    expect(head.className).toContain('s-card-head');
    expect(head.style.flexWrap).toBe('wrap');

    const hint = head.querySelector(':scope > span:not(.s-card-title)') as HTMLElement | null;
    expect(hint).toBeTruthy();
    expect(hint!.textContent).toContain('改昵称');
    expect(hint!.style.minWidth).toBe('0px');
    expect(hint!.style.flexBasis).toBe('160px');
    expect(hint!.style.textAlign).toBe('right');
  });
});
