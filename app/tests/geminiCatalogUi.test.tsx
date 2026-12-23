import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { PARTNERS } from '@/mock/data';
import { I18nProvider } from '@/i18n';
import { PartnerSettingsList } from '@/components/PartnerSettings';
import { setProviderBridge, type ProviderBridge } from '@/lib/providers';
import { resetPartnerSettings, resolvePartner, setPartnerDefaults } from '@/lib/partnerSettings';
import { effortsFor } from '@/lib/effortLevels';
import {
  parseGeminiCatalog,
  resetGeminiCatalog,
  setGeminiCatalog,
  withGeminiCatalog,
} from '@/lib/geminiCatalog';

const gemini = PARTNERS.find((p) => p.id === 'gemini')!;
const claude = PARTNERS.find((p) => p.id === 'claude')!;

const CATALOG = {
  models: [
    { id: 'gemini-4-neon', efforts: ['low', 'medium', 'high', 'xhigh'] },
    { id: 'gemini-4-carbon', efforts: ['low', 'medium', 'high'] },
    { id: 'gemini-helium', efforts: ['low', 'medium', 'high', 'xhigh'] },
    { id: 'gemini-4-hydrogen', efforts: ['low', 'medium', 'high', 'xhigh'] },
  ],
};

beforeEach(() => {
  localStorage.clear();
  resetGeminiCatalog();
  resetPartnerSettings();
});
afterEach(() => {
  cleanup();
  setProviderBridge(undefined);
  resetGeminiCatalog();
});

describe('geminiCatalog (renderer store)', () => {
  it('parses the providers:state payload and rejects bad shapes', () => {
    expect(parseGeminiCatalog(null)).toBeNull();
    expect(parseGeminiCatalog('x')).toBeNull();
    expect(parseGeminiCatalog({})).toBeNull();
    expect(parseGeminiCatalog({ models: 'x' })).toBeNull();
    expect(parseGeminiCatalog({ models: [] })).toBeNull();
    expect(
      parseGeminiCatalog({ models: [{ id: 42, efforts: ['low'] }, { id: '' }, { id: 'a', efforts: 'low' }] }),
    ).toBeNull();
    expect(
      parseGeminiCatalog({
        models: [
          { id: 'gemini-helium', efforts: ['low', 7, 'high'] },
          { id: 'gemini-helium', efforts: ['medium'] },
          { id: 'bad', efforts: null },
          null,
          { id: 'gemini-4-hydrogen', efforts: ['low'] },
        ],
      }),
    ).toEqual({
      models: [
        { id: 'gemini-helium', efforts: ['low', 'high'] },
        { id: 'gemini-4-hydrogen', efforts: ['low'] },
      ],
    });
  });

  it('replaces the Gemini models with the CLI order and keeps the default when still listed', () => {
    setGeminiCatalog(CATALOG);
    const shaped = withGeminiCatalog(gemini);
    expect(shaped.models).toEqual(['gemini-4-neon', 'gemini-4-carbon', 'gemini-helium', 'gemini-4-hydrogen']);
    expect(shaped.model).toBe('gemini-4-neon');
    // Without a catalog the hardcoded partner comes back untouched.
    resetGeminiCatalog();
    expect(withGeminiCatalog(gemini)).toBe(gemini);
  });

  it('falls back to the first listed family when the saved model is gone', () => {
    setGeminiCatalog({
      models: [
        { id: 'gemini-5-new', efforts: ['low', 'high'] },
        { id: 'gemini-helium', efforts: ['low', 'high'] },
      ],
    });
    const shaped = withGeminiCatalog({ ...gemini, model: 'gemini-4-neon' });
    expect(shaped.models).toEqual(['gemini-5-new', 'gemini-helium']);
    expect(shaped.model).toBe('gemini-5-new');
    // A family the CLI still lists stays selected.
    expect(withGeminiCatalog({ ...gemini, model: 'gemini-helium' }).model).toBe('gemini-helium');
  });

  it('leaves other partners untouched', () => {
    setGeminiCatalog(CATALOG);
    expect(withGeminiCatalog(claude)).toBe(claude);
  });
});

describe('geminiCatalog — efforts', () => {
  it('uses the CLI levels for listed families, dropping unknown ones and sorting low to high', () => {
    setGeminiCatalog({
      models: [
        { id: 'gemini-helium', efforts: ['xhigh', 'low', 'ludicrous', 'high', 'medium', 'low'] },
        { id: 'gemini-4-carbon', efforts: ['high', 'low', 'medium'] },
      ],
    });
    expect(effortsFor(gemini, 'gemini-helium')).toEqual(['low', 'medium', 'high', 'xhigh']);
    expect(effortsFor(gemini, 'gemini-4-carbon')).toEqual(['low', 'medium', 'high']);
  });

  it('falls back to the hand-written Gemini table for unlisted or empty levels', () => {
    setGeminiCatalog({
      models: [
        { id: 'gemini-helium', efforts: ['ludicrous'] },
        { id: 'gemini-4-carbon', efforts: [] },
      ],
    });
    expect(effortsFor(gemini, 'gemini-helium')).toEqual(['low', 'medium', 'high', 'xhigh']);
    expect(effortsFor(gemini, 'gemini-4-carbon')).toEqual(['low', 'medium', 'high']);
    expect(effortsFor(gemini, 'gemini-neon')).toEqual(['low', 'medium', 'high', 'xhigh']);
  });

  it('without a catalog the hardcoded table (now including helium) still answers', () => {
    expect(effortsFor(gemini, 'gemini-helium')).toEqual(['low', 'medium', 'high', 'xhigh']);
    expect(effortsFor(gemini, 'gemini-4-carbon')).toEqual(['low', 'medium', 'high']);
    expect(effortsFor(gemini, 'gemini-4-neon')).toEqual(['low', 'medium', 'high', 'xhigh']);
  });
});

describe('geminiCatalog — resolvePartner', () => {
  it('resolves the Gemini partner with the CLI families and their levels', () => {
    setGeminiCatalog({
      models: [
        { id: 'gemini-helium', efforts: ['low', 'medium', 'high', 'xhigh'] },
        { id: 'gemini-4-carbon', efforts: ['low', 'medium', 'high'] },
      ],
    });
    const p = resolvePartner(gemini);
    expect(p.models).toEqual(['gemini-helium', 'gemini-4-carbon']);
    // The stored default (gemini-4-neon) is no longer listed -> the first family wins.
    expect(p.model).toBe('gemini-helium');
    expect(p.efforts).toEqual(['low', 'medium', 'high', 'xhigh']);
  });

  it('a saved helium pick survives a catalog refresh and keeps the CLI levels', () => {
    setPartnerDefaults('gemini', { model: 'gemini-helium' });
    setGeminiCatalog(CATALOG);
    const p = resolvePartner(gemini);
    expect(p.model).toBe('gemini-helium');
    expect(p.efforts).toEqual(['low', 'medium', 'high', 'xhigh']);
  });

  it('without a catalog the fallback list includes helium', () => {
    const p = resolvePartner(gemini);
    expect(p.models).toEqual(['gemini-4-neon', 'gemini-4-hydrogen', 'gemini-4-carbon', 'gemini-helium']);
    expect(p.model).toBe('gemini-4-neon');
  });
});

describe('geminiCatalog — providers:state wiring', () => {
  it('fills the Gemini model dropdown from the state geminiCatalog and keeps the fallback without one', async () => {
    let catalog: unknown;
    const bridge = {
      state: async () => ({ ok: true as const, data: [], ...(catalog ? { geminiCatalog: catalog } : {}) }),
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
    // No geminiCatalog on the state result: the hardcoded list (with helium) is shown.
    const fallback = (await screen.findByRole('option', { name: 'gemini-4-neon' })).closest('select')! as HTMLSelectElement;
    expect([...fallback.options].map((o) => o.value)).toEqual(gemini.models);

    cleanup();
    resetGeminiCatalog();
    setProviderBridge(undefined);

    catalog = {
      models: [
        { id: 'gemini-4-neon', efforts: ['low', 'medium', 'high', 'xhigh'] },
        { id: 'gemini-4-carbon', efforts: ['low', 'medium', 'high'] },
        { id: 'gemini-helium', efforts: ['low', 'medium', 'high', 'xhigh'] },
        { id: 'gemini-4-hydrogen', efforts: ['low', 'medium', 'high', 'xhigh'] },
        { id: 'gemini-5-future', efforts: ['low', 'high'] },
      ],
    };
    setProviderBridge(bridge);
    render(
      <I18nProvider locale="zh-CN">
        <PartnerSettingsList />
      </I18nProvider>,
    );
    const option = await screen.findByRole('option', { name: 'gemini-5-future' });
    const select = option.closest('select')! as HTMLSelectElement;
    expect([...select.options].map((o) => o.value)).toEqual([
      'gemini-4-neon',
      'gemini-4-carbon',
      'gemini-helium',
      'gemini-4-hydrogen',
      'gemini-5-future',
    ]);
    expect(select.value).toBe('gemini-4-neon');
  });
});

it('keeps Settings responsive and fills a slow CLI listing without remounting', async () => {
  let finish!: (answer:unknown) => void;
  const pending = new Promise(resolve=>{finish=resolve});
  setProviderBridge({
    state: async () => ({ok:true,data:[],geminiCatalog:null}),
    geminiCatalog: () => pending,
  } as unknown as ProviderBridge);
  render(<I18nProvider locale="zh-CN"><PartnerSettingsList /></I18nProvider>);
  expect(await screen.findByRole('option',{name:'gemini-helium'})).toBeTruthy();
  finish({ok:true,data:{models:[{id:'gemini-5-future',efforts:['low','high']}]}});
  expect(await screen.findByRole('option',{name:'gemini-5-future'})).toBeTruthy();
});
