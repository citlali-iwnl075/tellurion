import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { I18nProvider, type Locale } from '@/i18n';
import { VoiceButton } from '@/components/VoiceButton';
import { setLocalModelsBridge } from '@/lib/localModels';
import { setSttBridge, type SttBridge } from '@/lib/stt';
import { createDemoLocalModels } from '@/mock/localModels';

const install = vi.fn();
const stt = {
  status: async () => ({ ok: true, data: { state: 'not-installed', model: 'small', manifest: { packages: 24, totalMB: 89 } } }),
  install, onProgress: () => () => {},
} as unknown as SttBridge;

beforeEach(() => setSttBridge(stt));
afterEach(() => { cleanup(); setSttBridge(null); setLocalModelsBridge(null); install.mockClear(); });

async function press(locale: Locale = 'zh-CN', onSetup?: () => void) {
  render(<I18nProvider locale={locale}><VoiceButton onText={() => {}} onSetup={onSetup} /></I18nProvider>);
  const mic = await screen.findByRole('button');
  await waitFor(() => expect((mic as HTMLButtonElement).disabled).toBe(false));
  fireEvent.click(mic);
}

it('leads a Chinese user to the local model without starting any download', async () => {
  const bridge = createDemoLocalModels('idle');
  const download = vi.spyOn(bridge, 'download');
  setLocalModelsBridge(bridge);
  await press();
  expect(await screen.findByRole('dialog', { name: '语音输入还没装好' })).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: '打开本地模型' }));
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(download).not.toHaveBeenCalled();
  expect(install).not.toHaveBeenCalled();
});

it('keeps the voice-only install one click away', async () => {
  setLocalModelsBridge(createDemoLocalModels('idle'));
  await press();
  fireEvent.click(await screen.findByRole('button', { name: '只装语音输入' }));
  expect(await screen.findByRole('dialog', { name: '开启语音转文字？' })).toBeTruthy();
});

it('says the download is under way instead of offering a second one', async () => {
  setLocalModelsBridge(createDemoLocalModels('downloading'));
  await press();
  expect(await screen.findByRole('dialog', { name: '本地模型还没准备好' })).toBeTruthy();
  expect(screen.queryByRole('button', { name: '只装语音输入' })).toBeNull();
});

it.each([['en', 'idle'], ['zh-CN', 'unsupported']] as const)('uses the separate install for %s / %s', async (locale, phase) => {
  setLocalModelsBridge(createDemoLocalModels(phase));
  await press(locale);
  const dialog = await screen.findByRole('dialog');
  expect(dialog.textContent).not.toMatch(/local model|本地模型/i);
});

it('lets the command bar explain setup itself', async () => {
  setLocalModelsBridge(createDemoLocalModels('idle'));
  const onSetup = vi.fn();
  await press('zh-CN', onSetup);
  await waitFor(() => expect(onSetup).toHaveBeenCalled());
  expect(screen.queryByRole('dialog')).toBeNull();
});
