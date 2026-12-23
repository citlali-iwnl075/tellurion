import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { I18nProvider } from '@/i18n';
import { AvatarSettingsCard } from '@/components/AvatarSettings';
import { PartnerBadge } from '@/components/Partner';
import { PARTNERS } from '@/mock/data';
import { setAvatarBridge, type AvatarBridge, type AvatarState } from '@/lib/avatars';
import { resetPartnerSettings } from '@/lib/partnerSettings';

const FACE = 'data:image/png;base64,AAAA';

function fakeBridge() {
  let state: AvatarState = { prefs: { style: 'brand', form: 'chibi' }, credits: [] };
  const listeners = new Set<() => void>();
  const changed = () => listeners.forEach((l) => l());
  const bridge: AvatarBridge = {
    state: async () => state,
    faces: async () => (state.prefs.style === 'character' ? Object.fromEntries(state.credits.map((c) => [c.partnerId, FACE])) : {}),
    full: async (id) => ({ url: FACE, credit: state.credits.find((c) => c.partnerId === id)! }),
    setPrefs: async (p) => {
      state = { ...state, prefs: { ...state.prefs, ...p } };
      changed();
      return state;
    },
    download: async () => {
      state = {
        prefs: { ...state.prefs, style: 'character' },
        credits: ['claude', 'codex', 'gemini'].map((partnerId) => ({ partnerId, form: 'chibi' as const, creators: ['ZipZipPipe'], licence: null, workUrl: 'https://example.com/a' })),
      };
      changed();
      return { state, failed: ['deepseek'] };
    },
    remove: async () => {
      state = { prefs: { ...state.prefs, style: 'brand' }, credits: [] };
      changed();
      return state;
    },
    onChanged: (cb) => {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
  };
  return bridge;
}

const ui = () =>
  render(
    <I18nProvider locale="zh-CN">
      <AvatarSettingsCard />
      <div data-testid="elsewhere">
        <PartnerBadge partner={PARTNERS[0]!} />
      </div>
    </I18nProvider>,
  );

describe('AvatarSettingsCard', () => {
  beforeEach(() => {
    localStorage.clear();
    resetPartnerSettings();
  });
  afterEach(() => {
    cleanup();
    setAvatarBridge(undefined);
  });

  it('without the desktop app it explains that download needs it', () => {
    setAvatarBridge(null);
    ui();
    expect(screen.getByText('桌面版才能下载角色形象。')).toBeTruthy();
    expect((screen.getByRole('button', { name: '下载角色形象' }) as HTMLButtonElement).disabled).toBe(true);
  });

  it('download turns faces on everywhere, names who failed, and remove turns them off', async () => {
    act(() => setAvatarBridge(fakeBridge()));
    ui();
    expect((screen.getByRole('radio', { name: '角色形象' }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: '下载角色形象' }));
    expect(await screen.findByText('DeepSeek 没下载成功，可以再按一次重新下载。')).toBeTruthy();
    await waitFor(() => expect(screen.getByTestId('elsewhere').querySelector('img.p-face')).toBeTruthy());
    expect(screen.getByRole('radio', { name: '角色形象' }).getAttribute('aria-checked')).toBe('true');
    expect(screen.getByRole('button', { name: '重新下载' })).toBeTruthy();

    fireEvent.click(screen.getByRole('radio', { name: '品牌图标' }));
    await waitFor(() => expect(screen.getByTestId('elsewhere').querySelector('img.p-face')).toBeNull());

    fireEvent.click(screen.getByRole('radio', { name: '角色形象' }));
    await waitFor(() => expect(screen.getByTestId('elsewhere').querySelector('img.p-face')).toBeTruthy());
    fireEvent.click(screen.getByRole('button', { name: '删除已下载的图片' }));
    await waitFor(() => expect(screen.getByTestId('elsewhere').querySelector('img.p-face')).toBeNull());
    expect(screen.getByRole('button', { name: '下载角色形象' })).toBeTruthy();
  });

  it('opens the whole picture with the artist credit', async () => {
    const b = fakeBridge();
    act(() => setAvatarBridge(b));
    await b.download();
    ui();
    fireEvent.click(await screen.findByRole('button', { name: '查看 Claude 的原图' }));
    expect(await screen.findByText(/画师：ZipZipPipe/)).toBeTruthy();
    expect(screen.getByRole('link', { name: '原作' }).getAttribute('href')).toBe('https://example.com/a');
    fireEvent.keyDown(window, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });
});
