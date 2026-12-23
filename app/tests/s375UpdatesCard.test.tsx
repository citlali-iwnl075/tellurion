// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '@/i18n';
import { UpdatesCard, updateAction } from '@/components/UpdatesCard';
import type { UpdateBridge, UpdateState } from '../src/shared/updates';

afterEach(cleanup);

function fakeBridge(initial: UpdateState) {
  let listener: ((s: UpdateState) => void) | null = null;
  const bridge: UpdateBridge = {
    state: vi.fn(async () => initial),
    setAutomatic: vi.fn(async (enabled: boolean) => ({ ...initial, automatic: enabled })),
    ignore: vi.fn(async () => ({ ...initial, ignored: true })),
    check: vi.fn(async () => ({ ...initial, phase: 'available' as const, version: '1.2.0' })),
    download: vi.fn(async () => ({ ...initial, phase: 'downloading' as const, percent: 0 })),
    install: vi.fn(async () => ({ ...initial, phase: 'installing' as const })),
    onChange: vi.fn((fn: (s: UpdateState) => void) => { listener = fn; return () => { listener = null; }; }),
  };
  return { bridge, push: (s: UpdateState) => listener?.(s) };
}

async function ui(bridge: UpdateBridge) {
  render(<I18nProvider locale="zh-CN"><UpdatesCard bridge={bridge} /></I18nProvider>);
  await act(async () => {});
}

describe('S375 updateAction', () => {
  it('offers exactly one next step per phase, and nothing that installs before the user asks', () => {
    const s = (phase: UpdateState['phase']): UpdateState => ({ phase, automatic: false });
    expect(updateAction(s('idle'))).toBe('check');
    expect(updateAction(s('current'))).toBe('check');
    expect(updateAction(s('failed'))).toBe('check');
    expect(updateAction(s('available'))).toBe('download');
    expect(updateAction(s('ready'))).toBe('install');
    for (const p of ['unconfigured', 'unsupported', 'checking', 'downloading', 'installing'] as const) {
      expect(updateAction(s(p))).toBeNull();
    }
  });
});

describe('S375 UpdatesCard', () => {
  it('checks, downloads with progress from events, then installs only on click', async () => {
    const { bridge, push } = fakeBridge({ phase: 'idle', automatic: false });
    await ui(bridge);
    fireEvent.click(screen.getByRole('button', { name: '检查更新' }));
    await act(async () => {});
    expect(screen.getByRole('status').textContent).toBe('有新版本 1.2.0');
    fireEvent.click(screen.getByRole('button', { name: '下载新版本' }));
    await act(async () => {});
    act(() => push({ phase: 'downloading', automatic: false, percent: 42.4 }));
    expect(screen.getByRole('status').textContent).toBe('正在下载 42%');
    expect(document.querySelector('progress')?.getAttribute('value')).toBe('42');
    act(() => push({ phase: 'ready', automatic: false, version: '1.2.0' }));
    expect(bridge.install).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: '重启并更新' }));
    await act(async () => {});
    expect(bridge.install).toHaveBeenCalledTimes(1);
  });

  it('shows the failure in plain words with a retry, and the automatic switch toggles', async () => {
    const { bridge } = fakeBridge({ phase: 'failed', automatic: false, issue: 'integrity' });
    await ui(bridge);
    expect(screen.getByRole('status').textContent).toBe('下载的文件校验不对，已经丢掉，没有安装。');
    expect(screen.getByRole('button', { name: '重试' })).toBeTruthy();
    fireEvent.click(screen.getByRole('switch', { name: '自动检查新版本' }));
    await act(async () => {});
    expect(bridge.setAutomatic).toHaveBeenCalledWith(true);
  });

  it('without an update source the switch is off-limits and no action is offered', async () => {
    const { bridge } = fakeBridge({ phase: 'unconfigured', automatic: false });
    await ui(bridge);
    expect(screen.getByRole('status').textContent).toContain('还没开放更新来源');
    expect((screen.getByRole('switch') as HTMLButtonElement).disabled).toBe(true);
    expect(screen.queryByRole('button', { name: '检查更新' })).toBeNull();
  });
});

describe('S427 UpdatesCard 读取失败', () => {
  it('state() 失败时卡片不消失，说明读不到并可重试', async () => {
    const { bridge } = fakeBridge({ phase: 'idle', automatic: false });
    (bridge.state as ReturnType<typeof vi.fn>).mockRejectedValueOnce(new Error('boom'));
    render(<I18nProvider locale="zh-CN"><UpdatesCard bridge={bridge} /></I18nProvider>);
    await act(async () => {});

    // 卡片还在，标题还在。
    expect(screen.getByText('软件更新')).toBeTruthy();
    expect(screen.getByRole('alert').textContent).toBe('读不到更新状态，请重试。');
    expect(screen.queryByRole('button', { name: '检查更新' })).toBeNull();

    // 按重试：状态读回来了，卡片恢复成平常的样子。
    fireEvent.click(screen.getByRole('button', { name: '重试' }));
    await act(async () => {});
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.getByRole('button', { name: '检查更新' })).toBeTruthy();
    expect(bridge.state).toHaveBeenCalledTimes(2);
  });
});
