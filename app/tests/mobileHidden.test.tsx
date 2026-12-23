// S171 (#96): desktop-only entries are hidden in the phone shell.
// The shell is decided by isMobileShell() (mobile/scripts/build.mjs sets VITE_TELLURION_SHELL=mobile
// at build time); window width must NOT matter — a narrowed desktop window keeps everything.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, configure, fireEvent, render, screen } from '@testing-library/react';
import { I18nProvider } from '@/i18n';
import { SettingsScreen } from '@/screens/SettingsScreen';
import { VoiceButton } from '@/components/VoiceButton';
import { TranscribeFileButton } from '@/components/TranscribeFileButton';
import { resetProfile } from '@/lib/profile';
import { resetPartnerSettings } from '@/lib/partnerSettings';
import { resetDrafts } from '@/lib/drafts';
import { setSttBridge, type SttBridge, type SttStatus } from '@/lib/stt';
import { isMobileShell } from '@/lib/platform';

vi.mock('@/lib/platform', () => ({ isMobileShell: vi.fn(() => false) }));

// Cards that need their own IPC bridge to render anything. Replace them with one-line stubs so this
// test checks exactly what SettingsScreen decides to mount, not what the cards do internally.
vi.mock('@/components/ProviderSettings', async (orig) => ({
  ...(await orig<typeof import('@/components/ProviderSettings')>()),
  ProviderSettingsCard: () => <div>伙伴连接</div>,
}));
vi.mock('@/components/SkillCatalogCard', async (orig) => ({
  ...(await orig<typeof import('@/components/SkillCatalogCard')>()),
  SkillCatalogCard: () => <div>技能</div>,
}));
vi.mock('@/components/KnowledgeCard', async (orig) => ({
  ...(await orig<typeof import('@/components/KnowledgeCard')>()),
  KnowledgeCard: () => <div>资料库</div>,
}));
vi.mock('@/components/WorkspaceCard', async (orig) => ({
  ...(await orig<typeof import('@/components/WorkspaceCard')>()),
  WorkspaceCard: () => <div>工作目录</div>,
}));
vi.mock('@/components/CronCard', async (orig) => ({
  ...(await orig<typeof import('@/components/CronCard')>()),
  CronCard: () => <div>定时任务</div>,
}));
vi.mock('@/components/VideoGenCard', async (orig) => ({
  ...(await orig<typeof import('@/components/VideoGenCard')>()),
  VideoGenCard: () => <div>视频生成</div>,
}));
vi.mock('@/components/HousematesImport', async (orig) => ({
  ...(await orig<typeof import('@/components/HousematesImport')>()),
  HousematesImportCard: () => <div>从 Housemates 导入</div>,
}));

configure({ asyncUtilTimeout: 3000 });

const mobile = vi.mocked(isMobileShell);

const hostStub = {
  platform: 'win32',
  isDesktop: true,
  onNavigate: () => () => {},
  pet: { resize: () => {}, drag: () => {}, open: () => {}, setVisible: () => {}, isVisible: () => Promise.resolve(true), onVisibility: () => () => {} },
} as unknown as NonNullable<Window['tellurion']>;

const ui = () =>
  render(
    <I18nProvider locale="zh-CN">
      <SettingsScreen isPhone={window.innerWidth < 700} />
    </I18nProvider>,
  );

const searchBox = () => screen.getByRole('searchbox', { name: /搜索设置项/ }) as HTMLInputElement;

/** Settings entries that only make sense on the desktop host (zh-CN titles). */
const DESKTOP_ONLY = [
  '设置助手',
  '伙伴连接',
  '技能',
  '资料库',
  '工作目录',
  '定时任务',
  '视频生成',
  '电脑操控',
  '进度通知',
  '能力与工具',
  '设备与连接',
  '从 Housemates 导入',
];

/** Cards and rows that stay on the phone. */
const KEPT = ['发送键', '伙伴', '伙伴头像', '通用', '外观与桌宠', '减少动态效果'];

// Visit each available page, including the phone index → detail → index path.
function visitPages(titles: string[], forbid: string[] = []) {
  const found = new Set<string>();
  const labels = Array.from(document.querySelectorAll('[data-settings-category]'), b => b.textContent!);
  expect(labels.length).toBeGreaterThan(0);
  for (const name of labels) {
    fireEvent.click(screen.getByRole('button', { name }));
    for (const title of titles) if (screen.queryAllByText(title).length) found.add(title);
    for (const title of forbid) expect(screen.queryByText(title), title).toBeNull();
    if (window.innerWidth < 700) fireEvent.click(screen.getByRole('button', { name: '返回分类' }));
  }
  expect(titles.filter(title => !found.has(title))).toEqual([]);
}

const ready: SttStatus = { state: 'ready', modelFound: true, model: 'small', manifest: { packages: 24, totalMB: 89.15 } };

/** Minimal bridge with the file-transcription methods, so both buttons would render on desktop. */
const sttBridgeStub = {
  status: vi.fn(async () => ({ ok: true as const, data: ready })),
  install: vi.fn(async () => ({ ok: true as const, data: ready })),
  cancelInstall: vi.fn(async () => ({ ok: true as const, data: null })),
  transcribe: vi.fn(async () => ({ ok: true as const, data: { text: '' } })),
  cancel: vi.fn(async () => ({ ok: true as const, data: null })),
  pickModelDir: vi.fn(async () => ({ ok: true as const, data: ready })),
  onProgress: () => () => {},
  transcribeFile: vi.fn(async () => ({ ok: true as const, data: { name: 'a', language: 'zh', durationSec: 1, segments: [] } })),
  cancelFile: vi.fn(async () => ({ ok: true as const, data: null })),
  saveTranscript: vi.fn(async () => ({ ok: true as const, data: { path: 'a.txt' } })),
  onFileProgress: () => () => {},
} as unknown as SttBridge;

describe('S171 (#96) 手机壳隐藏桌面专用入口', () => {
  beforeEach(() => {
    localStorage.clear();
    resetProfile();
    resetPartnerSettings();
    resetDrafts();
    window.tellurion = hostStub;
    mobile.mockReset();
    mobile.mockReturnValue(false);
  });

  afterEach(() => {
    cleanup();
    delete window.tellurion;
  });

  it('手机壳：桌面专用卡片与桌宠那一行都不渲染，其余照常', () => {
    mobile.mockReturnValue(true);
    ui();
    expect(screen.queryByRole('button', { name: '能力' })).toBeNull();
    expect(screen.queryByRole('button', { name: '电脑与设备' })).toBeNull();
    visitPages(KEPT, [...DESKTOP_ONLY, '显示桌宠']);
  });

  it('手机壳：搜寻命中隐藏卡片时显示空结果，也不因搜寻桌宠那一行而出现外观卡', () => {
    mobile.mockReturnValue(true);
    ui();
    fireEvent.change(searchBox(), { target: { value: '电脑操控' } });
    expect(screen.getByText('没有找到“电脑操控”相关的设置')).toBeTruthy();

    fireEvent.change(searchBox(), { target: { value: '显示桌宠' } });
    expect(screen.getByText('没有找到“显示桌宠”相关的设置')).toBeTruthy();
    expect(screen.queryByText('外观与桌宠')).toBeNull();
  });

  it('手机壳：搜寻保留的项目仍正常显示', () => {
    mobile.mockReturnValue(true);
    ui();
    fireEvent.change(searchBox(), { target: { value: '发送键' } });
    expect(screen.getByText('发送键')).toBeTruthy();
    expect(screen.queryByText('外观与桌宠')).toBeNull();
    fireEvent.change(searchBox(), { target: { value: '减少动态' } });
    expect(screen.getByText('外观与桌宠')).toBeTruthy();
  });

  it('桌面：所有桌面专用卡片与「显示桌宠」都在，搜寻也找得到', () => {
    ui();
    visitPages([...DESKTOP_ONLY, '显示桌宠']);
    fireEvent.change(searchBox(), { target: { value: '显示桌宠' } });
    expect(screen.getByText('外观与桌宠')).toBeTruthy();
    fireEvent.change(searchBox(), { target: { value: '电脑操控' } });
    expect(screen.getByText('电脑操控')).toBeTruthy();
    fireEvent.change(searchBox(), { target: { value: '定时任务' } });
    expect(screen.getByText('定时任务')).toBeTruthy();
  });

  it('桌面视窗缩到 390 宽：卡片仍然全部都在（不看宽度）', () => {
    const original = window.innerWidth;
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 390 });
    window.dispatchEvent(new Event('resize'));
    try {
      ui();
      visitPages([...DESKTOP_ONLY, '显示桌宠']);
    } finally {
      Object.defineProperty(window, 'innerWidth', { configurable: true, value: original });
      window.dispatchEvent(new Event('resize'));
    }
  });

  it('手机壳：语音输入与转写音频文件两个按钮都不渲染', () => {
    mobile.mockReturnValue(true);
    setSttBridge(sttBridgeStub);
    const view = render(
      <I18nProvider locale="zh-CN">
        <VoiceButton onText={() => {}} />
        <TranscribeFileButton onInsert={() => {}} />
      </I18nProvider>,
    );
    expect(view.container.firstChild).toBeNull();
    expect(screen.queryByRole('button')).toBeNull();
  });

  it('桌面：同一个桥下两个按钮照常出现', async () => {
    setSttBridge(sttBridgeStub);
    render(
      <I18nProvider locale="zh-CN">
        <VoiceButton onText={() => {}} />
        <TranscribeFileButton onInsert={() => {}} />
      </I18nProvider>,
    );
    expect(await screen.findByRole('button', { name: '语音输入' })).toBeTruthy();
    expect(await screen.findByRole('button', { name: '转写音频文件' })).toBeTruthy();
  });
});
