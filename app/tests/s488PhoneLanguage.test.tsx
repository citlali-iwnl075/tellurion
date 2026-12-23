// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';

beforeEach(() => { vi.resetModules(); localStorage.clear(); });
afterEach(() => { cleanup(); vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

async function open() {
  const { usePhoneLocale } = await import('@/mobile/PhoneLanguage');
  const { MobileRoot } = await import('@/mobile/MobileRoot');
  function App() { return <MobileRoot locale={usePhoneLocale()} />; }
  return render(<App />);
}

it('changes the language at once, keeps it, and can follow the phone again', async () => {
  let view = await open();
  const select = () => screen.getByRole('combobox') as HTMLSelectElement;
  expect(select().value).toBe('');
  expect([...select().options].slice(1).map(o => o.textContent)).toEqual(['简体中文', '繁體中文', 'English', '日本語']);
  fireEvent.change(select(), { target: { value: 'zh-TW' } });
  expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('選擇使用模式');
  view.unmount();
  vi.resetModules();
  view = await open();
  expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('選擇使用模式');
  fireEvent.change(select(), { target: { value: '' } });
  expect(localStorage.getItem('tellurion.phone.locale')).toBeNull();
  expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('Choose a mode');
});

it('ignores a saved value that is not a language', async () => {
  localStorage.setItem('tellurion.phone.locale', 'toString');
  await open();
  expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('Choose a mode');
});

it('keeps an action and the polling alive when the language changes before the answer arrives', async () => {
  vi.useFakeTimers();
  const { MobileRoot } = await import('@/mobile/MobileRoot');
  const { remember } = await import('@/mobile/link');
  const id = 'b437389f-71cd-477b-9886-28424437f8e5', nonce = 'a'.repeat(64);
  const expiresAt = Date.now() + 3600000;
  let answer!: () => void, polls = 0, writes = 0;
  vi.stubGlobal('crypto', { randomUUID: () => id, subtle: { digest: async () => new Uint8Array(32).buffer } });
  vi.stubGlobal('Capacitor', { Plugins: { TellurionPhone: {
    key: async () => ({ publicKey: '04' + 'f'.repeat(128), platform: 'ipados', fingerprint: 'f'.repeat(64) }),
    sign: async () => ({ signature: 'signature-data' }),
    exchange: async ({ body }: { body: string }) => {
      const q = JSON.parse(body);
      if (q.op === 'progress') {
        polls++;
        return { body: JSON.stringify({ teams: [], truncated: false, partners: [{ name: 'A', id: 'codex', windows: [] }],
          compose: { createVersion: 'b'.repeat(64), dispatchEnabled: true } }) };
      }
      if (q.op === 'write') {
        writes++;
        await new Promise<void>(done => { answer = done; });
        return { body: JSON.stringify({ requestId: q.requestId, duplicate: false }) };
      }
      return { body: JSON.stringify({ deviceId: 'device-' + id, generation: 1, expiresAt, nonce }) };
    },
  } } });
  remember({ address: '100.70.1.3', pin: 'a'.repeat(32), fingerprint: 'f'.repeat(64), deviceId: 'device-' + id, generation: 1 });
  const tick = (ms = 0) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
  const view = render(<MobileRoot locale="en" />);
  await tick(50);
  const box = screen.getByPlaceholderText('What should the partners work on?');
  fireEvent.change(box, { target: { value: 'hello' } });
  const form = box.closest('.phone-compose-new')!;
  fireEvent.click([...document.querySelectorAll<HTMLButtonElement>('.phone-compose-pick button')].find(b => b.textContent!.includes('A'))!);
  fireEvent.click(form.querySelector('.phone-compose-send')!);
  await tick(50);
  expect(writes).toBe(1);
  view.rerender(<MobileRoot locale="ja" />);
  await tick(50);
  const before = polls;
  await act(async () => { answer(); });
  await tick(25000);
  expect(polls).toBeGreaterThan(before);
  expect(writes).toBe(1);
});
