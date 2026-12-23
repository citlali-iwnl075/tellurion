import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { I18nProvider } from '@/i18n';
import { SettingsScreen } from '@/screens/SettingsScreen';
import { HomeScreen } from '@/screens/HomeScreen';
import { PartnerSettingsList } from '@/components/PartnerSettings';
import { resetProfile } from '@/lib/profile';
import { resetPartnerSettings } from '@/lib/partnerSettings';

const hostStub = {
  platform: 'win32',
  isDesktop: true,
  onNavigate: () => () => {},
  pet: { resize: () => {}, drag: () => {}, open: () => {}, setVisible: () => {}, isVisible: () => Promise.resolve(true), onVisibility: () => () => {} },
} as unknown as NonNullable<Window['tellurion']>;

const ui = (node: React.ReactNode) => render(<I18nProvider locale="zh-CN">{node}</I18nProvider>);

describe('your own name and avatar', () => {
  beforeEach(() => {
    localStorage.clear();
    resetProfile();
    resetPartnerSettings();
    window.tellurion = hostStub;
  });
  afterEach(() => {
    cleanup();
    delete window.tellurion;
    resetProfile();
  });

  it('the real app starts without a name: no sample name in the greeting', () => {
    ui(<HomeScreen />);
    expect(screen.getByRole('heading', { level: 1 }).textContent).toMatch(/^(早上好|下午好|晚上好)，今天想和伙伴们做点什么？$/);
  });

  it('“改称呼 / 换头像” opens an editor in place; saving shows the name in Settings and the greeting', () => {
    ui(<SettingsScreen />);
    fireEvent.click(screen.getByRole('button', { name: '个人' }));
    expect(screen.getByText('还没设置称呼')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '改称呼 / 换头像' }));
    fireEvent.change(screen.getByRole('textbox', { name: '称呼' }), { target: { value: '  阿明  ' } });
    fireEvent.click(screen.getByRole('button', { name: '保存' }));
    expect(screen.getByText('你的称呼：阿明')).toBeTruthy();
    expect(screen.queryByRole('textbox', { name: '称呼' })).toBeNull();
    cleanup();
    ui(<HomeScreen />);
    expect(screen.getByRole('heading', { level: 1 }).textContent).toContain('阿明');
  });

  it('model and thinking level change in one click on the partner row, no editor needed', () => {
    ui(<PartnerSettingsList />);
    const model = screen.getByRole('combobox', { name: 'Claude的模型' }) as HTMLSelectElement;
    expect(model.value).toBe('opus');
    fireEvent.change(model, { target: { value: model.options[1]!.value } });
    expect((screen.getByRole('combobox', { name: 'Claude的模型' }) as HTMLSelectElement).value).toBe(model.options[1]!.value);
    // The animated slider sits on the card itself (the level-change animation must stay).
    const slider = screen.getByRole('slider', { name: `${model.options[1]!.value} 思考强度` });
    fireEvent.keyDown(slider, { key: 'End' });
    expect(screen.getByRole('slider', { name: `${model.options[1]!.value} 思考强度` }).getAttribute('aria-valuetext')).toBe('ultracode');
    // The pen only edits the nickname now.
    expect(screen.queryByRole('textbox')).toBeNull();
  });
});
