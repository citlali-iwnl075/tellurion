// S424: the Codex history choice in the partners card of SettingsScreen.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { I18nProvider, type Locale } from '@/i18n';
import { SettingsScreen } from '@/screens/SettingsScreen';
import { resetPartnerSettings } from '@/lib/partnerSettings';
import { setCodexHistoryBridge, type CodexHistoryMode } from '@/lib/codexHistory';
import type { CodexHistoryResult } from '../src/shared/codexHistory/types';

const ui = (locale: Locale = 'zh-CN') =>
  render(
    <I18nProvider locale={locale}>
      <SettingsScreen />
    </I18nProvider>
  );
const radio = (name: string) => screen.getByRole('radio', { name });
const checked = (name: string) => radio(name).getAttribute('aria-checked');

function bridge(initial: CodexHistoryMode, answer?: () => Promise<CodexHistoryResult>) {
  const get = vi.fn(async (): Promise<CodexHistoryResult> => ({ ok: true, mode: initial }));
  const set = vi.fn(async (mode: CodexHistoryMode): Promise<CodexHistoryResult> => (answer ? answer() : { ok: true, mode }));
  setCodexHistoryBridge({ get, set });
  return { get, set };
}

describe('S424 Codex history choice', () => {
  beforeEach(() => {
    localStorage.clear();
    resetPartnerSettings();
  });
  afterEach(() => {
    cleanup();
    setCodexHistoryBridge(null);
  });

  it('shows the stored choice and saves a new one', async () => {
    const { set } = bridge('off');
    ui();
    await waitFor(() => expect(checked('只存在 Tellurion')).toBe('true'));
    fireEvent.click(radio('也存到 Codex，用团队名'));
    expect(set).toHaveBeenCalledExactlyOnceWith('team');
    await waitFor(() => expect((radio('只存在 Tellurion') as HTMLButtonElement).disabled).toBe(false));
    expect(checked('也存到 Codex，用团队名')).toBe('true');
    expect(checked('只存在 Tellurion')).toBe('false');
  });

  it.each([
    ['a refused write', async (): Promise<CodexHistoryResult> => ({ ok: false, code: 'STORAGE' })],
    ['a broken bridge', async (): Promise<CodexHistoryResult> => Promise.reject(new Error('gone'))],
  ])('goes back and says so after %s', async (_name, answer) => {
    bridge('task', answer);
    ui();
    await waitFor(() => expect(checked('也存到 Codex，用团队名和任务名')).toBe('true'));
    fireEvent.click(radio('只存在 Tellurion'));
    expect((await screen.findByRole('alert')).textContent).toBe('没保存成功');
    expect(checked('也存到 Codex，用团队名和任务名')).toBe('true');
  });

  it('is not offered without the desktop bridge', () => {
    ui();
    expect(screen.queryByTestId('codex-history')).toBeNull();
  });

  it('is found by the settings search and translated', async () => {
    bridge('off');
    ui();
    fireEvent.change(screen.getByRole('searchbox', { name: /搜索设置项/ }), { target: { value: 'Codex 聊天' } });
    expect(screen.getByTestId('codex-history')).toBeTruthy();
    cleanup();
    for (const [locale, title] of [['zh-TW', 'Codex 聊天記錄'], ['en', 'Codex chat history'], ['ja', 'Codex のチャット履歴']] as const) {
      ui(locale);
      expect(screen.getByRole('radiogroup', { name: title })).toBeTruthy();
      cleanup();
    }
  });
});
