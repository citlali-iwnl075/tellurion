import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { I18nProvider } from '@/i18n';
import { PartnerSettingsList } from '@/components/PartnerSettings';
import { HomeScreen } from '@/screens/HomeScreen';
import { setServiceBridge } from '@/lib/service';
import { setProviderBridge, type ProviderBridge } from '@/lib/providers';
import { resetCustomPartners } from '@/lib/customPartners';
import { resetPartnerSettings } from '@/lib/partnerSettings';
import { createDemoService, type MemoryService } from '@/mock/memoryService';

let svc: MemoryService;
let providers: ProviderBridge & { setPartnerKey: ReturnType<typeof vi.fn>; testConnection: ReturnType<typeof vi.fn> };

const settings = () => render(<I18nProvider locale="zh-CN"><PartnerSettingsList /></I18nProvider>);
const custom = () => svc.partnerList.filter((p) => p.id.startsWith('custom-'));

async function addQwen() {
  fireEvent.click(screen.getByRole('button', { name: '新增伙伴' }));
  const dialog = screen.getByRole('dialog', { name: '新增伙伴' });
  fireEvent.click(within(dialog).getByRole('radio', { name: /通义千问/ }));
  expect((within(dialog).getByLabelText('网址') as HTMLInputElement).value).toBe('https://dashscope.aliyuncs.com/compatible-mode/v1');
  fireEvent.change(within(dialog).getByLabelText('API Key'), { target: { value: 'sk-test-123' } });
  // No model yet: saving is not possible.
  expect((within(dialog).getByRole('button', { name: '新增伙伴' }) as HTMLButtonElement).disabled).toBe(true);
  fireEvent.click(within(dialog).getByRole('button', { name: '测试连接' }));
  expect(within(dialog).getByText('可能会用掉一点额度')).toBeTruthy();
  await within(dialog).findByText('连上了，找到 2 个模型');
  fireEvent.click(within(dialog).getByRole('button', { name: '+ qwen-max' }));
  // This partner sends no thinking level (the preset would).
  fireEvent.click(within(dialog).getByRole('checkbox', { name: /发送思考强度/ }));
  fireEvent.click(within(dialog).getByRole('button', { name: '新增伙伴' }));
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
}

describe('custom API partners', () => {
  beforeEach(() => {
    localStorage.clear();
    resetPartnerSettings();
    resetCustomPartners();
    svc = createDemoService(Date.now());
    setServiceBridge(svc);
    providers = {
      state: async () => ({ ok: true, data: [] }),
      pickPath: async () => ({ ok: true, data: [] }),
      clearPath: async () => ({ ok: true, data: [] }),
      setKey: async () => ({ ok: true, data: [] }),
      setDefaults: async () => ({ ok: true, data: true }),
      setPartnerKey: vi.fn(async () => ({ ok: true as const, data: true as unknown })),
      testConnection: vi.fn(async () => ({ ok: true as const, data: { via: 'models' as const, models: ['qwen-max', 'qwen-plus'] } })),
    };
    setProviderBridge(providers);
  });
  afterEach(() => {
    cleanup();
    setServiceBridge(undefined);
    setProviderBridge(undefined);
  });

  it('adds a partner: preset address, test connection, pick a model, key goes to main bound to the address', async () => {
    settings();
    await addQwen();
    expect(custom()).toHaveLength(1);
    const p = custom()[0]!;
    expect(p).toMatchObject({ name: '通义千问', brand: 'dashscope', models: ['qwen-max'], model: 'qwen-max', efforts: [] });
    expect(providers.testConnection).toHaveBeenCalledWith({ baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1', apiKey: 'sk-test-123' });
    expect(providers.setPartnerKey).toHaveBeenCalledWith(p.id, 'https://dashscope.aliyuncs.com/compatible-mode/v1', 'sk-test-123');
    // Shown as a new partner card; no slider since it sends no thinking level.
    expect(await screen.findByRole('button', { name: /通义千问/ })).toBeTruthy();
    expect(screen.getByText('没有思考强度可调')).toBeTruthy();
    // Only the custom partner gets a visible edit button; it opens the same dialog.
    const edits = screen.getAllByRole('button', { name: '编辑' });
    expect(edits).toHaveLength(1);
    fireEvent.click(edits[0]!);
    expect(screen.getByRole('dialog', { name: '编辑「通义千问」' })).toBeTruthy();
  });

  it('editing: a new address needs the key again; delete asks first and removes the partner', async () => {
    settings();
    await addQwen();
    fireEvent.click(await screen.findByRole('button', { name: /编辑.*通义千问|通义千问/ }));
    const dialog = screen.getByRole('dialog', { name: '编辑「通义千问」' });
    const save = () => within(dialog).getByRole('button', { name: '保存' }) as HTMLButtonElement;
    expect(save().disabled).toBe(false);
    fireEvent.change(within(dialog).getByLabelText('网址'), { target: { value: 'https://dashscope-intl.aliyuncs.com/compatible-mode/v1' } });
    expect(within(dialog).getByText('换了网址，要重新填 API Key')).toBeTruthy();
    expect(save().disabled).toBe(true);
    fireEvent.change(within(dialog).getByLabelText('网址'), { target: { value: 'http://example.com/v1' } });
    expect(within(dialog).getByText(/只有本机地址/)).toBeTruthy();

    fireEvent.click(within(dialog).getByRole('button', { name: '删除伙伴' }));
    const confirm = within(dialog).getByRole('alertdialog');
    expect(within(confirm).getByText(/聊天记录和用量会保留/)).toBeTruthy();
    fireEvent.click(within(confirm).getByRole('button', { name: '删除伙伴' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(custom()).toHaveLength(0);
    await waitFor(() => expect(screen.queryByText('没有思考强度可调')).toBeNull());
  });

  it('presets carry each vendor own levels and common models (Kimi: low / high / max)', async () => {
    settings();
    fireEvent.click(screen.getByRole('button', { name: '新增伙伴' }));
    const dialog = screen.getByRole('dialog', { name: '新增伙伴' });
    fireEvent.click(within(dialog).getByRole('radio', { name: /Kimi/ }));
    expect(within(dialog).getByText('常用模型')).toBeTruthy();
    fireEvent.click(within(dialog).getByRole('button', { name: '+ kimi-k3.1-pro' }));
    expect(within(dialog).getByRole('checkbox', { name: '发送思考强度（low / high / max）' })).toHaveProperty('checked', true);
    fireEvent.change(within(dialog).getByLabelText('API Key'), { target: { value: 'sk-kimi' } });
    fireEvent.click(within(dialog).getByRole('button', { name: '新增伙伴' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(custom()[0]).toMatchObject({ brand: 'moonshot', baseUrl: 'https://api.moonshot.cn/v1', efforts: ['low', 'high', 'max'], effort: 'high', models: ['kimi-k3.1-pro'] });
    // Shown with its slider, like the built-in partners.
    expect(await screen.findAllByTestId('effort-slider')).toHaveLength(5);
  });

  // 龙娘 review of 31d5375: a typed key must never follow the form to another vendor.
  it('switching to another vendor clears the typed key, so a test never sends it elsewhere', async () => {
    settings();
    fireEvent.click(screen.getByRole('button', { name: '新增伙伴' }));
    const dialog = screen.getByRole('dialog', { name: '新增伙伴' });
    fireEvent.change(within(dialog).getByLabelText('API Key'), { target: { value: 'sk-synthetic-for-kimi' } });
    fireEvent.click(within(dialog).getByRole('radio', { name: /MiniMax/ }));
    expect((within(dialog).getByLabelText('API Key') as HTMLInputElement).value).toBe('');
    fireEvent.click(within(dialog).getByRole('button', { name: '测试连接' }));
    await waitFor(() => expect(providers.testConnection).toHaveBeenCalledTimes(1));
    expect(providers.testConnection).toHaveBeenCalledWith({ baseUrl: 'https://api.minimax.cn/v1' });
    expect(JSON.stringify(providers.testConnection.mock.calls)).not.toContain('sk-synthetic-for-kimi');
  });

  it('a test answer that arrives after the address changed is dropped', async () => {
    let answer!: (v: unknown) => void;
    providers.testConnection.mockImplementationOnce(() => new Promise((r) => (answer = r)));
    settings();
    fireEvent.click(screen.getByRole('button', { name: '新增伙伴' }));
    const dialog = screen.getByRole('dialog', { name: '新增伙伴' });
    fireEvent.change(within(dialog).getByLabelText('API Key'), { target: { value: 'sk-a' } });
    fireEvent.click(within(dialog).getByRole('button', { name: '测试连接' }));
    fireEvent.change(within(dialog).getByLabelText('网址'), { target: { value: 'https://api.moonshot.ai/v1' } });
    await act(async () => answer({ ok: true, data: { via: 'models', models: ['late-model'] } }));
    expect(within(dialog).queryByText(/连上了/)).toBeNull();
    expect(within(dialog).queryByRole('button', { name: '+ late-model' })).toBeNull();
  });

  it('save errors say what happened: changed elsewhere vs. still working', async () => {
    settings();
    await addQwen();
    const record = custom()[0]!;
    fireEvent.click(await screen.findByRole('button', { name: /通义千问/ }));
    let dialog = screen.getByRole('dialog', { name: '编辑「通义千问」' });
    // Someone else edits it first: our revision is stale.
    await act(async () => {
      await svc.patchPartner(record.id, { requestId: 'other', expectedRevision: 1, name: '千问' });
    });
    fireEvent.change(within(dialog).getByLabelText('名字'), { target: { value: '阿问' } });
    fireEvent.click(within(dialog).getByRole('button', { name: '保存' }));
    expect(await within(dialog).findByText('别处刚改过这位伙伴，关掉再打开试一次')).toBeTruthy();

    fireEvent.click(within(dialog).getByRole('button', { name: '取消' }));
    fireEvent.click(await screen.findByRole('button', { name: /千问/ }));
    dialog = screen.getByRole('dialog', { name: '编辑「千问」' });
    const del = vi.spyOn(svc, 'deletePartner').mockResolvedValue({ ok: false, code: 'HTTP 409', status: 409 });
    fireEvent.click(within(dialog).getByRole('button', { name: '删除伙伴' }));
    fireEvent.click(within(within(dialog).getByRole('alertdialog')).getByRole('button', { name: '删除伙伴' }));
    expect(await within(dialog).findByText('这位伙伴还有工作在跑，做完再删')).toBeTruthy();
    fireEvent.click(within(within(dialog).getByRole('alertdialog')).getByRole('button', { name: '删除伙伴' }));
    await waitFor(() => expect(del).toHaveBeenCalledTimes(2));
    // A retry of the same delete reuses its request id.
    expect(del.mock.calls[0]![1]).toBe(del.mock.calls[1]![1]);
  });

  it('a partner added elsewhere shows up on the home page to send to', async () => {
    render(<I18nProvider locale="zh-CN"><HomeScreen /></I18nProvider>);
    await act(async () => {
      await svc.createPartner({ requestId: 'r1', name: '月之暗面', brand: 'moonshot', baseUrl: 'https://api.moonshot.cn/v1', models: ['kimi-latest'], defaultModel: 'kimi-latest', efforts: [] });
    });
    const row = screen.getByRole('group', { name: '发给' });
    expect(await within(row).findByRole('button', { name: /月之暗面/ })).toBeTruthy();
  });
});
