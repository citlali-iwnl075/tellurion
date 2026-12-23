// S198 (#135): renderer side — custom model store, PartnerSettingsList dropdown merge,
// ProviderSettingsCard custom-model editor.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within, act } from '@testing-library/react';
import { I18nProvider } from '@/i18n';
import { PARTNERS } from '@/mock/data';
import { PartnerSettingsList } from '@/components/PartnerSettings';
import { ProviderSettingsCard } from '@/components/ProviderSettings';
import { setProviderBridge, type ProviderBridge, type ProviderView } from '@/lib/providers';
import { resetPartnerSettings, resolvePartner, setPartnerDefaults } from '@/lib/partnerSettings';
import { resetCodexCatalog } from '@/lib/codexCatalog';
import {
  addCustomModel,
  customModelsSnapshot,
  ensureCustomModelsLoaded,
  removeCustomModel,
  resetCustomModelsForTest,
  setCustomModelsBridge,
  subscribeCustomModels,
  useCustomModels,
  withCustomModels,
  type CustomModels,
  type CustomModelsBridge,
  type CustomModelsResult,
} from '@/lib/customModels';
import { emptyCustomModels, MAX_CUSTOM_MODELS_PER_PARTNER } from '../../src/shared/customModels/types';

const deepseek = PARTNERS.find((p) => p.id === 'deepseek')!;
const claude = PARTNERS.find((p) => p.id === 'claude')!;
const gemini = PARTNERS.find((p) => p.id === 'gemini')!;

function ok(data: CustomModels): CustomModelsResult<CustomModels> {
  return { ok: true, data };
}

/** In-memory fake of window.tellurion.customModels. */
function fakeCustomBridge(initial: Partial<CustomModels> = {}) {
  let data: CustomModels = { ...emptyCustomModels(), ...initial };
  const calls: Array<{ partner: string; models: string[] }> = [];
  const bridge: CustomModelsBridge = {
    get: vi.fn(async () => ok(data)),
    setPartner: vi.fn(async (partner: string, models: string[]) => {
      calls.push({ partner, models: [...models] });
      data = { ...data, [partner]: [...models] };
      return ok(data);
    }),
  };
  return { bridge, calls, data: () => data };
}

const views = (): ProviderView[] => [
  { id: 'claude', kind: 'cli', path: 'C:\\bin\\claude.exe', source: 'detected', hasKey: false, billing: 'subscription' },
  { id: 'codex', kind: 'cli', path: 'C:\\tools\\codex.js', source: 'custom', hasKey: false, billing: 'subscription' },
  { id: 'gemini', kind: 'cli', path: null, source: null, hasKey: false, billing: 'subscription' },
  { id: 'deepseek', kind: 'api', path: null, source: null, hasKey: false, billing: 'api' },
];

function fakeProviderBridge(list: ProviderView[] = views()): ProviderBridge {
  const okViews = () => Promise.resolve({ ok: true as const, data: list });
  return {
    state: vi.fn(okViews),
    pickPath: vi.fn(okViews),
    clearPath: vi.fn(okViews),
    setKey: vi.fn(okViews),
    setDefaults: vi.fn(async () => ({ ok: true as const, data: true })),
  } as unknown as ProviderBridge;
}

beforeEach(() => {
  localStorage.clear();
  resetCustomModelsForTest();
  resetPartnerSettings();
  resetCodexCatalog();
});

afterEach(() => {
  cleanup();
  setCustomModelsBridge(null);
  setProviderBridge(undefined);
});

describe('lib/customModels (S198 #135)', () => {
  it('stays empty without a bridge; load resolves and mutations answer UNAVAILABLE', async () => {
    expect(customModelsSnapshot()).toEqual(emptyCustomModels());
    await ensureCustomModelsLoaded();
    expect(customModelsSnapshot()).toEqual(emptyCustomModels());
    expect(await addCustomModel('deepseek', 'deepseek-v5')).toEqual({ ok: false, code: 'UNAVAILABLE' });
    expect(await removeCustomModel('deepseek', 'deepseek-v5')).toEqual({ ok: false, code: 'UNAVAILABLE' });
  });

  it('loads the snapshot from the bridge once and notifies subscribers', async () => {
    const { bridge } = fakeCustomBridge({ deepseek: ['deepseek-v5'] });
    setCustomModelsBridge(bridge);
    const seen: CustomModels[] = [];
    const unsubscribe = subscribeCustomModels(() => seen.push(customModelsSnapshot()));
    await ensureCustomModelsLoaded();
    expect(bridge.get).toHaveBeenCalledTimes(1);
    expect(customModelsSnapshot()).toEqual({ ...emptyCustomModels(), deepseek: ['deepseek-v5'] });
    expect(seen).toEqual([{ ...emptyCustomModels(), deepseek: ['deepseek-v5'] }]);
    // Calling again does not re-fetch.
    await ensureCustomModelsLoaded();
    expect(bridge.get).toHaveBeenCalledTimes(1);
    unsubscribe();
  });

  it('adds, dedupes, caps at 20 and removes', async () => {
    const { bridge, calls } = fakeCustomBridge({ deepseek: ['deepseek-v5'] });
    setCustomModelsBridge(bridge);
    await ensureCustomModelsLoaded();

    expect(await addCustomModel('deepseek', 'bad id')).toEqual({ ok: false, code: 'INVALID' });
    expect(await addCustomModel('deepseek', 'a'.repeat(65))).toEqual({ ok: false, code: 'INVALID' });
    expect(bridge.setPartner).not.toHaveBeenCalled();

    // Trims surrounding spaces before validating.
    const added = await addCustomModel('deepseek', '  deepseek-v6  ');
    expect(added).toEqual({ ok: true, data: { ...emptyCustomModels(), deepseek: ['deepseek-v5', 'deepseek-v6'] } });
    expect(calls).toEqual([{ partner: 'deepseek', models: ['deepseek-v5', 'deepseek-v6'] }]);
    expect(customModelsSnapshot().deepseek).toEqual(['deepseek-v5', 'deepseek-v6']);

    // Duplicate: no bridge call, list unchanged.
    expect(await addCustomModel('deepseek', 'deepseek-v5')).toEqual({ ok: true, data: customModelsSnapshot() });
    expect(calls).toHaveLength(1);

    // 20-entry cap: fill up to 20, the 21st is rejected in the renderer before hitting the bridge.
    const rest = Array.from({ length: 18 }, (_, i) => `deepseek-x-${i}`);
    for (const id of rest) expect((await addCustomModel('deepseek', id)).ok).toBe(true);
    expect(customModelsSnapshot().deepseek).toHaveLength(MAX_CUSTOM_MODELS_PER_PARTNER);
    const before = calls.length;
    expect(await addCustomModel('deepseek', 'deepseek-x-over')).toEqual({ ok: false, code: 'LIMIT' });
    expect(calls).toHaveLength(before);

    // Remove existing → bridge called with the rest; removing an absent id is a no-op.
    const removed = await removeCustomModel('deepseek', 'deepseek-x-0');
    expect(removed.ok).toBe(true);
    expect(customModelsSnapshot().deepseek).not.toContain('deepseek-x-0');
    expect(customModelsSnapshot().deepseek).toHaveLength(19);
    const afterRemove = calls.length;
    expect(await removeCustomModel('deepseek', 'not-there')).toEqual({ ok: true, data: customModelsSnapshot() });
    expect(calls).toHaveLength(afterRemove);
  });

  it('propagates a bridge error code and keeps the snapshot; a thrown bridge maps to UNAVAILABLE', async () => {
    const { bridge } = fakeCustomBridge();
    const setPartner = vi.fn(async () => ({ ok: false as const, code: 'STORAGE' as const }));
    setCustomModelsBridge({ ...bridge, setPartner });
    await ensureCustomModelsLoaded();
    expect(await addCustomModel('claude', 'claude-next')).toEqual({ ok: false, code: 'STORAGE' });
    expect(customModelsSnapshot().claude).toEqual([]);

    const throwing: CustomModelsBridge = {
      get: async () => ok(emptyCustomModels()),
      setPartner: async () => {
        throw new Error('ipc gone');
      },
    };
    setCustomModelsBridge(throwing);
    await ensureCustomModelsLoaded();
    expect(await addCustomModel('claude', 'claude-next')).toEqual({ ok: false, code: 'UNAVAILABLE' });
  });

  it('withCustomModels only touches the four built-in partners and appends unseen ids', async () => {
    setCustomModelsBridge(fakeCustomBridge({ claude: ['claude-opus-4-9', 'opus'], gemini: ['gemini-4-vega'] }).bridge);
    // Snapshot is still empty until loaded.
    expect(withCustomModels(claude)).toBe(claude);
    await ensureCustomModelsLoaded();
    // 'opus' already exists as a built-in alias → not duplicated.
    expect(withCustomModels(claude).models).toEqual([...claude.models, 'claude-opus-4-9']);
    expect(withCustomModels(gemini).models).toEqual([...gemini.models, 'gemini-4-vega']);

    const customApi = { id: 'custom-api', models: ['x'] };
    expect(withCustomModels(customApi)).toBe(customApi);
    // Built-in partners without custom ids keep the same object.
    expect(withCustomModels(deepseek)).toBe(deepseek);
  });

  it('resolvePartner merges the loaded custom ids into the models list and accepts a saved custom model', async () => {
    const { bridge } = fakeCustomBridge({ deepseek: ['deepseek-v5'] });
    setCustomModelsBridge(bridge);
    await ensureCustomModelsLoaded();

    const merged = withCustomModels(deepseek);
    expect(merged.models).toEqual([...deepseek.models, 'deepseek-v5']);

    // Saving a custom model as default only works once it is in the list.
    setPartnerDefaults('deepseek', { model: 'deepseek-v5' });
    const resolved = resolvePartner(deepseek);
    expect(resolved.model).toBe('deepseek-v5');
    expect(resolved.models).toContain('deepseek-v5');
    // Effort list falls back to the partner's levels for unknown models (no throw).
    expect(resolved.efforts.length).toBeGreaterThan(0);
    expect(resolved.efforts).toContain(resolved.effort);

    // Remove it → the saved model is no longer in the list, so resolvePartner falls back.
    await removeCustomModel('deepseek', 'deepseek-v5');
    const fallen = resolvePartner(deepseek);
    expect(fallen.model).toBe('deepseek-flash');
    expect(fallen.models).toEqual(deepseek.models);
  });

  it('useCustomModels hook re-renders after an add', async () => {
    setCustomModelsBridge(fakeCustomBridge().bridge);
    let renders = 0;
    function Probe() {
      renders += 1;
      const all = useCustomModels();
      return <span data-testid="probe">{all.claude.join(',')}</span>;
    }
    render(<Probe />);
    expect(screen.getByTestId('probe').textContent).toBe('');
    await act(() => addCustomModel('claude', 'claude-next'));
    expect(screen.getByTestId('probe').textContent).toBe('claude-next');
    expect(renders).toBeGreaterThanOrEqual(2);
  });
});

describe('PartnerSettingsList — "默认模型" dropdown gets the custom ids (S198 #135)', () => {
  it('shows custom models after the built-ins and refreshes live when one is added', async () => {
    setProviderBridge(fakeProviderBridge());
    const { bridge } = fakeCustomBridge({ deepseek: ['deepseek-v5'] });
    setCustomModelsBridge(bridge);
    render(
      <I18nProvider locale="zh-CN">
        <PartnerSettingsList />
      </I18nProvider>
    );
    const option = await screen.findByRole('option', { name: 'deepseek-v5' });
    const select = option.closest('select')! as HTMLSelectElement;
    expect([...select.options].map((o) => o.value)).toEqual(['deepseek-flash', 'deepseek-v4-pro', 'deepseek-v5']);
    // Built-in default stays selected; custom ids are appended, not inserted before.
    expect(select.value).toBe('deepseek-flash');

    await act(() => addCustomModel('deepseek', 'deepseek-v6'));
    await waitFor(() => expect(screen.getByRole('option', { name: 'deepseek-v6' })).toBeTruthy());
    expect([...select.options].map((o) => o.value)).toEqual(['deepseek-flash', 'deepseek-v4-pro', 'deepseek-v5', 'deepseek-v6']);
  });
});

describe('ProviderSettingsCard — custom models editor (S198 #135)', () => {
  const row = (name: string) => screen.getByText(name).closest('li')! as HTMLElement;
  const ui = () =>
    render(
      <I18nProvider locale="zh-CN">
        <ProviderSettingsCard />
      </I18nProvider>
    );

  it('shows one custom-model section per built-in partner and lists loaded ids', async () => {
    setProviderBridge(fakeProviderBridge());
    setCustomModelsBridge(fakeCustomBridge({ deepseek: ['deepseek-v5'] }).bridge);
    ui();
    await screen.findByText('伙伴连接');
    expect(screen.getAllByText('自订模型')).toHaveLength(4);
    const ds = row('DeepSeek API');
    expect(await within(ds).findByText('deepseek-v5')).toBeTruthy();
    expect(within(ds).getByText('1/20')).toBeTruthy();
    expect(within(ds).getByLabelText('自订模型 id')).toBeTruthy();
    // Empty partners show the placeholder text.
    expect(within(row('Claude Code')).getByText('还没有自订模型')).toBeTruthy();
  });

  it('adds a valid id, rejects invalid / duplicate ids, and removes a chip', async () => {
    setProviderBridge(fakeProviderBridge());
    const { bridge, calls } = fakeCustomBridge();
    setCustomModelsBridge(bridge);
    ui();
    await screen.findByText('伙伴连接');
    const cl = row('Claude Code');
    const input = within(cl).getByLabelText('自订模型 id') as HTMLInputElement;
    const addBtn = within(cl).getByRole('button', { name: '加入' });

    // Unsafe id → local error, bridge not called.
    fireEvent.change(input, { target: { value: 'bad id' } });
    fireEvent.click(addBtn);
    expect(await within(cl).findByRole('alert')).toHaveProperty(
      'textContent',
      '模型 id 只能用字母、数字和 . _ - : /，长度 1–64，首字必须是字母或数字'
    );
    expect(calls).toHaveLength(0);

    // Valid id → chip appears, input clears, bridge got the appended list.
    fireEvent.change(input, { target: { value: '  claude-opus-4-9 ' } });
    fireEvent.click(addBtn);
    expect(await within(cl).findByText('claude-opus-4-9')).toBeTruthy();
    expect(calls).toEqual([{ partner: 'claude', models: ['claude-opus-4-9'] }]);
    expect(input.value).toBe('');
    expect(within(cl).queryByRole('alert')).toBeNull();
    expect(within(cl).getByText('1/20')).toBeTruthy();

    // Same id again → duplicate message, no extra bridge call.
    fireEvent.change(input, { target: { value: 'claude-opus-4-9' } });
    fireEvent.click(addBtn);
    expect(await within(cl).findByRole('alert')).toHaveProperty('textContent', '这个模型 id 已经加过了');
    expect(calls).toHaveLength(1);

    // Remove → chip disappears, bridge called with an empty list.
    fireEvent.click(within(cl).getByRole('button', { name: '移除 claude-opus-4-9' }));
    await waitFor(() => expect(within(cl).queryByText('claude-opus-4-9')).toBeNull());
    expect(calls).toEqual([
      { partner: 'claude', models: ['claude-opus-4-9'] },
      { partner: 'claude', models: [] },
    ]);
    expect(within(cl).getByText('还没有自订模型')).toBeTruthy();
  });

  it('shows the limit state at 20 models and hides the add button when full', async () => {
    setProviderBridge(fakeProviderBridge());
    const full = Array.from({ length: 20 }, (_, i) => `gemini-4-next-${i}`);
    setCustomModelsBridge(fakeCustomBridge({ gemini: full }).bridge);
    ui();
    await screen.findByText('伙伴连接');
    const gm = row('Antigravity CLI');
    expect(await within(gm).findByText('gemini-4-next-19')).toBeTruthy();
    expect(within(gm).getByText('20/20')).toBeTruthy();
    expect(within(gm).getByText('已达上限')).toBeTruthy();
    expect((within(gm).getByRole('button', { name: '加入' }) as HTMLButtonElement).disabled).toBe(true);
  });

  it('shows a save error when the bridge refuses the write', async () => {
    setProviderBridge(fakeProviderBridge());
    const { bridge } = fakeCustomBridge();
    setCustomModelsBridge({
      ...bridge,
      setPartner: async () => ({ ok: false, code: 'STORAGE' }),
    });
    ui();
    await screen.findByText('伙伴连接');
    const ds = row('DeepSeek API');
    fireEvent.change(within(ds).getByLabelText('自订模型 id'), { target: { value: 'deepseek-v5' } });
    fireEvent.click(within(ds).getByRole('button', { name: '加入' }));
    expect(await within(ds).findByRole('alert')).toHaveProperty('textContent', '没保存成功，请再试一次');
    expect(within(ds).queryByText('deepseek-v5')).toBeNull();
  });
});
