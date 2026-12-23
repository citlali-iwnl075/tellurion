import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { I18nProvider } from '@/i18n';
import { App } from '@/App';
import { windowKind } from '@/lib/host';

// Secondary windows load the same page with ?window=…; each must mount only its own root.
const at = (search: string) => window.history.replaceState(null, '', `/${search}`);

describe('window routing', () => {
  afterEach(() => {
    cleanup();
    at('');
  });

  it('knows each window by its query, and anything else is the main app', () => {
    for (const [search, kind] of [
      ['?window=pet', 'pet'],
      ['?window=remote-strip', 'remote-strip'],
      ['?window=remote-capture&source=synthetic', 'remote-capture'],
      ['?window=command-bar', 'command-bar'],
      ['?window=other', 'main'],
      ['', 'main'],
    ] as const) {
      at(search);
      expect(windowKind()).toBe(kind);
    }
  });

  it('the hidden capture page renders nothing (no main app, no strip)', () => {
    at('?window=remote-capture&source=synthetic');
    const { container } = render(<I18nProvider locale="zh-CN"><App /></I18nProvider>);
    expect(container.innerHTML).toBe('');
  });

  it('the floating command bar mounts only its own root', () => {
    at('?window=command-bar');
    render(<I18nProvider locale="zh-CN"><App /></I18nProvider>);
    expect(screen.getByRole('textbox')).toBeTruthy();
    expect(document.querySelector('.cmdbar-root')).toBeTruthy();
  });
});
