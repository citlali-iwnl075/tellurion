import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, configure, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { I18nProvider } from '@/i18n';
import { VideoGenCard } from '@/components/VideoGenCard';
import { setVideoGenBridge, type VideoGenBridge, type VideoGenStatus } from '@/lib/videoGen';

configure({ asyncUtilTimeout: 3000 });

const FAKE_KEY = 'test-key-0000-abcd';

function fakeVideo(start: Partial<VideoGenStatus> = {}) {
  const state: VideoGenStatus = {
    settings: { enabled: false },
    keys: { minimax: { set: false }, ark: { set: false } },
    encryption: 'available',
    ...start,
  };
  const bridge = {
    status: vi.fn(async () => ({ ok: true as const, data: JSON.parse(JSON.stringify(state)) as VideoGenStatus })),
    patch: vi.fn(async (p: Record<string, unknown>) => {
      const next = { ...state.settings, ...p } as Record<string, unknown>;
      if (next.endpoint === null) delete next.endpoint;
      if (p.enabled && !(next.model && next.origin)) return { ok: false as const, code: 'INVALID' };
      state.settings = next as VideoGenStatus['settings'];
      return { ok: true as const, data: state.settings };
    }),
    setKey: vi.fn(async (vendor: 'minimax' | 'ark', key: string) => {
      state.keys[vendor] = { set: true, masked: '••••' + key.slice(-4) };
      return { ok: true as const, data: { masked: '••••' + key.slice(-4) } };
    }),
    removeKey: vi.fn(async (vendor: 'minimax' | 'ark') => {
      state.keys[vendor] = { set: false };
      return { ok: true as const, data: null };
    }),
  };
  setVideoGenBridge(bridge as unknown as VideoGenBridge);
  return bridge;
}

function mount() {
  return render(
    <I18nProvider locale="zh-CN">
      <VideoGenCard />
    </I18nProvider>,
  );
}

const enabledWhenReady = async () => {
  const sw = await screen.findByRole('switch', { name: '开启视频生成' });
  return sw as HTMLButtonElement;
};

describe('视频生成卡 (第 8 批)', () => {
  afterEach(() => {
    cleanup();
    setVideoGenBridge(null);
  });

  it('is absent without the bridge', () => {
    mount();
    expect(screen.queryByRole('heading', { name: '视频生成' })).toBeNull();
  });

  it('cannot be turned on until region, model and key are there, and says what is missing', async () => {
    fakeVideo();
    mount();
    const sw = await enabledWhenReady();
    expect(sw.disabled).toBe(true);
    expect(screen.getByText('选好地区、模型并保存 API Key 后就能开启。')).toBeTruthy();
  });

  it('choosing a vendor sets its default model and first region, and turns the feature off', async () => {
    const bridge = fakeVideo();
    mount();
    fireEvent.click(await screen.findByRole('radio', { name: '火山方舟' }));
    await waitFor(() =>
      expect(bridge.patch).toHaveBeenCalledWith({
        vendor: 'ark',
        model: 'doubao-seedance-2-0-260128',
        origin: 'https://ark.cn-beijing.volces.com',
        endpoint: null,
        enabled: false,
      }),
    );
    expect(await screen.findByLabelText('推理接入点（选填）')).toBeTruthy();
    expect((screen.getByLabelText('模型') as HTMLSelectElement).value).toBe('doubao-seedance-2-0-260128');
  });

  it('saves a key, then shows only the masked form; the key never stays in the page', async () => {
    const bridge = fakeVideo({ settings: { enabled: false, vendor: 'minimax', model: 'MiniMax-Hailuo-2.3', origin: 'https://api.minimaxi.com' } });
    const view = mount();
    const input = (await screen.findByLabelText('API Key')) as HTMLInputElement;
    expect(input.type).toBe('password');
    fireEvent.change(input, { target: { value: `  ${FAKE_KEY}  ` } });
    fireEvent.click(screen.getByRole('button', { name: '保存' }));
    expect(await screen.findByText('已保存 ••••abcd')).toBeTruthy();
    expect(bridge.setKey).toHaveBeenCalledWith('minimax', FAKE_KEY);
    expect(view.container.innerHTML).not.toContain(FAKE_KEY);
    const sw = await enabledWhenReady();
    await waitFor(() => expect(sw.disabled).toBe(false));
    fireEvent.click(sw);
    await waitFor(() => expect(bridge.patch).toHaveBeenCalledWith({ enabled: true }));
    await waitFor(() => expect(sw.getAttribute('aria-checked')).toBe('true'));
  });

  it('replace and remove a saved key', async () => {
    const bridge = fakeVideo({
      settings: { enabled: false, vendor: 'minimax', model: 'MiniMax-Hailuo-2.3', origin: 'https://api.minimaxi.com' },
      keys: { minimax: { set: true, masked: '••••9999' }, ark: { set: false } },
    });
    mount();
    fireEvent.click(await screen.findByRole('button', { name: '更换' }));
    expect(screen.getByLabelText('API Key')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '取消' }));
    fireEvent.click(await screen.findByRole('button', { name: '删除' }));
    await waitFor(() => expect(bridge.removeKey).toHaveBeenCalledWith('minimax'));
    expect(await screen.findByLabelText('API Key')).toBeTruthy();
  });

  it('a bad Ark endpoint is caught before saving', async () => {
    const bridge = fakeVideo({ settings: { enabled: false, vendor: 'ark', model: 'doubao-seedance-2-0-260128', origin: 'https://ark.cn-beijing.volces.com' } });
    mount();
    const ep = await screen.findByLabelText('推理接入点（选填）');
    fireEvent.change(ep, { target: { value: 'my-endpoint' } });
    fireEvent.blur(ep);
    expect(await screen.findByText('接入点要以 ep- 开头')).toBeTruthy();
    expect(bridge.patch).not.toHaveBeenCalled();
    fireEvent.change(ep, { target: { value: 'ep-20261217-abcd' } });
    fireEvent.blur(ep);
    await waitFor(() => expect(bridge.patch).toHaveBeenCalledWith({ endpoint: 'ep-20261217-abcd' }));
  });

  it('without encryption everything is locked and it says why', async () => {
    fakeVideo({ encryption: 'unavailable' });
    mount();
    expect(await screen.findByText('这台电脑存不了加密的 API Key，视频生成现在用不了')).toBeTruthy();
    expect((screen.getByLabelText('API Key') as HTMLInputElement).disabled).toBe(true);
    expect((await enabledWhenReady()).disabled).toBe(true);
  });
});

describe('伙伴生成的视频 (S416)', () => {
  afterEach(() => { cleanup(); setVideoGenBridge(null); });

  it('lists them with their state, warns when one may have been billed, and opens finished ones', async () => {
    const bridge = fakeVideo() as unknown as VideoGenBridge;
    const base = { model: 'm', at: Date.now() };
    bridge.jobs = vi.fn(async () => ({ ok: true as const, data: [
      { ...base, id: 'a', state: 'done' as const, prompt: '海边日落' },
      { ...base, id: 'b', state: 'failed' as const, prompt: '小猫跑步', check: true as const },
      { ...base, id: 'c', state: 'generating' as const, prompt: '下雪' },
    ] }));
    bridge.showJob = vi.fn(async () => ({ ok: false as const, code: 'MISSING' }));
    mount();
    expect(await screen.findByText('海边日落')).toBeTruthy();
    expect(screen.getByText(/生成中/)).toBeTruthy();
    expect(screen.getAllByText(/先到厂商后台看看/)).toHaveLength(1);
    const buttons = screen.getAllByRole('button', { name: '打开位置' });
    expect(buttons).toHaveLength(1);
    fireEvent.click(buttons[0]!);
    expect((await screen.findByRole('alert')).textContent).toBe('文件已经不在原来的位置');
    expect(bridge.showJob).toHaveBeenCalledWith('a');
  });

  it('shows nothing before the first video', async () => {
    const bridge = fakeVideo() as unknown as VideoGenBridge;
    bridge.jobs = vi.fn(async () => ({ ok: true as const, data: [] }));
    mount();
    await waitFor(() => expect(bridge.jobs).toHaveBeenCalled());
    expect(screen.queryByText('伙伴生成的视频')).toBeNull();
  });
});
