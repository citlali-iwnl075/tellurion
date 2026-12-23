import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { PARTNERS } from '@/mock/data';
import { I18nProvider } from '@/i18n';
import { PartnerSettingsList } from '@/components/PartnerSettings';
import { setProviderBridge, type ProviderBridge } from '@/lib/providers';
import { resetPartnerSettings, resolvePartner } from '@/lib/partnerSettings';
import { effortsFor } from '@/lib/effortLevels';
import { parseCodexCatalog, resetCodexCatalog, setCodexCatalog, withCodexCatalog } from '@/lib/codexCatalog';

const codex = PARTNERS.find((p) => p.id === 'codex')!;
const claude = PARTNERS.find((p) => p.id === 'claude')!;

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

describe('codexCatalog (renderer store)', () => {
  it('parses the providers:state payload and rejects bad shapes', () => {
    expect(parseCodexCatalog(null)).toBeNull();
    expect(parseCodexCatalog('x')).toBeNull();
    expect(parseCodexCatalog({})).toBeNull();
    expect(parseCodexCatalog({ models: 'x' })).toBeNull();
    expect(parseCodexCatalog({ models: [] })).toBeNull();
    expect(parseCodexCatalog({ models: [{ id: 42, efforts: ['low'] }, { id: '' }, { id: 'a', efforts: 'low' }] })).toBeNull();
    expect(
      parseCodexCatalog({
        version: '0.177.1',
        models: [
          { id: 'gpt-6.3-astra', efforts: ['low', 7, 'high'] },
          { id: 'gpt-6.3-astra', efforts: ['medium'] },
          { id: 'bad', efforts: null },
          null,
          { id: 'gpt-6-luna', efforts: ['low'] },
        ],
      }),
    ).toEqual({
      models: [
        { id: 'gpt-6.3-astra', efforts: ['low', 'high'] },
        { id: 'gpt-6-luna', efforts: ['low'] },
      ],
    });
  });

  it('replaces the Codex models with the catalog order and keeps the default when listed', () => {
    setCodexCatalog({
      models: [
        { id: 'gpt-6.3-astra', efforts: ['low'] },
        { id: 'gpt-7-new', efforts: ['low'] },
      ],
    });
    const shaped = withCodexCatalog(codex);
    expect(shaped.models).toEqual(['gpt-6.3-astra', 'gpt-7-new']);
    expect(shaped.model).toBe('gpt-6.3-astra');
    // Without a catalog the hardcoded partner comes back untouched.
    resetCodexCatalog();
    expect(withCodexCatalog(codex)).toBe(codex);
  });

  it('falls back to the first catalog model when the hardcoded default is gone', () => {
    setCodexCatalog({
      models: [
        { id: 'gpt-7-first', efforts: ['low'] },
        { id: 'gpt-7-second', efforts: ['low'] },
      ],
    });
    const shaped = withCodexCatalog(codex);
    expect(shaped.models).toEqual(['gpt-7-first', 'gpt-7-second']);
    expect(shaped.model).toBe('gpt-7-first');
  });

  it('leaves other partners untouched', () => {
    setCodexCatalog({ models: [{ id: 'gpt-7-first', efforts: ['low'] }] });
    expect(withCodexCatalog(claude)).toBe(claude);
  });
});

describe('codexCatalog — efforts', () => {
  it('uses the catalog levels for catalog models, dropping unknown ones and sorting low to high', () => {
    setCodexCatalog({
      models: [
        {
          id: 'gpt-6.3-astra',
          efforts: ['high', 'low', 'ludicrous', 'persistent', 'medium', 'ultra', 'xhigh', 'max'],
        },
      ],
    });
    expect(effortsFor(codex, 'gpt-6.3-astra')).toEqual(['low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent']);
  });

  it('falls back to the hardcoded table when the model is missing or offers no known level', () => {
    setCodexCatalog({
      models: [
        { id: 'gpt-6.3-astra', efforts: ['ludicrous', 'warp'] },
        { id: 'gpt-6.2-sol', efforts: [] },
      ],
    });
    expect(effortsFor(codex, 'gpt-6.3-astra')).toEqual(['low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent']);
    expect(effortsFor(codex, 'gpt-6.2-sol')).toEqual(['low', 'medium', 'high', 'xhigh', 'max', 'ultra']);
    // A model the catalog does not list keeps the hand-written table too.
    expect(effortsFor(codex, 'gpt-6-luna')).toEqual(['low', 'medium', 'high', 'xhigh', 'max']);
  });

  it('without a catalog nothing changes', () => {
    expect(effortsFor(codex, 'gpt-6.3-astra')).toEqual(['low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent']);
    expect(effortsFor(codex, 'gpt-6.2-sol')).toEqual(['low', 'medium', 'high', 'xhigh', 'max', 'ultra']);
  });
});

describe('codexCatalog — resolvePartner', () => {
  it('resolves the Codex partner with the catalog models and levels', () => {
    setCodexCatalog({
      models: [
        { id: 'gpt-6.3-astra', efforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent'] },
        { id: 'gpt-7-new', efforts: ['low', 'high'] },
      ],
    });
    const p = resolvePartner(codex);
    expect(p.models).toEqual(['gpt-6.3-astra', 'gpt-7-new']);
    expect(p.model).toBe('gpt-6.3-astra');
    expect(p.efforts).toEqual(['low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent']);
  });

  it('a saved model the catalog does not list falls back to the catalog default', () => {
    setCodexCatalog({
      models: [
        { id: 'gpt-7-first', efforts: ['low', 'high'] },
        { id: 'gpt-6.2-sol', efforts: ['low', 'high'] },
      ],
    });
    const p = resolvePartner(codex);
    expect(p.model).toBe('gpt-7-first');
    expect(p.efforts).toEqual(['low', 'high']);
    // The saved effort drops to the nearest level the catalog model offers.
    expect(p.effort).toBe('low');
  });
});

describe('codexCatalog — providers:state wiring', () => {
  it('fills the Codex model dropdown from the state codexCatalog and keeps the fallback without one', async () => {
    let catalog: unknown;
    const bridge = {
      state: async () => ({ ok: true as const, data: [], ...(catalog ? { codexCatalog: catalog } : {}) }),
      pickPath: async () => ({ ok: true as const, data: [] }),
      clearPath: async () => ({ ok: true as const, data: [] }),
      setKey: async () => ({ ok: true as const, data: [] }),
      setDefaults: async () => ({ ok: true as const, data: true }),
    } as unknown as ProviderBridge;
    setProviderBridge(bridge);
    render(
      <I18nProvider locale="zh-CN">
        <PartnerSettingsList />
      </I18nProvider>,
    );
    // No codexCatalog on the state result: the hardcoded list is shown.
    const fallback = (await screen.findByRole('option', { name: 'gpt-6.2-sol' })).closest('select')! as HTMLSelectElement;
    expect([...fallback.options].map((o) => o.value)).toEqual(codex.models);

    cleanup();
    resetCodexCatalog();
    setProviderBridge(undefined);

    catalog = {
      version: '0.177.1',
      models: [
        { id: 'gpt-6.3-astra', efforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent'] },
        { id: 'gpt-7-lynx', efforts: ['low', 'high'] },
      ],
    };
    setProviderBridge(bridge);
    render(
      <I18nProvider locale="zh-CN">
        <PartnerSettingsList />
      </I18nProvider>,
    );
    const option = await screen.findByRole('option', { name: 'gpt-7-lynx' });
    const select = option.closest('select')! as HTMLSelectElement;
    expect([...select.options].map((o) => o.value)).toEqual(['gpt-6.3-astra', 'gpt-7-lynx']);
    expect(select.value).toBe('gpt-6.3-astra');
    expect(screen.queryByRole('option', { name: 'gpt-6.2-sol' })).toBeNull();
  });
});
