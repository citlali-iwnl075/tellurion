import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { setClaudeCatalog, resetModelNames } from '@/lib/modelNames';
import { setPartnerDefaults, resetPartnerSettings } from '@/lib/partnerSettings';
import { setServiceBridge } from '@/lib/service';
import { createDemoService } from '@/mock/memoryService';
import { I18nProvider } from '@/i18n';
import { SettingsScreen } from '@/screens/SettingsScreen';
import { createDemoSkills, setSkillsBridge } from '@/lib/skills';
import { openSettingsSection } from '@/lib/settingsNav';
import { setAboutMeBridge } from '@/lib/aboutMe';
import { DispatchScope } from '@/components/DispatchSettings';
import { setProviderBridge, type ProviderBridge } from '@/lib/providers';

const key = 'tellurion.settings.category';
const ui = (phone = false) => <I18nProvider locale="zh-CN"><SettingsScreen isPhone={phone} /></I18nProvider>;
const button = (name: string) => screen.getByRole('button', { name });
const open = (name: string) => fireEvent.click(button(name));
const box = () => screen.getByRole('searchbox') as HTMLInputElement;
const search = (value: string) => fireEvent.change(box(), { target: { value } });
const current = () => document.querySelector('.settings-nav [aria-current="page"]')?.textContent;

beforeEach(() => { localStorage.clear(); });
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  localStorage.clear();
  setAboutMeBridge(null);
  setSkillsBridge(null);
  setProviderBridge(undefined);
});

it.each(['新增伙伴', 'cLaUdE cOdE', '蓝莓助手'])('finds the partner card by %s without switching the saved category', query => {
  setServiceBridge(createDemoService(Date.now()));
  try {
    localStorage.setItem(key, 'computer');
    setPartnerDefaults('claude', { nickname: '蓝莓助手' });
    render(ui());
    search(query);
    const card = screen.getByRole('region', { name: '伙伴' });
    expect(within(card).getByRole('button', { name: '新增伙伴' })).toBeTruthy();
    expect(within(card).getByText(/^Claude Code/)).toBeTruthy();
    expect(within(card).getByText('蓝莓助手')).toBeTruthy();
    expect(localStorage.getItem(key)).toBe('computer');
  } finally {
    cleanup();
    resetPartnerSettings();
    setServiceBridge(undefined);
  }
});

it('searches the visible setup action and locale buttons from other categories', () => {
  render(ui());
  for (const name of ['开始设置', '繁中']) {
    search(name);
    expect(button(name)).toBeTruthy();
  }
});

it('finds the current model button label and responds to a nickname change while searching', () => {
  setServiceBridge(createDemoService(Date.now()));
  try {
    render(ui());
    search('Opus 9.9');
    expect(screen.queryByRole('region', { name: '伙伴' })).toBeNull();
    act(() => setClaudeCatalog({ labels: { opus: 'Opus 9.9' } }));
    expect(screen.getByRole('region', { name: '伙伴' })).toBeTruthy();
    search('新的昵称');
    expect(screen.queryByRole('region', { name: '伙伴' })).toBeNull();
    act(() => setPartnerDefaults('claude', { nickname: '新的昵称' }));
    expect(within(screen.getByRole('region', { name: '伙伴' })).getByText('新的昵称')).toBeTruthy();
  } finally {
    cleanup();
    resetModelNames();
    resetPartnerSettings();
    setServiceBridge(undefined);
  }
});

it('finds the avatar choices by the on-screen button text', () => {
  render(ui());
  search('品牌图标');
  expect(screen.getByRole('region', { name: '外观' })).toBeTruthy();
});

it('shows a single category on desktop and remembers an explicit selection across visits', () => {
  const view = render(ui());
  const list = screen.getByRole('navigation', { name: '设置分类' });
  expect(within(list).getAllByRole('button').map(b => b.textContent)).toEqual(
    ['AI 伙伴', '能力', '个人', '电脑与设备', '外观', '其他'],
  );
  expect(current()).toBe('AI 伙伴');
  expect(screen.queryByText('发送键')).toBeNull();
  open('个人');
  expect(current()).toBe('个人');
  expect(screen.getByText('发送键')).toBeTruthy();
  expect(screen.queryByText('设置助手')).toBeNull();
  expect(localStorage.getItem(key)).toBe('personal');
  view.unmount();
  render(ui());
  expect(current()).toBe('个人');
  expect(screen.getByRole('group', { name: '界面语言' })).toBeTruthy();
});

it('does not trap users on an unknown category or require working preference storage', () => {
  localStorage.setItem(key, '__proto__');
  render(ui());
  expect(current()).toBe('AI 伙伴');
  const write = Storage.prototype.setItem;
  vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, k, v) {
    if (k === key) throw Error('full');
    write.call(this, k, v);
  });
  open('其他');
  expect(button('回报问题')).toBeTruthy();
});

it('groups cross-category hits with a visible heading and restores the selection after clearing', () => {
  render(ui());
  open('电脑与设备');
  search('  头像 ');
  const profile = screen.getByRole('region', { name: '个人' });
  const appearance = screen.getByRole('region', { name: '外观' });
  expect(within(profile).getByRole('heading', { name: '个人' })).toBeTruthy();
  expect(within(profile).getByText('改称呼 / 换头像')).toBeTruthy();
  expect(within(appearance).getByRole('heading', { name: '外观' })).toBeTruthy();
  expect(within(appearance).getByText('伙伴头像')).toBeTruthy();
  expect(screen.queryByText('发送键')).toBeNull();
  expect(screen.queryByText('电脑操控')).toBeNull();
  expect(localStorage.getItem(key)).toBe('computer');
  search('🤔<x>');
  expect(screen.getByRole('status').textContent).toContain('🤔<x>');
  open('清空搜索');
  expect(document.activeElement).toBe(box());
  expect(current()).toBe('电脑与设备');
  expect(screen.getByText('电脑操控')).toBeTruthy();
  open('外观');
  search('技能');
  open('个人');
  expect(box().value).toBe('');
  expect(current()).toBe('个人');
});

it('starts at the phone list, restores the correct view after search and returns focus to the row', () => {
  localStorage.setItem(key, 'other');
  const v = render(ui(true));
  expect(screen.queryByText('回报问题')).toBeNull();
  expect(screen.queryByText('设置助手')).toBeNull();
  search('发送键');
  expect(screen.getByText('发送键')).toBeTruthy();
  open('清空搜索');
  expect(screen.queryByText('发送键')).toBeNull();
  open('个人');
  expect(document.activeElement).toBe(button('返回分类'));
  expect(screen.queryByRole('navigation')).toBeNull();
  expect(screen.getByText('发送键')).toBeTruthy();
  search('回报问题');
  expect(button('回报问题')).toBeTruthy();
  fireEvent.keyDown(box(), { key: 'Escape' });
  expect(screen.getByText('发送键')).toBeTruthy();
  open('返回分类');
  expect(document.activeElement).toBe(button('个人'));
  expect(screen.queryByText('发送键')).toBeNull();
  v.rerender(ui(false));
  expect(current()).toBe('个人');
  expect(screen.getByText('发送键')).toBeTruthy();
});

it('opens skills inside a filtered page and the partner card from the phone index', () => {
  setSkillsBridge(createDemoSkills([]));
  render(ui(true));
  search('发送键');
  act(() => openSettingsSection('skills'));
  expect(box().value).toBe('');
  expect(screen.getByRole('heading', { name: '技能' })).toBeTruthy();
  open('返回分类');
  act(() => openSettingsSection('partners'));
  expect(screen.getByText('设置助手')).toBeTruthy();
  expect(screen.queryByRole('navigation')).toBeNull();
});

it('can open dispatch from another screen when a different category was remembered', async () => {
  localStorage.setItem(key, 'personal');
  const change = vi.fn();
  setProviderBridge({
    state: async () => ({ ok: true, data: [] }),
    dispatchState: async () => ({ ok: true, data: { active: false, next: false } }),
    setDispatchNextStart: change,
  } as unknown as ProviderBridge);
  openSettingsSection('dispatch');
  render(<DispatchScope>{ui()}</DispatchScope>);
  expect(await screen.findByRole('button', { name: '下次启动时开启' })).toBeTruthy();
  expect(current()).toBe('AI 伙伴');
  expect(change).not.toHaveBeenCalled();
});

it('keeps unsaved name and about-me input local when browsing and searching another category', async () => {
  const save = vi.fn();
  setAboutMeBridge({ get: async () => ({ ok: true, data: { text: '' } }), set: save });
  render(ui());
  open('个人');
  open('改称呼 / 换头像');
  const name = screen.getByRole('textbox', { name: '称呼' });
  const bio = await screen.findByRole('textbox', { name: '关于我' });
  fireEvent.change(name, { target: { value: '未保存称呼' } });
  fireEvent.change(bio, { target: { value: '未保存偏好' } });
  open('其他');
  expect(screen.queryByRole('textbox', { name: '关于我' })).toBeNull();
  search('外观');
  open('清空搜索');
  open('个人');
  expect(screen.getByDisplayValue('未保存称呼')).toBeTruthy();
  expect(screen.getByDisplayValue('未保存偏好')).toBeTruthy();
  expect(JSON.stringify(localStorage)).not.toContain('未保存');
  expect(save).not.toHaveBeenCalled();
});
