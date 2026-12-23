import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { I18nProvider } from '@/i18n';
import { CommandBarRoot } from '@/components/CommandBarRoot';
import { DesktopControlCard } from '@/components/DesktopControlCard';
import { setCommandBarBridge, type CommandBarBridge } from '@/lib/commandBar';
import { resetDesktopControl } from '@/lib/desktopControl';
import { CURRENT_TEAM_KEY } from '@/lib/teams';
import type { DesktopControlSettings } from '../src/shared/control/settings';

interface FakeBar {
  bridge: { submit: Mock; hide: Mock; onOpened: Mock };
  open: () => void;
}

function fakeBar(submitImpl?: (raw: string, channelId: string | null) => Promise<unknown>): FakeBar {
  const listeners = new Set<() => void>();
  const bridge = {
    submit: vi.fn(submitImpl ?? (async () => ({ ok: true, data: { kind: 'sent' } }))),
    hide: vi.fn(async () => ({ ok: true, data: null })),
    onOpened: vi.fn((cb: () => void) => {
      listeners.add(cb);
      return () => listeners.delete(cb);
    }),
  };
  setCommandBarBridge(bridge as unknown as CommandBarBridge);
  return { bridge, open: () => act(() => listeners.forEach((l) => l())) };
}

const flush = () => act(async () => void (await Promise.resolve()));
const ui = () => render(<I18nProvider locale="zh-CN"><CommandBarRoot /></I18nProvider>);
const box = () => screen.getByRole('textbox') as HTMLInputElement;
const statusText = () => screen.getByRole('status').textContent;

describe('悬浮指令条页面 (S156 #100)', () => {
  beforeEach(() => {
    window.history.replaceState({}, '', '/?window=command-bar');
    localStorage.clear();
  });
  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    setCommandBarBridge(null);
    window.history.replaceState({}, '', '/');
    localStorage.clear();
  });

  it('shows the placeholder and the key hint on open and focuses the input', () => {
    fakeBar();
    ui();
    expect(box().getAttribute('placeholder')).toBe('发给团队，或输入「打开 记事本」「搜索 天气」');
    expect(statusText()).toBe('Enter 发送 · ↑ 取回上一条 · Esc 收起');
    expect(document.activeElement).toBe(box());
  });

  it('Enter submits the trimmed line with the current team channel id, confirms, and hides after a beat', async () => {
    vi.useFakeTimers();
    localStorage.setItem(CURRENT_TEAM_KEY, 'team-a');
    const { bridge } = fakeBar();
    ui();
    fireEvent.change(box(), { target: { value: '  大家好  ' } });
    fireEvent.keyDown(box(), { key: 'Enter' });
    await act(async () => {
      await Promise.resolve();
    });
    expect(bridge.submit).toHaveBeenCalledTimes(1);
    expect(bridge.submit).toHaveBeenCalledWith('大家好\n（来自这台电脑上的悬浮指令条）', 'team-a');
    expect(statusText()).toBe('已发送到团队');
    expect(box().value).toBe('');
    expect(bridge.hide).not.toHaveBeenCalled();

    await act(async () => {
      vi.advanceTimersByTime(1099);
    });
    expect(bridge.hide).not.toHaveBeenCalled();
    await act(async () => {
      vi.advanceTimersByTime(1);
    });
    expect(bridge.hide).toHaveBeenCalledTimes(1);
  });

  it('sends a null channel id when no team is selected', async () => {
    const { bridge } = fakeBar();
    ui();
    fireEvent.change(box(), { target: { value: '你好' } });
    fireEvent.keyDown(box(), { key: 'Enter' });
    await flush();
    expect(bridge.submit).toHaveBeenCalledWith('你好\n（来自这台电脑上的悬浮指令条）', null);
  });

  it('uses the opened and searched confirmations, without any source note', async () => {
    const opened = fakeBar(async () => ({ ok: true, data: { kind: 'opened' } }));
    ui();
    fireEvent.change(box(), { target: { value: '打开 记事本' } });
    fireEvent.keyDown(box(), { key: 'Enter' });
    await flush();
    expect(statusText()).toBe('已打开');
    expect(opened.bridge.submit).toHaveBeenCalledWith('打开 记事本', null);
    cleanup();

    const searched = fakeBar(async () => ({ ok: true, data: { kind: 'searched' } }));
    ui();
    fireEvent.change(box(), { target: { value: '搜索 天气' } });
    fireEvent.keyDown(box(), { key: 'Enter' });
    await flush();
    expect(statusText()).toBe('已在浏览器搜索');
    expect(searched.bridge.submit).toHaveBeenCalledWith('搜索 天气', null);
  });

  it('adds the source line in the current language, after the sentence', async () => {
    const cases: Array<['zh-CN' | 'zh-TW' | 'en' | 'ja', string]> = [
      ['zh-CN', '（来自这台电脑上的悬浮指令条）'],
      ['zh-TW', '（來自這台電腦上的懸浮指令列）'],
      ['en', '(From the floating command bar on this computer)'],
      ['ja', '（このパソコン上のコマンドバーから）'],
    ];
    for (const [locale, note] of cases) {
      const { bridge } = fakeBar();
      render(<I18nProvider locale={locale}><CommandBarRoot /></I18nProvider>);
      fireEvent.change(box(), { target: { value: '总结一下进度' } });
      fireEvent.keyDown(box(), { key: 'Enter' });
      await flush();
      expect(bridge.submit).toHaveBeenCalledWith(`总结一下进度\n${note}`, null);
      cleanup();
    }
  });

  it('keeps the sent line within the bar limit once the source line is added', async () => {
    const { bridge } = fakeBar();
    ui();
    fireEvent.change(box(), { target: { value: '长'.repeat(2500) } });
    fireEvent.keyDown(box(), { key: 'Enter' });
    await flush();
    const sent = bridge.submit.mock.calls[0][0] as string;
    expect(sent.length).toBeLessThanOrEqual(2000);
    expect(sent.endsWith('\n（来自这台电脑上的悬浮指令条）')).toBe(true);
  });

  it('keeps the text and refocuses the box when the send fails, with a plain reason per code', async () => {
    const cases: Array<[string, string]> = [
      ['GONE', '这个团队找不到了，回 Tellurion 重新选一个'],
      ['BUSY', '团队正忙，稍后再发'],
      ['OFFLINE', 'Tellurion 还没准备好，稍后再试'],
      ['NO_TEAM', '还没有团队，先在 Tellurion 里建一个'],
      ['INVALID', '看不懂这条指令'],
      ['FORBIDDEN', '没成功，可以再试一次'],
      ['FAILED', '没成功，可以再试一次'],
    ];
    for (const [code, message] of cases) {
      fakeBar(async () => ({ ok: false, code }));
      ui();
      fireEvent.change(box(), { target: { value: '要发的话' } });
      fireEvent.keyDown(box(), { key: 'Enter' });
      await flush();
      expect(statusText()).toBe(message);
      expect(box().value).toBe('要发的话');
      expect(document.activeElement).toBe(box());
      expect(document.querySelector('.cmdbar-status')?.classList.contains('err')).toBe(true);
      cleanup();
    }
  });

  it('treats a rejected submit call as a failure', async () => {
    fakeBar(async () => {
      throw new Error('ipc down');
    });
    ui();
    fireEvent.change(box(), { target: { value: '你好' } });
    fireEvent.keyDown(box(), { key: 'Enter' });
    await flush();
    expect(statusText()).toBe('没成功，可以再试一次');
    expect(box().value).toBe('你好');
  });

  it('typing clears a previous error and the hint comes back', async () => {
    fakeBar(async () => ({ ok: false, code: 'BUSY' }));
    ui();
    fireEvent.change(box(), { target: { value: '你好' } });
    fireEvent.keyDown(box(), { key: 'Enter' });
    await flush();
    expect(statusText()).toBe('团队正忙，稍后再发');
    fireEvent.change(box(), { target: { value: '你好啊' } });
    expect(statusText()).toBe('Enter 发送 · ↑ 取回上一条 · Esc 收起');
    expect(document.querySelector('.cmdbar-status')?.className).toBe('cmdbar-status');
  });

  it('Esc hides the bar', () => {
    const { bridge } = fakeBar();
    ui();
    fireEvent.keyDown(box(), { key: 'Escape' });
    expect(bridge.hide).toHaveBeenCalledTimes(1);
  });

  it('ignores blank lines and Enter while composing', () => {
    const { bridge } = fakeBar();
    ui();
    fireEvent.change(box(), { target: { value: '   ' } });
    fireEvent.keyDown(box(), { key: 'Enter' });
    fireEvent.change(box(), { target: { value: '你好' } });
    fireEvent.keyDown(box(), { key: 'Enter', isComposing: true });
    expect(bridge.submit).not.toHaveBeenCalled();
  });

  it('prevents a second send while the first one is still in flight, and enables input again after it settles', async () => {
    let resolveSubmit: (value: unknown) => void = () => undefined;
    const { bridge } = fakeBar(
      () =>
        new Promise((resolve) => {
          resolveSubmit = resolve;
        }),
    );
    ui();
    fireEvent.change(box(), { target: { value: '你好' } });
    fireEvent.keyDown(box(), { key: 'Enter' });
    fireEvent.keyDown(box(), { key: 'Enter' });
    expect(bridge.submit).toHaveBeenCalledTimes(1);
    expect(box().getAttribute('aria-busy')).toBe('true');

    await act(async () => {
      resolveSubmit({ ok: false, code: 'FAILED' });
      await Promise.resolve();
    });
    expect(box().getAttribute('aria-busy')).toBe('false');
    expect(statusText()).toBe('没成功，可以再试一次');

    // The text is still there, so a retry goes through now.
    fireEvent.keyDown(box(), { key: 'Enter' });
    expect(bridge.submit).toHaveBeenCalledTimes(2);
  });

  it('ArrowUp recalls the last line sent only when the box is empty', async () => {
    fakeBar();
    ui();
    fireEvent.change(box(), { target: { value: '上一条' } });
    fireEvent.keyDown(box(), { key: 'Enter' });
    await flush();
    expect(box().value).toBe('');

    fireEvent.keyDown(box(), { key: 'ArrowUp' });
    expect(box().value).toBe('上一条');

    fireEvent.change(box(), { target: { value: '正在写' } });
    fireEvent.keyDown(box(), { key: 'ArrowUp' });
    expect(box().value).toBe('正在写');
  });

  it('clears the box and shows the hint again when the main process reports the bar opened', async () => {
    const { open } = fakeBar(async () => ({ ok: false, code: 'OFFLINE' }));
    ui();
    fireEvent.change(box(), { target: { value: '残留文字' } });
    fireEvent.keyDown(box(), { key: 'Enter' });
    await flush();
    expect(statusText()).toBe('Tellurion 还没准备好，稍后再试');

    open();
    expect(box().value).toBe('');
    expect(statusText()).toBe('Enter 发送 · ↑ 取回上一条 · Esc 收起');
    expect(document.activeElement).toBe(box());
  });

  it('a failed hide call never surfaces as an error', async () => {
    const { bridge } = fakeBar();
    bridge.hide.mockRejectedValueOnce(new Error('gone'));
    ui();
    fireEvent.keyDown(box(), { key: 'Escape' });
    await flush();
    expect(bridge.hide).toHaveBeenCalledTimes(1);
  });

  it('renders localized copy in every language', () => {
    for (const [locale, hint] of [
      ['en', 'Enter to send · ↑ for the last line · Esc to hide'],
      ['zh-TW', 'Enter 傳送 · ↑ 取回上一條 · Esc 收起'],
      ['ja', 'Enter で送信 · ↑ で前の入力 · Esc で閉じる'],
    ] as const) {
      fakeBar();
      render(
        <I18nProvider locale={locale}>
          <CommandBarRoot />
        </I18nProvider>,
      );
      expect(statusText()).toBe(hint);
      expect(box().getAttribute('placeholder')?.startsWith('commandBar.')).toBe(false);
      cleanup();
    }
  });
});

describe('设置卡：快捷键被占用时的提示 (S156)', () => {
  const ON: DesktopControlSettings = {
    enabled: false,
    scope: 'desktop',
    commandBarEnabled: true,
    shortcut: 'Ctrl+Alt+Space',
  };

  function installHost(shortcutOk: boolean) {
    const bridge = {
      get: vi.fn(async () => ({ ok: true as const, data: ON })),
      patch: vi.fn(async (patch: Partial<DesktopControlSettings>) => ({
        ok: true as const,
        data: { ...ON, ...patch },
      })),
      commandBarState: vi.fn(async () => ({
        ok: true as const,
        data: { enabled: true, shortcut: 'Ctrl+Alt+Space', shortcutOk },
      })),
    };
    (window as unknown as { tellurion?: unknown }).tellurion = {
      platform: 'win32',
      isDesktop: true,
      describe: 'fake host',
      desktopControl: bridge,
    };
    return bridge;
  }

  beforeEach(() => {
    localStorage.clear();
    resetDesktopControl();
  });

  afterEach(() => {
    cleanup();
    resetDesktopControl();
    delete (window as unknown as { tellurion?: unknown }).tellurion;
  });

  it('warns to pick another shortcut when the main process could not register it', async () => {
    const bridge = installHost(false);
    render(
      <I18nProvider locale="zh-CN">
        <DesktopControlCard />
      </I18nProvider>,
    );
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toBe('这个快捷键已被其他程序占用，请换一个');
    await waitFor(() => expect(bridge.commandBarState).toHaveBeenCalled());
  });

  it('shows no warning when the shortcut registered fine', async () => {
    const bridge = installHost(true);
    render(
      <I18nProvider locale="zh-CN">
        <DesktopControlCard />
      </I18nProvider>,
    );
    await waitFor(() => expect(bridge.commandBarState).toHaveBeenCalled());
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('shows no warning while the command bar is switched off', async () => {
    const bridge = {
      get: vi.fn(async () => ({ ok: true as const, data: { ...ON, commandBarEnabled: false } })),
      patch: vi.fn(async () => ({ ok: true as const, data: { ...ON, commandBarEnabled: false } })),
      commandBarState: vi.fn(async () => ({
        ok: true as const,
        data: { enabled: false, shortcut: 'Ctrl+Alt+Space', shortcutOk: false },
      })),
    };
    (window as unknown as { tellurion?: unknown }).tellurion = {
      platform: 'win32',
      isDesktop: true,
      desktopControl: bridge,
    };
    render(
      <I18nProvider locale="zh-CN">
        <DesktopControlCard />
      </I18nProvider>,
    );
    await waitFor(() => expect(bridge.get).toHaveBeenCalled());
    await flush();
    expect(bridge.commandBarState).not.toHaveBeenCalled();
    expect(screen.queryByRole('alert')).toBeNull();
  });
});
