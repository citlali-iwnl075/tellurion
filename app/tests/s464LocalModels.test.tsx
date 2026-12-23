import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { I18nProvider } from '@/i18n';
import { SettingsScreen } from '@/screens/SettingsScreen';
import { LocalModelsCard } from '@/components/LocalModelsCard';
import { setLocalModelsBridge } from '@/lib/localModels';
import { createDemoLocalModels, demoLocalState } from '@/mock/localModels';
import type { LocalResult, LocalState } from '../src/shared/localModels';

function setup(phase: string) {
  let push: (s: LocalState) => void = () => {};
  const demo = createDemoLocalModels(phase);
  const bridge = {
    status: vi.fn(demo.status), download: vi.fn(demo.download), cancel: vi.fn(demo.cancel),
    remove: vi.fn(demo.remove), pickDirectory: vi.fn(demo.pickDirectory),
    onChange: vi.fn((cb: (s: LocalState) => void) => { push = cb; return demo.onChange(cb); }),
  };
  setLocalModelsBridge(bridge);
  return { bridge, push: (s: LocalState) => act(() => push(s)) };
}
const show = async () => { render(<I18nProvider locale="zh-CN"><LocalModelsCard /></I18nProvider>); await act(async () => {}); };
const click = (name: string) => act(async () => { fireEvent.click(screen.getByRole('button', { name })); });

beforeEach(() => localStorage.clear());
afterEach(() => { cleanup(); setLocalModelsBridge(null); localStorage.clear(); });

it('has its own settings page only where the desktop bridge exists', async () => {
  const page = <I18nProvider locale="zh-CN"><SettingsScreen /></I18nProvider>;
  const view = render(page);
  expect(screen.queryByRole('button', { name: '本地模型' })).toBeNull();
  view.unmount();
  setup('idle');
  render(page);
  await click('本地模型');
  expect(screen.getByText(/本地模型是 Tellurion 的助手/)).toBeTruthy();
});

it('starts the fitting model with one click and shows a single total', async () => {
  const { bridge } = setup('idle');
  await show();
  const main = screen.getByRole('region', { name: 'Gemma 4 12B' });
  expect(within(main).getByText('适合这台电脑')).toBeTruthy();
  await click('下载');
  expect(bridge.download).toHaveBeenCalledExactlyOnceWith('gemma-4-12b');
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(screen.getByRole('status').textContent).toBe('正在下载');
  expect(screen.getByText('0.0 / 8.2 GB')).toBeTruthy();
  expect(screen.getAllByRole('progressbar')).toHaveLength(1);
});

it('pauses, resumes and keeps other models locked while one is working', async () => {
  const { bridge } = setup('downloading');
  await show();
  expect((screen.getByRole('button', { name: '下载 Gemma 4 E2B' }) as HTMLButtonElement).disabled).toBe(true);
  expect((screen.getByRole('button', { name: '更换' }) as HTMLButtonElement).disabled).toBe(true);
  await click('暂停');
  expect(bridge.cancel).toHaveBeenCalledTimes(1);
  await click('继续下载');
  expect(bridge.download).toHaveBeenCalledWith('gemma-4-12b');
});

it('marks only a finished self-test as in use', async () => {
  const { push } = setup('starting');
  await show();
  expect(screen.getByRole('status').textContent).toBe('正在启动并试跑');
  expect(screen.queryByText('使用中')).toBeNull();
  push(demoLocalState('ready'));
  expect(screen.getByText('使用中')).toBeTruthy();
  expect(screen.queryByRole('progressbar')).toBeNull();
  expect(screen.getByRole('button', { name: '使用 Gemma 4 E2B' })).toBeTruthy();
});

it('asks before deleting and can back out', async () => {
  const { bridge } = setup('ready');
  await show();
  await click('删除 Gemma 4 12B');
  await click('保留');
  expect(bridge.remove).not.toHaveBeenCalled();
  await click('删除 Gemma 4 12B');
  await click('删除模型');
  expect(bridge.remove).toHaveBeenCalledExactlyOnceWith('gemma-4-12b');
  expect(screen.queryByText('使用中')).toBeNull();
});

it('explains failures and offers the way out', async () => {
  setup('space');
  await show();
  expect(screen.getByRole('alert').textContent).toContain('硬盘空间不够');
  expect(screen.getByRole('button', { name: '重试' })).toBeTruthy();
  cleanup();
  setup('unsupported');
  await show();
  expect(screen.getByRole('alert').textContent).toBe('这台电脑暂时用不了本地模型');
  expect(screen.queryByRole('button')).toBeNull();
});

it('says why replies are slow when the graphics card fell back', async () => {
  setup('cpu');
  await show();
  expect(screen.getByText(/正在用处理器运行/)).toBeTruthy();
});

it('does not let a late first answer overwrite a newer event', async () => {
  const { bridge, push } = setup('idle');
  let finish: (r: LocalResult) => void = () => {};
  bridge.status.mockImplementation(() => new Promise(r => { finish = r; }));
  await show();
  push(demoLocalState('ready'));
  await act(async () => finish({ ok: true, data: demoLocalState('idle') }));
  expect(screen.getByText('使用中')).toBeTruthy();
});
