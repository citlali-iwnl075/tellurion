import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { I18nProvider } from '@/i18n';
import { ModelSelect } from '@/components/PartnerCard';
import { modelName, resetModelNames, setClaudeCatalog } from '@/lib/modelNames';
import { refreshModelNames } from '@/lib/providerReady';
import { setProviderBridge, type ProviderBridge } from '@/lib/providers';
import { PARTNERS } from '@/mock/data';
import { createClaudeCatalogReader, parseClaudeModels } from '../src/main/claudeCatalog';

// Trimmed from the real handshake of Claude Code 2.1.354.
const MODELS = [
  { value: 'default', displayName: 'Default (recommended)' },
  { value: 'opus', displayName: 'Opus 5.6', resolvedModel: 'claude-opus-5-6' },
  { value: 'fable', displayName: 'Fable 5.2' },
  { value: 'claude-haiku-4-5-20251001', displayName: 'Haiku 4.5' },
];

beforeEach(resetModelNames);
afterEach(() => { cleanup(); setProviderBridge(undefined); });

it('parses the CLI list and drops anything unsafe', () => {
  expect(parseClaudeModels([...MODELS, { value: 'a b', displayName: 'X' }, { value: 'sonnet', displayName: '<b>x</b>' }, null]))
    .toEqual({ labels: { opus: 'Opus 5.6', fable: 'Fable 5.2', 'claude-haiku-4-5-20251001': 'Haiku 4.5' } });
  expect(parseClaudeModels(null)).toBeNull();
  expect(parseClaudeModels([])).toBeNull();
});

it('asks once per five minutes, follows an update, and survives a failed refresh', async () => {
  let time = 0;
  const run = vi.fn(async (): Promise<unknown> => MODELS);
  const reader = createClaudeCatalogReader({ exe: () => 'C:/claude.exe', run, now: () => time });
  await Promise.all([reader.read(), reader.read()]);
  expect(run).toHaveBeenCalledTimes(1);
  time += 6 * 60_000;
  run.mockResolvedValueOnce([{ value: 'opus', displayName: 'Opus 5.7' }]);
  expect((await reader.read())?.labels.opus).toBe('Opus 5.7');
  time += 6 * 60_000;
  run.mockRejectedValueOnce(new Error('gone'));
  expect((await reader.read())?.labels.opus).toBe('Opus 5.7');
});

it('starts nothing without a Claude Code program', async () => {
  const run = vi.fn();
  expect(await createClaudeCatalogReader({ exe: () => null, run }).read()).toBeNull();
  expect(run).not.toHaveBeenCalled();
});

it('names models from the CLI, then from the id, then as stored', () => {
  expect(modelName('opus')).toBe('opus');
  expect(modelName('claude-opus-5-6')).toBe('Opus 5.6');
  expect(modelName('claude-sonnet-5')).toBe('Sonnet 5');
  expect(modelName('claude-haiku-4-5-20251001')).toBe('Haiku 4.5');
  expect(modelName('gpt-6.3-astra')).toBe('gpt-6.3-astra');
  expect(modelName('constructor')).toBe('constructor');
  setClaudeCatalog({ labels: { opus: 'Opus 5.6' } });
  setClaudeCatalog(null);
  expect(modelName('opus')).toBe('Opus 5.6');
});

it('shows the versions in the menu but still saves the alias', async () => {
  setProviderBridge({ claudeCatalog: async () => ({ ok: true, data: parseClaudeModels(MODELS) }) } as unknown as ProviderBridge);
  const pick = vi.fn();
  const claude = PARTNERS.find((p) => p.id === 'claude')!;
  render(<I18nProvider locale="zh-CN"><ModelSelect partner={claude} onPick={pick} /></I18nProvider>);
  refreshModelNames();
  expect(await screen.findByRole('option', { name: 'Opus 5.6' })).toBeTruthy();
  expect(screen.getByRole('option', { name: 'Fable 5.2' })).toBeTruthy();
  fireEvent.change(screen.getByRole('combobox'), { target: { value: 'fable' } });
  expect(pick).toHaveBeenCalledWith('fable');
});
