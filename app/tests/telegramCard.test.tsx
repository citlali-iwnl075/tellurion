import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { I18nProvider } from '@/i18n';
import { TelegramCard } from '@/components/TelegramCard';
import { createDemoTelegram, setTelegramBridge } from '@/lib/telegram';

afterEach(() => {
  cleanup();
  setTelegramBridge(null);
});
const show = () => render(<I18nProvider><TelegramCard /></I18nProvider>);

describe('Telegram card', () => {
  it('goes from token to switch to pairing code', async () => {
    setTelegramBridge(createDemoTelegram());
    show();
    const toggle = await screen.findByRole('switch');
    expect((toggle as HTMLButtonElement).disabled).toBe(true);
    const input = screen.getByPlaceholderText(/123456789/) as HTMLInputElement;
    expect(input.type).toBe('password');
    fireEvent.change(input, { target: { value: '123:abcdefgh' } });
    fireEvent.submit(input.closest('form')!);
    await screen.findByText('@my_tellurion_bot');
    expect(document.body.innerHTML).not.toContain('123:abcdefgh');
    expect(screen.getByRole('switch').getAttribute('aria-checked')).toBe('false');
    fireEvent.click(screen.getByRole('switch'));
    const pair = await screen.findByRole('button', { name: /配对|配對|Pair/ });
    await waitFor(() => expect((pair as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(pair);
    await screen.findByText('4820 5917');
  });

  it('explains a stopped connection and retries on request', async () => {
    const bridge = createDemoTelegram({ enabled: true, token: { set: true }, bot: 'b', state: 'stopped', reason: 'CONFLICT' });
    const patch = vi.spyOn(bridge, 'patch');
    setTelegramBridge(bridge);
    show();
    fireEvent.click(await screen.findByRole('button', { name: /重新|Reconnect/ }));
    await waitFor(() => expect(patch).toHaveBeenCalledWith({ enabled: true }));
  });
});
