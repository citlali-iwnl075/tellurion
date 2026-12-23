import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { I18nProvider } from '@/i18n';
import { SetupGuide } from '@/components/SetupGuide';
import { SettingsScreen } from '@/screens/SettingsScreen';
import { isSetupDone, resetSetupGuide, shouldAutoOpen, useSetupGuideOpen } from '@/lib/setupGuide';
import { resetProfile } from '@/lib/profile';
import { resetPartnerSettings } from '@/lib/partnerSettings';

const ui = (node: React.ReactNode) => render(<I18nProvider locale="zh-CN">{node}</I18nProvider>);

function Probe() {
  return <span data-testid="guide">{useSetupGuideOpen() ? 'open' : 'closed'}</span>;
}

describe('设置助手：第一次打开时带用户走完基础设置', () => {
  beforeEach(() => {
    localStorage.clear();
    resetSetupGuide();
    resetProfile();
    resetPartnerSettings();
  });
  afterEach(() => {
    cleanup();
    resetSetupGuide();
  });

  it('只在真 App 第一次打开时自己弹出；截图可以用 ?guide= 关掉或强制打开', () => {
    expect(shouldAutoOpen(true, '')).toBe(true);
    expect(shouldAutoOpen(false, '')).toBe(false);
    expect(shouldAutoOpen(true, '?screen=settings&guide=off')).toBe(false);
    expect(shouldAutoOpen(false, '?guide=open')).toBe(true);
  });

  it('五步走完：称呼在下一步时存下，按「开始使用」后算完成，不会再自己弹出', () => {
    ui(<SetupGuide />);
    expect(screen.getByText(/先告诉我怎么称呼你/)).toBeTruthy();
    fireEvent.change(screen.getByLabelText('称呼'), { target: { value: '阿茜' } });
    fireEvent.click(screen.getByRole('button', { name: '下一步' }));
    expect(JSON.parse(localStorage.getItem('tellurion.profile') ?? '{}').name).toBe('阿茜');

    expect(screen.getByText(/接着连上伙伴/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '下一步' }));
    expect(screen.getByRole('combobox', { name: 'Claude的模型' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '上一步' }));
    expect(screen.getByText(/接着连上伙伴/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '下一步' }));
    fireEvent.click(screen.getByRole('button', { name: '下一步' }));
    expect(screen.getByText(/Housemates/, { selector: '.sg-bubble' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '下一步' }));

    expect(screen.queryByRole('button', { name: '先跳过' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '开始使用' }));
    expect(isSetupDone()).toBe(true);
    expect(shouldAutoOpen(true, '')).toBe(false);
  });

  it('「先跳过」也算完成；设置页的按钮可以再打开，并改叫「重新设置」', () => {
    ui(
      <>
        <SetupGuide />
        <Probe />
      </>,
    );
    fireEvent.click(screen.getByRole('button', { name: '先跳过' }));
    expect(isSetupDone()).toBe(true);
    cleanup();

    ui(
      <>
        <SettingsScreen />
        <Probe />
      </>,
    );
    expect(screen.getByTestId('guide').textContent).toBe('closed');
    fireEvent.click(screen.getByRole('button', { name: '重新设置' }));
    expect(screen.getByTestId('guide').textContent).toBe('open');
  });
});
