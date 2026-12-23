import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { I18nProvider } from '@/i18n';
import { ReportProblemDialog } from '@/components/ReportProblemDialog';
import { SettingsScreen } from '@/screens/SettingsScreen';
import { resetProfile } from '@/lib/profile';
import { resetPartnerSettings } from '@/lib/partnerSettings';
import { resetDrafts } from '@/lib/drafts';
import { buildReportText, type ReportEnv } from '@/lib/reportProblem';

const env: ReportEnv = {
  version: '0.1.0',
  appLocale: 'zh-CN',
  platform: 'win32',
  isDesktop: true,
  theme: 'dark',
  userAgent: 'Mozilla/5.0 Chrome/131.0.6778.86 Electron/33.2.1 Safari/537.36',
};

const hostStub = {
  platform: 'win32',
  isDesktop: true,
  onNavigate: () => () => {},
  pet: { resize: () => {}, drag: () => {}, open: () => {}, setVisible: () => {}, isVisible: () => Promise.resolve(true), onVisibility: () => () => {} },
} as unknown as NonNullable<Window['tellurion']>;

const preview = () => document.querySelector('.report-preview') as HTMLElement;

function renderDialog(copy: (text: string) => Promise<void> = vi.fn().mockResolvedValue(undefined), onClose = vi.fn()) {
  render(
    <I18nProvider locale="zh-CN">
      <ReportProblemDialog onClose={onClose} env={env} copy={copy} />
    </I18nProvider>,
  );
  return { copy, onClose };
}

describe('ReportProblemDialog', () => {
  beforeEach(() => {
    vi.stubGlobal('__APP_VERSION__', '0.1.0');
    localStorage.clear();
    resetProfile();
    resetPartnerSettings();
    resetDrafts();
    window.tellurion = hostStub;
  });
  afterEach(() => {
    cleanup();
    delete window.tellurion;
    vi.unstubAllGlobals();
  });

  it('shows the title, the privacy intro, the preview and the hint', () => {
    renderDialog();
    expect(screen.getByRole('dialog')).toBeTruthy();
    expect(screen.getByText('回报问题')).toBeTruthy();
    expect(screen.getByText(/不会自动上传任何内容/)).toBeTruthy();
    expect(preview().textContent).toContain('App: Tellurion 0.1.0');
    expect(preview().textContent).toContain('Platform: win32 (desktop)');
    expect(preview().textContent).toContain('Theme: dark');
    expect(screen.getByText(/不含 API Key、对话内容或文件路径/)).toBeTruthy();
  });

  it('keeps the copy button disabled until something is typed, then copies the exact preview text', async () => {
    const copy = vi.fn().mockResolvedValue(undefined);
    renderDialog(copy);
    const copyBtn = screen.getByRole('button', { name: '复制回报内容' }) as HTMLButtonElement;
    expect(copyBtn.disabled).toBe(true);

    fireEvent.change(screen.getByLabelText('发生了什么事'), { target: { value: '  点开设置就黑屏  ' } });
    expect(copyBtn.disabled).toBe(false);
    expect(preview().textContent).toContain('点开设置就黑屏');
    expect(preview().textContent).toContain('--- environment ---');
    // Typing shows the full text but never copies on its own.
    expect(copy).not.toHaveBeenCalled();

    fireEvent.click(copyBtn);
    await vi.waitFor(() => expect(copy).toHaveBeenCalledTimes(1));
    expect(copy).toHaveBeenCalledWith(buildReportText('  点开设置就黑屏  ', env));
    expect(copy.mock.calls[0][0].startsWith('点开设置就黑屏\n\n--- environment ---')).toBe(true);
    await vi.waitFor(() => expect(screen.getByRole('status').textContent).toContain('已复制'));
  });

  it('treats a whitespace-only description as empty', () => {
    renderDialog();
    const copyBtn = screen.getByRole('button', { name: '复制回报内容' }) as HTMLButtonElement;
    fireEvent.change(screen.getByLabelText('发生了什么事'), { target: { value: '    ' } });
    expect(copyBtn.disabled).toBe(true);
  });

  it('shows a failure message when copying throws and clears it once the text changes', async () => {
    const copy = vi.fn().mockRejectedValue(new Error('denied'));
    renderDialog(copy);
    fireEvent.change(screen.getByLabelText('发生了什么事'), { target: { value: '复制不了' } });
    fireEvent.click(screen.getByRole('button', { name: '复制回报内容' }));
    await vi.waitFor(() => expect(screen.getByRole('status').textContent).toContain('复制失败'));

    fireEvent.change(screen.getByLabelText('发生了什么事'), { target: { value: '复制不了，我改了描述' } });
    expect(screen.getByRole('status').textContent).toBe('');
  });

  it('closes on Escape, on the Close button and on the backdrop, but not on the dialog body', () => {
    const { onClose } = renderDialog();
    fireEvent.mouseDown(screen.getByRole('dialog'));
    expect(onClose).not.toHaveBeenCalled();
    fireEvent.mouseDown(screen.getByRole('dialog').parentElement as HTMLElement);
    expect(onClose).toHaveBeenCalledTimes(1);

    fireEvent.keyDown(window, { key: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(2);

    fireEvent.click(screen.getByRole('button', { name: '关闭' }));
    expect(onClose).toHaveBeenCalledTimes(3);
  });

  it('opens from the general card in Settings and closes again', () => {
    render(
      <I18nProvider locale="zh-CN">
        <SettingsScreen />
      </I18nProvider>,
    );
    fireEvent.click(screen.getByRole('button', { name: '其他' }));
    const entry = screen.getByRole('button', { name: '回报问题' });
    fireEvent.click(entry);
    const dialog = screen.getByRole('dialog');
    expect(dialog.textContent).toContain('发生了什么事');
    expect(dialog.textContent).toContain('App: Tellurion 0.1.0');
    expect(dialog.textContent).toContain('Platform: win32 (desktop)');
    fireEvent.click(screen.getByRole('button', { name: '关闭' }));
    expect(screen.queryByRole('dialog')).toBeNull();
  });
});
