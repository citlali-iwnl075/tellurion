import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { I18nProvider } from '@/i18n';
import { DevicesScreen } from '@/screens/DevicesScreen';
import { SettingsScreen } from '@/screens/SettingsScreen';
import { setProviderBridge, type ProviderView } from '@/lib/providers';
import { resetPartnerSettings } from '@/lib/partnerSettings';
import { setServiceBridge } from '@/lib/service';
import { createDemoService } from '@/mock/memoryService';

const hostStub = {
  platform: 'win32',
  isDesktop: true,
  onNavigate: () => () => {},
  pet: {
    resize: () => {},
    drag: () => {},
    open: () => {},
    setVisible: () => {},
    isVisible: () => Promise.resolve(true),
    onVisibility: () => () => {},
  },
} as unknown as NonNullable<Window['tellurion']>;

let previous: Window['tellurion'];

function installHost() {
  previous = window.tellurion;
  window.tellurion = hostStub;
}

const ui = (node: React.ReactNode) => render(<I18nProvider locale="zh-CN">{node}</I18nProvider>);

afterEach(() => {
  cleanup();
  localStorage.removeItem('tellurion.settings.category');
  if (previous === undefined) delete window.tellurion;
  else window.tellurion = previous;
  previous = undefined;
  setProviderBridge(undefined);
  resetPartnerSettings();
  setServiceBridge(undefined);
});

describe('真 App（有 window.tellurion）不再显示样本资料', () => {
  it('设备页只显示一张空状态卡，样本硬件、已配对设备、看屏伙伴都不出现', () => {
    installHost();
    ui(<DevicesScreen />);

    expect(screen.getByText('设备与远程操控')).toBeTruthy();
    expect(screen.getByText('手机配对和远程画面之后的版本会加。')).toBeTruthy();
    expect(screen.queryByText(/DEMO-PC/)).toBeNull();
    expect(screen.queryByText(/RTX 4070/)).toBeNull();
    expect(screen.queryByText(/已配对/)).toBeNull();
    expect(screen.queryByText(/小明/)).toBeNull();
    expect(screen.queryByText(/Tailscale/)).toBeNull();
  });

  it('设置页不出现样本角标和「Whisper 就绪」胶囊，伙伴数未知时不显示角标', () => {
    installHost();
    ui(<SettingsScreen />);

    expect(screen.queryByText(/位可用/)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '能力' }));
    expect(screen.getByText('能力与工具')).toBeTruthy();
    expect(screen.queryByText(/14 技能/)).toBeNull();
    expect(screen.queryByText(/Whisper 就绪/)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '电脑与设备' }));
    expect(screen.getByText('设备与连接')).toBeTruthy();
    expect(screen.queryByText(/2 台已配对/)).toBeNull();
  });

  it('设置页已拿掉「伙伴与模型」卡片，伙伴列表照常显示（小明 12/17）', async () => {
    installHost();
    const views: ProviderView[] = [
      { id: 'claude', kind: 'cli', path: 'C:\\bin\\claude.exe', source: 'detected', hasKey: false, billing: 'subscription' },
      { id: 'codex', kind: 'cli', path: 'C:\\tools\\codex.js', source: 'custom', hasKey: false, billing: 'subscription' },
      { id: 'gemini', kind: 'cli', path: null, source: null, hasKey: false, billing: 'subscription' },
      { id: 'deepseek', kind: 'api', path: null, source: null, hasKey: false, billing: 'api' },
    ];
    setProviderBridge({
      state: vi.fn(async () => ({ ok: true as const, data: views })),
      pickPath: vi.fn(),
      clearPath: vi.fn(),
      setKey: vi.fn(),
      setDefaults: vi.fn(),
    } as never);

    ui(<SettingsScreen />);

    await waitFor(() => expect(screen.getByRole('combobox', { name: 'Claude的模型' })).toBeTruthy());
    expect(screen.queryByText('伙伴与模型')).toBeNull();
    expect(screen.queryByText(/位可用/)).toBeNull();
  });
});

describe('浏览器预览（没有 window.tellurion）保持样本不变', () => {
  it('设备页仍显示样本硬件与已配对设备', async () => {
    // The preview runs on the demo service (main.tsx sets it).
    setServiceBridge(createDemoService());
    ui(<DevicesScreen />);

    expect(screen.getByText('DEMO-PC（本机主机）')).toBeTruthy();
    expect(screen.getByText(/RTX 4070/)).toBeTruthy();
    // Paired devices now come from the (demo) service's pairing list.
    expect(await screen.findByText('示例设备 · Android 手机')).toBeTruthy();
    expect(screen.getByText('示例设备 · iPad')).toBeTruthy();
    expect(screen.queryByText('手机配对和远程画面之后的版本会加。')).toBeNull();
  });

  it('设置页仍显示样本角标和「Whisper 就绪」胶囊', () => {
    ui(<SettingsScreen />);

    fireEvent.click(screen.getByRole('button', { name: '能力' }));
    expect(screen.getByText('14 技能 · 本机 Whisper')).toBeTruthy();
    expect(screen.getByText('● Whisper 就绪')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '电脑与设备' }));
    expect(screen.getByText('2 台已配对')).toBeTruthy();
  });
});
