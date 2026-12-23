import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, configure, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { I18nProvider } from '@/i18n';
import { VideoGenCard } from '@/components/VideoGenCard';
import { setVideoGenBridge, type VideoGenBridge, type VideoGenStatus } from '@/lib/videoGen';
import {
  setUpdreamBridge,
  type UpdreamBridge,
  type UpdreamCheck,
  type UpdreamCredits,
  type UpdreamState,
} from '@/lib/updream';

configure({ asyncUtilTimeout: 3000 });

const CLI = 'C:\\Tools\\updream\\updream.exe';
const KEY = 'sk-test1234567890abcdef';

function fakeVideo() {
  const state: VideoGenStatus = {
    settings: { enabled: false },
    keys: { minimax: { set: false }, ark: { set: false } },
    encryption: 'available',
  };
  const bridge = {
    status: vi.fn(async () => ({ ok: true as const, data: JSON.parse(JSON.stringify(state)) as VideoGenStatus })),
    patch: vi.fn(async () => ({ ok: true as const, data: state.settings })),
    setKey: vi.fn(async () => ({ ok: true as const, data: { masked: '••••0000' } })),
    removeKey: vi.fn(async () => ({ ok: true as const, data: null })),
  };
  setVideoGenBridge(bridge as unknown as VideoGenBridge);
  return bridge;
}

function fakeUpdream(start: Partial<UpdreamState> = {}) {
  const state: UpdreamState = { enabled: false, hasKey: false, ...start };
  const bridge = {
    state: vi.fn(async () => ({ ok: true as const, data: { ...state } })),
    set: vi.fn(async (patch: { enabled?: boolean; cliPath?: string }) => {
      if (patch.enabled !== undefined) {
        if (patch.enabled && !state.hasKey) return { ok: false as const, code: 'NO_KEY' };
        if (patch.enabled && !state.cliFound) return { ok: false as const, code: 'NO_CLI' };
        state.enabled = patch.enabled;
      }
      if (patch.cliPath !== undefined) {
        if (patch.cliPath && !patch.cliPath.includes(':\\')) return { ok: false as const, code: 'CLI' };
        state.cliPath = patch.cliPath || undefined;
        state.cliFound = patch.cliPath || undefined;
      }
      return { ok: true as const, data: { ...state } };
    }),
    setKey: vi.fn(async (key: string) => {
      if (!key) {
        state.hasKey = false;
        state.keyHint = undefined;
        state.enabled = false;
        return { ok: true as const, data: { ...state } };
      }
      if (!key.startsWith('sk-')) return { ok: false as const, code: 'BAD_KEY' };
      state.hasKey = true;
      state.keyHint = `sk-${key.slice(3, 5)}…${key.slice(-4)}`;
      return { ok: true as const, data: { ...state } };
    }),
    check: vi.fn(async (): Promise<{ ok: true; data: UpdreamCheck } | { ok: false; code: string }> => ({
      ok: true,
      data: { ok: true, account: 'demo@updream.cn', credits: '1280', version: '1.2.0' },
    })),
    credits: vi.fn(
      async (): Promise<{ ok: true; data: UpdreamCredits } | { ok: false; code: string }> => ({
        ok: true,
        data: state.enabled && state.hasKey ? { available: 1280, frozen: 0 } : null,
      }),
    ),
  };
  setUpdreamBridge(bridge as unknown as UpdreamBridge);
  return bridge;
}

function mount() {
  return render(
    <I18nProvider locale="zh-CN">
      <VideoGenCard />
    </I18nProvider>,
  );
}

const section = () => screen.getByRole('heading', { name: 'Updream 积分' }).closest('.vg-updream') as HTMLElement;
const ready = { hasKey: true, keyHint: 'sk-te…cdef', cliFound: CLI } as const;

describe('Updream 积分区（并进视频生成卡，第 58 项）', () => {
  afterEach(() => {
    cleanup();
    setVideoGenBridge(null);
    setUpdreamBridge(null);
  });

  it('is absent without the Updream bridge, and has no separate card heading', async () => {
    fakeVideo();
    mount();
    expect(await screen.findByRole('heading', { name: '视频生成' })).toBeTruthy();
    expect(screen.queryByRole('heading', { name: 'Updream 积分' })).toBeNull();
  });

  it('loads state and credits, and shows only the masked key hint', async () => {
    fakeVideo();
    const bridge = fakeUpdream({ enabled: true, ...ready });
    mount();
    expect(await screen.findByRole('heading', { name: 'Updream 积分' })).toBeTruthy();
    expect(await within(section()).findByText('已保存 sk-te…cdef')).toBeTruthy();
    expect(await within(section()).findByText('可用 1280 · 冻结 0')).toBeTruthy();
    expect(within(section()).getByText(`已找到 CLI：${CLI}`)).toBeTruthy();
    expect(bridge.state).toHaveBeenCalled();
    expect(bridge.credits).toHaveBeenCalled();
    expect(document.body.textContent).not.toContain(KEY);
  });

  it('keeps the switch off and says what is missing until a key and the CLI are there', async () => {
    fakeVideo();
    fakeUpdream();
    mount();
    const sw = (await screen.findByRole('switch', { name: '开启 Updream 积分' })) as HTMLButtonElement;
    expect(sw.disabled).toBe(true);
    expect(sw.getAttribute('aria-checked')).toBe('false');
    expect(within(section()).getByText('保存 API Key 并找到 Updream CLI 之后才能开启。')).toBeTruthy();
    expect(within(section()).getByText('开启后会显示积分余额。')).toBeTruthy();
    expect(within(section()).getByText('还没找到 Updream CLI')).toBeTruthy();
  });

  it('turns Updream on once ready and refreshes credits after the switch flips', async () => {
    fakeVideo();
    const bridge = fakeUpdream(ready);
    mount();
    const sw = await screen.findByRole('switch', { name: '开启 Updream 积分' });
    expect((sw as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(sw);
    await waitFor(() => expect(bridge.set).toHaveBeenCalledWith({ enabled: true }));
    await waitFor(() => expect(sw.getAttribute('aria-checked')).toBe('true'));
    expect(await within(section()).findByText('可用 1280 · 冻结 0')).toBeTruthy();
  });

  it('maps a refused switch-on to a plain message', async () => {
    fakeVideo();
    const bridge = fakeUpdream(ready);
    bridge.set.mockResolvedValueOnce({ ok: false as const, code: 'NO_CLI' });
    mount();
    fireEvent.click(await screen.findByRole('switch', { name: '开启 Updream 积分' }));
    expect(await within(section()).findByRole('alert')).toBeTruthy();
    expect(within(section()).getByRole('alert').textContent).toBe('找不到 Updream CLI：请填绝对路径，或确认它已安装。');
  });

  it('saves, replaces and removes the key, always showing only the mask', async () => {
    fakeVideo();
    const bridge = fakeUpdream();
    mount();
    await screen.findByRole('heading', { name: 'Updream 积分' });
    const input = () => within(section()).getByLabelText('API Key') as HTMLInputElement;
    fireEvent.change(input(), { target: { value: KEY } });
    fireEvent.click(within(section()).getByRole('button', { name: '保存' }));
    await waitFor(() => expect(bridge.setKey).toHaveBeenCalledWith(KEY));
    expect(await within(section()).findByText('已保存 sk-te…cdef')).toBeTruthy();
    expect(document.body.textContent).not.toContain(KEY);

    fireEvent.click(within(section()).getByRole('button', { name: '更换' }));
    fireEvent.change(input(), { target: { value: 'sk-zzzz9999888877776666' } });
    fireEvent.click(within(section()).getByRole('button', { name: '保存' }));
    await waitFor(() => expect(bridge.setKey).toHaveBeenLastCalledWith('sk-zzzz9999888877776666'));
    expect(await within(section()).findByText('已保存 sk-zz…6666')).toBeTruthy();

    fireEvent.click(within(section()).getByRole('button', { name: '删除' }));
    await waitFor(() => expect(bridge.setKey).toHaveBeenLastCalledWith(''));
    expect(await within(section()).findByText('保存 API Key 并找到 Updream CLI 之后才能开启。')).toBeTruthy();
    expect(within(section()).queryByText(/已保存/)).toBeNull();
  });

  it('maps BAD_KEY and UNAVAILABLE when saving a key fails, and keeps the draft out of the page text', async () => {
    fakeVideo();
    const bridge = fakeUpdream();
    mount();
    await screen.findByRole('heading', { name: 'Updream 积分' });
    const input = within(section()).getByLabelText('API Key') as HTMLInputElement;
    const save = () => within(section()).getByRole('button', { name: '保存' });
    bridge.setKey.mockResolvedValueOnce({ ok: false as const, code: 'BAD_KEY' });
    fireEvent.change(input, { target: { value: 'sk-not-a-real-key' } });
    fireEvent.click(save());
    expect((await within(section()).findByRole('alert')).textContent).toBe('API Key 看起来不对，要是 sk- 开头的一串。');

    bridge.setKey.mockResolvedValueOnce({ ok: false as const, code: 'UNAVAILABLE' });
    fireEvent.click(save());
    await waitFor(() =>
      expect(within(section()).getByRole('alert').textContent).toBe('这台电脑的加密功能用不了，暂时不能保存 API Key。'),
    );
    expect(input.value).toBe('sk-not-a-real-key');
  });

  it('saves the CLI path on blur and maps a relative path to CLI error text', async () => {
    fakeVideo();
    const bridge = fakeUpdream(ready);
    mount();
    await screen.findByRole('heading', { name: 'Updream 积分' });
    const cli = () => within(section()).getByLabelText('Updream CLI 路径（选填）') as HTMLInputElement;
    expect(cli().value).toBe('');
    fireEvent.change(cli(), { target: { value: 'C:\\New\\updream.exe' } });
    fireEvent.blur(cli());
    await waitFor(() => expect(bridge.set).toHaveBeenCalledWith({ cliPath: 'C:\\New\\updream.exe' }));
    expect(await within(section()).findByText('已找到 CLI：C:\\New\\updream.exe')).toBeTruthy();

    bridge.set.mockResolvedValueOnce({ ok: false as const, code: 'CLI' });
    fireEvent.change(cli(), { target: { value: 'relative/updream' } });
    fireEvent.blur(cli());
    await waitFor(() =>
      expect(within(section()).getByRole('alert').textContent).toBe('CLI 路径必须是绝对路径。'),
    );
  });

  it('checks the connection and shows account, credits and version, or the mapped error', async () => {
    fakeVideo();
    const bridge = fakeUpdream({ enabled: true, ...ready });
    mount();
    fireEvent.click(await screen.findByRole('button', { name: '检查连接' }));
    await waitFor(() => expect(bridge.check).toHaveBeenCalled());
    expect(
      await within(section()).findByText('连接正常：账号 demo@updream.cn · 可用积分 1280 · 版本 1.2.0'),
    ).toBeTruthy();

    bridge.check.mockResolvedValueOnce({ ok: true, data: { ok: false, code: 'NO_KEY', message: 'No API key saved.' } });
    fireEvent.click(within(section()).getByRole('button', { name: '检查连接' }));
    expect(await within(section()).findByText('请先保存 API Key 再开启。')).toBeTruthy();

    bridge.check.mockResolvedValueOnce({ ok: false as const, code: 'UNAVAILABLE' });
    fireEvent.click(within(section()).getByRole('button', { name: '检查连接' }));
    expect(await within(section()).findByText('这台电脑的加密功能用不了，暂时不能保存 API Key。')).toBeTruthy();
  });

  it('refreshes credits on demand', async () => {
    fakeVideo();
    const bridge = fakeUpdream({ enabled: true, ...ready });
    mount();
    await screen.findByRole('heading', { name: 'Updream 积分' });
    await within(section()).findByText('可用 1280 · 冻结 0');
    const before = bridge.credits.mock.calls.length;
    bridge.credits.mockResolvedValueOnce({ ok: true, data: { available: 900, frozen: 20 } });
    fireEvent.click(within(section()).getByRole('button', { name: '刷新积分' }));
    expect(await within(section()).findByText('可用 900 · 冻结 20')).toBeTruthy();
    expect(bridge.credits.mock.calls.length).toBeGreaterThan(before);
  });
});
