import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, configure, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { I18nProvider } from '@/i18n';
import { ImageGenCard } from '@/components/ImageGenCard';
import { createDemoImageGen, setImageGenBridge, type ImageGenBridge, type ImageGenStatus } from '@/lib/imageGen';

configure({ asyncUtilTimeout: 3000 });

const FAKE_KEY = 'test-key-0000-abcd';

function fakeImage(start: Partial<ImageGenStatus> = {}) {
  const state: ImageGenStatus = {
    settings: { enabled: false },
    keys: { minimax: { set: false }, ark: { set: false }, openai: { set: false } },
    encryption: 'available',
    ...start,
  };
  const bridge = {
    status: vi.fn(async () => ({ ok: true as const, data: JSON.parse(JSON.stringify(state)) as ImageGenStatus })),
    patch: vi.fn(async (p: Record<string, unknown>) => {
      const next = { ...state.settings, ...p } as Record<string, unknown>;
      if (next.endpoint === null) delete next.endpoint;
      if (p.enabled && !(next.model && next.origin)) return { ok: false as const, code: 'INVALID' };
      if (p.enabled && !state.keys[next.vendor as keyof typeof state.keys]?.set) return { ok: false as const, code: 'INVALID' };
      state.settings = next as ImageGenStatus['settings'];
      return { ok: true as const, data: state.settings };
    }),
    setKey: vi.fn(async (vendor: 'minimax' | 'ark' | 'openai', key: string) => {
      state.keys[vendor] = { set: true, masked: '••••' + key.slice(-4) };
      return { ok: true as const, data: { masked: '••••' + key.slice(-4) } };
    }),
    removeKey: vi.fn(async (vendor: 'minimax' | 'ark' | 'openai') => {
      state.keys[vendor] = { set: false };
      return { ok: true as const, data: null };
    }),
  };
  setImageGenBridge(bridge as unknown as ImageGenBridge);
  return bridge;
}

function mount() {
  return render(
    <I18nProvider locale="zh-CN">
      <ImageGenCard />
    </I18nProvider>,
  );
}

const switchBox = async () => (await screen.findByRole('switch', { name: '开启图片生成' })) as HTMLButtonElement;

const READY = { enabled: false, vendor: 'minimax' as const, model: 'image-01', origin: 'https://api.minimaxi.com' };

describe('图片生成卡 (S193)', () => {
  afterEach(() => {
    cleanup();
    setImageGenBridge(null);
  });

  it('is absent without the bridge', () => {
    mount();
    expect(screen.queryByRole('heading', { name: '图片生成' })).toBeNull();
  });

  it('cannot be turned on until model, origin and key are there, and says what is missing', async () => {
    fakeImage();
    mount();
    const sw = await switchBox();
    expect(sw.disabled).toBe(true);
    expect(screen.getByText('选好供应商、模型和网址并保存 API Key 后就能开启。')).toBeTruthy();
    expect(screen.queryByText(/已保存/)).toBeNull();
  });

  it('choosing a vendor sets its default model and first origin, and turns the feature off', async () => {
    const bridge = fakeImage();
    mount();
    await switchBox();
    fireEvent.click(screen.getByRole('radio', { name: '火山方舟' }));
    await waitFor(() =>
      expect(bridge.patch).toHaveBeenCalledWith({
        vendor: 'ark',
        model: 'doubao-seedream-5-5-261028',
        origin: 'https://ark.cn-beijing.volces.com',
        endpoint: null,
        enabled: false,
      }),
    );
    await waitFor(() => expect(screen.getByRole('radio', { name: '火山方舟' }).getAttribute('aria-checked')).toBe('true'));
    const model = screen.getByLabelText('模型') as HTMLSelectElement;
    expect(model.value).toBe('doubao-seedream-5-5-261028');
    expect(Array.from(model.options).map((o) => o.value)).toEqual(['doubao-seedream-5-5-261028']);
    expect((screen.getByLabelText('API 网址') as HTMLInputElement).value).toBe('https://ark.cn-beijing.volces.com');
    expect(screen.getByLabelText('推理接入点（选填）')).toBeTruthy();

    fireEvent.click(screen.getByRole('radio', { name: 'OpenAI' }));
    await waitFor(() =>
      expect(bridge.patch).toHaveBeenLastCalledWith({
        vendor: 'openai',
        model: 'gpt-image-1',
        origin: 'https://api.openai.com',
        endpoint: null,
        enabled: false,
      }),
    );
    await waitFor(() => expect(screen.queryByLabelText('推理接入点（选填）')).toBeNull());
  });

  it('saves the key with a masked label only, turns on, replaces, cancels and deletes it', async () => {
    const bridge = fakeImage({ settings: READY });
    mount();
    const sw = await switchBox();
    expect(sw.disabled).toBe(true);
    expect(screen.getByText('选好供应商、模型和网址并保存 API Key 后就能开启。')).toBeTruthy();

    const input = screen.getByLabelText('API Key') as HTMLInputElement;
    expect(input.type).toBe('password');
    const save = screen.getByRole('button', { name: '保存' }) as HTMLButtonElement;
    expect(save.disabled).toBe(true);
    fireEvent.change(input, { target: { value: FAKE_KEY } });
    expect(save.disabled).toBe(false);
    fireEvent.click(save);
    await waitFor(() => expect(bridge.setKey).toHaveBeenCalledWith('minimax', FAKE_KEY));
    expect(await screen.findByText('已保存 ••••abcd')).toBeTruthy();
    expect(document.body.innerHTML).not.toContain(FAKE_KEY);
    await waitFor(() => expect(sw.disabled).toBe(false));

    fireEvent.click(sw);
    await waitFor(() => expect(bridge.patch).toHaveBeenCalledWith({ enabled: true }));
    await waitFor(() => expect(sw.getAttribute('aria-checked')).toBe('true'));

    fireEvent.click(sw);
    await waitFor(() => expect(sw.getAttribute('aria-checked')).toBe('false'));
    expect(bridge.patch).toHaveBeenLastCalledWith({ enabled: false });

    fireEvent.click(screen.getByRole('button', { name: '更换' }));
    const again = (await screen.findByLabelText('API Key')) as HTMLInputElement;
    expect(again.value).toBe('');
    fireEvent.click(screen.getByRole('button', { name: '取消' }));
    await waitFor(() => expect(screen.queryByLabelText('API Key')).toBeNull());
    expect(screen.getByText('已保存 ••••abcd')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: '删除' }));
    await waitFor(() => expect(bridge.removeKey).toHaveBeenCalledWith('minimax'));
    expect(await screen.findByLabelText('API Key')).toBeTruthy();
    expect(screen.queryByText('已保存 ••••abcd')).toBeNull();
    await waitFor(() => expect(sw.disabled).toBe(true));
  });

  it('rejects an origin that is not for the chosen vendor and an endpoint without ep-', async () => {
    const bridge = fakeImage({ settings: READY });
    mount();
    await switchBox();
    const origin = screen.getByLabelText('API 网址') as HTMLInputElement;
    fireEvent.change(origin, { target: { value: 'https://ark.cn-beijing.volces.com' } });
    fireEvent.blur(origin);
    expect(screen.getByRole('alert').textContent).toBe('要填 MiniMax 的 API 网址（https:// 开头）');
    expect(bridge.patch).not.toHaveBeenCalled();

    fireEvent.change(origin, { target: { value: 'https://api.minimax.io/' } });
    fireEvent.keyDown(origin, { key: 'Enter' });
    await waitFor(() => expect(bridge.patch).toHaveBeenCalledWith({ origin: 'https://api.minimax.io' }));
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());

    setImageGenBridge(null);
    cleanup();
    const ark = fakeImage({
      settings: { enabled: false, vendor: 'ark', model: 'doubao-seedream-5-5-261028', origin: 'https://ark.cn-beijing.volces.com' },
    });
    mount();
    await switchBox();
    const endpoint = screen.getByLabelText('推理接入点（选填）') as HTMLInputElement;
    fireEvent.change(endpoint, { target: { value: 'not-an-endpoint' } });
    fireEvent.blur(endpoint);
    expect(screen.getByRole('alert').textContent).toBe('接入点要以 ep- 开头');
    expect(ark.patch).not.toHaveBeenCalled();

    fireEvent.change(endpoint, { target: { value: 'ep-20260101-abc' } });
    fireEvent.blur(endpoint);
    await waitFor(() => expect(ark.patch).toHaveBeenCalledWith({ endpoint: 'ep-20260101-abc' }));

    fireEvent.change(endpoint, { target: { value: '  ' } });
    fireEvent.blur(endpoint);
    await waitFor(() => expect(ark.patch).toHaveBeenLastCalledWith({ endpoint: null }));
  });

  it('turns each of the five error codes into plain words', async () => {
    const bridge = fakeImage({
      settings: READY,
      keys: { minimax: { set: true, masked: '••••abcd' }, ark: { set: false }, openai: { set: false } },
    });
    mount();
    await switchBox();
    const cases: [string, string][] = [
      ['FORBIDDEN', '只有主窗口能改图片生成的设置'],
      ['INVALID', '供应商、模型或网址还没选好'],
      ['UNAVAILABLE', '这台电脑存不了加密的 API Key，图片生成现在用不了'],
      ['CORRUPT', '图片生成的配置文件读不了'],
      ['STORAGE', '图片生成的设置存不下来，请再试一次'],
    ];
    for (const [code, text] of cases) {
      bridge.patch.mockResolvedValueOnce({ ok: false as const, code });
      fireEvent.click(screen.getByRole('radio', { name: 'OpenAI' }));
      expect((await screen.findByRole('alert')).textContent).toBe(text);
      await waitFor(() => expect(screen.getByRole('radio', { name: 'MiniMax' }).getAttribute('aria-checked')).toBe('true'));
    }
  });

  it('locks the whole card when encryption is unavailable', async () => {
    fakeImage({ encryption: 'unavailable', settings: READY });
    mount();
    const sw = await switchBox();
    expect(screen.getByText('这台电脑存不了加密的 API Key，图片生成现在用不了')).toBeTruthy();
    expect(sw.disabled).toBe(true);
    for (const name of ['MiniMax', '火山方舟', 'OpenAI']) {
      expect((screen.getByRole('radio', { name }) as HTMLButtonElement).disabled).toBe(true);
    }
    expect((screen.getByLabelText('模型') as HTMLSelectElement).disabled).toBe(true);
    expect((screen.getByLabelText('API 网址') as HTMLInputElement).disabled).toBe(true);
    expect((screen.getByLabelText('API Key') as HTMLInputElement).disabled).toBe(true);
    expect((screen.getByRole('button', { name: '保存' }) as HTMLButtonElement).disabled).toBe(true);
  });

  it('works with the browser-preview demo bridge end to end', async () => {
    setImageGenBridge(createDemoImageGen());
    mount();
    const sw = await switchBox();
    expect(sw.disabled).toBe(true);
    expect((screen.getByLabelText('模型') as HTMLSelectElement).value).toBe('');
    fireEvent.change(screen.getByLabelText('模型'), { target: { value: 'image-01' } });
    await waitFor(() => expect((screen.getByLabelText('模型') as HTMLSelectElement).value).toBe('image-01'));
    fireEvent.change(screen.getByLabelText('API Key'), { target: { value: FAKE_KEY } });
    fireEvent.click(screen.getByRole('button', { name: '保存' }));
    expect(await screen.findByText('已保存 ••••abcd')).toBeTruthy();
    await waitFor(() => expect((screen.getByRole('switch', { name: '开启图片生成' }) as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(screen.getByRole('switch', { name: '开启图片生成' }));
    await waitFor(() => expect(screen.getByRole('switch', { name: '开启图片生成' }).getAttribute('aria-checked')).toBe('true'));
  });
});
