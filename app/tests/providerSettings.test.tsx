import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { I18nProvider } from '@/i18n';
import { ProviderSettingsCard } from '@/components/ProviderSettings';
import { setProviderBridge, type ProviderBridge, type ProviderView } from '@/lib/providers';
import { resetPartnerSettings } from '@/lib/partnerSettings';

const base = (): ProviderView[] => [
  { id: 'claude', kind: 'cli', path: 'C:\\Users\\me\\.local\\bin\\claude.exe', source: 'detected', hasKey: false, billing: 'subscription' },
  { id: 'codex', kind: 'cli', path: 'C:\\tools\\codex.js', source: 'custom', hasKey: false, billing: 'subscription' },
  { id: 'gemini', kind: 'cli', path: null, source: null, hasKey: false, billing: 'subscription' },
  { id: 'deepseek', kind: 'api', path: null, source: null, hasKey: false, billing: 'api' },
];

let views: ProviderView[];
let bridge: ProviderBridge & { [k: string]: ReturnType<typeof vi.fn> };
const ui = () => render(<I18nProvider locale="zh-CN"><ProviderSettingsCard /></I18nProvider>);
const row = (name: string) => screen.getByText(name).closest('li')! as HTMLElement;

describe('Partner connections card', () => {
  beforeEach(() => {
    resetPartnerSettings();
    views = base();
    const ok = () => Promise.resolve({ ok: true as const, data: views });
    bridge = {
      state: vi.fn(ok),
      pickPath: vi.fn(async (id: string) => {
        views = views.map((v) => (v.id === id ? { ...v, path: 'C:\\picked\\gemini.js', source: 'custom' } : v));
        return { ok: true as const, data: views };
      }),
      clearPath: vi.fn(ok),
      setKey: vi.fn(async (key: string | null) => {
        if (key === 'bad') return { ok: false as const, code: 'INVALID' };
        views = views.map((v) => (v.id === 'deepseek' ? { ...v, hasKey: key !== null } : v));
        return { ok: true as const, data: views };
      }),
      setDefaults: vi.fn(async () => ({ ok: true as const, data: true })),
    } as never;
    setProviderBridge(bridge);
  });
  afterEach(() => {
    cleanup();
    setProviderBridge(undefined);
  });

  it('shows which programs were found and where', async () => {
    ui();
    await screen.findByText('伙伴连接');
    expect(within(row('Claude Code')).getByText('已连接')).toBeTruthy();
    expect(within(row('Claude Code')).getByText('自动找到')).toBeTruthy();
    expect(within(row('Codex CLI')).getByRole('button', { name: '改回自动' })).toBeTruthy();
    expect(within(row('Antigravity CLI')).getByText('没找到程序')).toBeTruthy();
  });

  it('picks a program for a partner that was not found', async () => {
    ui();
    await screen.findByText('伙伴连接');
    fireEvent.click(within(row('Antigravity CLI')).getByRole('button', { name: '选择程序' }));
    await waitFor(() => expect(within(row('Antigravity CLI')).getByText('已连接')).toBeTruthy());
    expect(bridge.pickPath).toHaveBeenCalledWith('gemini');
  });

  it('saves the DeepSeek API key without ever showing it back', async () => {
    ui();
    await screen.findByText('伙伴连接');
    const input = within(row('DeepSeek API')).getByLabelText('DeepSeek API Key') as HTMLInputElement;
    expect(input.type).toBe('password');
    fireEvent.change(input, { target: { value: 'bad' } });
    fireEvent.click(within(row('DeepSeek API')).getByRole('button', { name: '保存' }));
    expect(await within(row('DeepSeek API')).findByRole('alert')).toHaveProperty('textContent', '没保存成功，检查一下 API Key');
    fireEvent.change(input, { target: { value: ' sk-0123456789abcdef ' } });
    fireEvent.click(within(row('DeepSeek API')).getByRole('button', { name: '保存' }));
    await waitFor(() => expect(within(row('DeepSeek API')).getByText('API Key 已保存')).toBeTruthy());
    expect(bridge.setKey).toHaveBeenLastCalledWith('sk-0123456789abcdef');
    expect(document.body.textContent).not.toContain('sk-0123456789abcdef');
    expect(within(row('DeepSeek API')).queryByRole('alert')).toBeNull();
  });
});
