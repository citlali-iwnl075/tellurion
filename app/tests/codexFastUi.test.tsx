import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { PARTNERS } from '@/mock/data';
import { I18nProvider } from '@/i18n';
import { PartnerCard } from '@/components/PartnerCard';
import { PartnerSettingsList } from '@/components/PartnerSettings';
import { setProviderBridge, type ProviderBridge } from '@/lib/providers';
import { resetPartnerSettings, resolvePartner } from '@/lib/partnerSettings';
import { resetCodexCatalog, setCodexCatalog } from '@/lib/codexCatalog';

const codex = PARTNERS.find((p) => p.id === 'codex')!;
const model = 'gpt-6.3-astra';
const catalog = { models: [{ id: model, efforts: ['low','high'], fast: true }, { id: 'other', efforts: ['low','high'] }] };
const bolt = () => screen.getByRole('button', { name: '快速模式' }) as HTMLButtonElement;
function setup() {
  const records = new Map<string | null, boolean>();
  const get = vi.fn(async (_: string, scope: string | null) => ({ ok: true, data: records.get(scope) ?? records.get(null) ?? false }));
  const set = vi.fn(async (_: string, scope: string | null, enabled: boolean) => {
    records.set(scope, enabled);
    return { ok: true, data: enabled };
  });
  setProviderBridge({
    state: async () => ({ ok: true, data: [], codexCatalog: catalog }), codexFast: get, setCodexFast: set,
    setDefaults: async () => ({ok: true, data: true}),
  } as unknown as ProviderBridge);
  setCodexCatalog(catalog);
  return { get, set, records };
}
function renderCard(teamId?: string, id = 'codex') {
  const card = render(<I18nProvider locale="zh-CN">
    <PartnerCard partner={{ ...resolvePartner(codex, teamId), id }} teamId={teamId} onClose={() => {}} />
  </I18nProvider>);
  fireEvent.click(card.container.querySelector('.pc-pill')!);
  fireEvent.click(screen.getAllByRole('menuitem')[1]!);
  return card;
}

beforeEach(() => {
  localStorage.clear();
  resetCodexCatalog();
  resetPartnerSettings();
});
afterEach(() => {
  cleanup();
  setProviderBridge(undefined);
  resetCodexCatalog();
});

it('uses explicit consent in Settings, scopes by model, and never writes on a model change', async () => {
  const { set } = setup();
  render(<I18nProvider locale="zh-CN"><PartnerSettingsList /></I18nProvider>);
  await waitFor(() => expect(bolt().disabled).toBe(false));
  expect(bolt().getAttribute('aria-pressed')).toBe('false');
  expect(bolt().title).toContain('更多额度');
  expect(bolt().title).toContain('默认');
  expect(set).not.toHaveBeenCalled();
  fireEvent.click(bolt());
  await waitFor(() => expect(bolt().getAttribute('aria-pressed')).toBe('true'));
  expect(set).toHaveBeenCalledWith(model, null, true);
  const menu = screen.getByRole('option', { name: 'other' }).closest('select')!;
  fireEvent.change(menu, {target: { value:'other' }});
  expect(bolt().disabled).toBe(true);
  expect(bolt().getAttribute('aria-pressed')).toBe('false');
  expect(set).toHaveBeenCalledTimes(1);
});

it('writes a team-specific off, preserving the lobby preference on the same model', async () => {
  const { set, records } = setup();
  records.set(null, true);
  renderCard('team-x');
  await waitFor(() => expect(bolt().getAttribute('aria-pressed')).toBe('true'));
  expect(bolt().title).toContain('仅此团队');
  fireEvent.click(bolt());
  await waitFor(() => expect(bolt().getAttribute('aria-pressed')).toBe('false'));
  expect(set).toHaveBeenCalledWith(model, 'team-x', false);
  cleanup();
  renderCard();
  await waitFor(() => expect(bolt().getAttribute('aria-pressed')).toBe('true'));
  expect(set).toHaveBeenCalledTimes(1);
});

it('does not show success until saved and allows retry after a rejected write', async () => {
  const { set } = setup();
  set.mockRejectedValueOnce(new Error('offline'));
  renderCard();
  await waitFor(() => expect(bolt().disabled).toBe(false));
  fireEvent.click(bolt());
  await screen.findByRole('alert');
  expect(bolt().getAttribute('aria-pressed')).toBe('false');
  fireEvent.click(bolt());
  await waitFor(() => expect(bolt().getAttribute('aria-pressed')).toBe('true'));
  expect(screen.queryByRole('alert')).toBeNull();
  act(() => setCodexCatalog(null));
  expect(bolt().disabled).toBe(true);
  expect(bolt().getAttribute('aria-pressed')).toBe('false');
});

it('never enables a custom partner or a non-boolean cache flag', async () => {
  const { get, set } = setup();
  renderCard('team-z', 'custom_same');
  expect(bolt().disabled).toBe(true);
  cleanup();
  setCodexCatalog({ models: [{ id:model, efforts:['low','high'], fast:'true' }] });
  renderCard('team-z');
  expect(bolt().disabled).toBe(true);
  expect(get).not.toHaveBeenCalled();
  expect(set).not.toHaveBeenCalled();
});
