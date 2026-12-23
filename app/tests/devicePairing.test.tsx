import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { I18nProvider } from '@/i18n';
import { DevicePairing } from '@/components/DevicePairing';
import { setServiceBridge } from '@/lib/service';
import { createDemoService, type MemoryService } from '@/mock/memoryService';

let svc: MemoryService;
const ui = () => render(<I18nProvider locale="zh-CN"><DevicePairing /></I18nProvider>);
const FP = 'ab12cd34ef567890' + '0'.repeat(48);
const POLL = { timeout: 4000 };
const listener = { enabled: true, address: '100.64.0.4:7777', pin: 'ad'.repeat(16) };
const enable = () => Object.assign(svc, { phoneLink: async () => ({ ok: true, data: listener }) });

describe('设备配对 card (第 6 批, simulated loop)', () => {
  beforeEach(() => {
    localStorage.clear();
    svc = createDemoService(Date.now());
    svc.phoneAfterMs = null;
    setServiceBridge(svc);
  });
  afterEach(() => {
    cleanup();
    setServiceBridge(undefined);
  });

  it('puts the incoming request before device grants, retaining fingerprint and per-device permissions', async () => {
    enable();
    await svc.createPairing();
    svc.pairAs('平板', 'ios', FP);
    ui();
    const card = await screen.findByRole('group', { name: '「平板」请求配对' });
    await waitFor(() => expect(document.querySelector('.dp-phone')).toBeTruthy());
    expect(card.compareDocumentPosition(document.querySelector('.dp-phone')!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(within(card).getByText(FP)).toBeTruthy();
    expect(within(card).getByRole('checkbox')).toBeTruthy();
    expect(document.querySelectorAll('.dp-phone')).toHaveLength(2);
    for (const row of document.querySelectorAll('.dp-phone')) expect(row.querySelector('.dp-share')).toBeTruthy();
  });

  it('returns to the pending request from the top when it scrolls out of sight', async () => {
    let notify!: (entries: Partial<IntersectionObserverEntry>[]) => void;
    vi.stubGlobal('IntersectionObserver', class {
      constructor(cb: typeof notify) { notify = cb; }
      observe() {}
      disconnect() {}
    });
    try {
      enable();
      await svc.createPairing();
      svc.pairAs('平板', 'ios', FP);
      ui();
      const card = await screen.findByRole('group', { name: '「平板」请求配对' });
      card.scrollIntoView = vi.fn();
      expect(screen.queryByText('有设备待确认')).toBeNull();
      act(() => notify([{ target: card, isIntersecting: true, intersectionRatio: 0.05 }]));
      expect(screen.queryByText('有设备待确认')).toBeTruthy();
      act(() => notify([{ target: card, isIntersecting: false }]));
      fireEvent.click(screen.getByRole('button', { name: '有设备待确认' }));
      expect(card.scrollIntoView).toHaveBeenCalledOnce();
      expect(document.activeElement).toBe(card);
      act(() => notify([{ target: card, isIntersecting: true, intersectionRatio: 1 }]));
      expect(screen.queryByText('有设备待确认')).toBeNull();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it.each(['off', 'missing', 'failed', 'reading'])('keeps pairing disabled without a live listener (%s)', async mode => {
    const link = vi.fn(async () => mode === 'reading' ? new Promise(() => {}) : { ok: mode !== 'failed', data: { enabled: false } });
    if (mode !== 'missing') Object.assign(svc, { phoneLink: link });
    const create = vi.spyOn(svc, 'createPairing');
    ui();
    await screen.findByText('示例设备 · iPad');
    const button = screen.getByRole('button', { name: '生成配对码' });
    expect(button).toHaveProperty('disabled', true);
    fireEvent.click(button);
    expect(create).not.toHaveBeenCalled();
    expect(link).not.toHaveBeenCalledWith('start');
  });

  it('requires explicit enabling, and hides both forms of the invitation after stopping', async () => {
    const link = vi.fn(async (op: string) => ({ ok: true, data: op === 'start' ? listener : { enabled: false } }));
    Object.assign(svc, { phoneLink: link });
    ui();
    await screen.findByText('示例设备 · iPad');
    const start = screen.getByText('开启手机连接');
    await waitFor(() => expect(start).toHaveProperty('disabled', false));
    fireEvent.click(start);
    const gen = screen.getByText('生成配对码');
    await waitFor(() => expect(gen).toHaveProperty('disabled', false));
    fireEvent.click(gen);
    await screen.findByLabelText('手机配对二维码');
    expect(screen.getByLabelText('配对码')).toBeTruthy();
    fireEvent.click(screen.getByText('关闭手机连接'));
    await screen.findByText('开启手机连接');
    expect(screen.queryByLabelText('手机配对二维码')).toBeNull();
    expect(screen.queryByLabelText('配对码')).toBeNull();
    expect(screen.getByText('生成新码')).toHaveProperty('disabled', true);
  });

  it('lists paired devices newest first with a short grouped fingerprint, never an online state', async () => {
    ui();
    const names = await screen.findAllByText(/示例设备 ·/);
    expect(names.map((n) => n.textContent)).toEqual(['示例设备 · Android 手机', '示例设备 · iPad']);
    expect(screen.getByText('3fa9 1c07 d2e8 5b46')).toBeTruthy();
    expect(screen.queryByText(/在线|待机/)).toBeNull();
  });

  it('a code shows once as 4 + 4 with a countdown; the phone asks, the user compares and allows', async () => {
    const decide = vi.spyOn(svc, 'decidePairing');
    enable();
    ui();
    const gen = (await screen.findByRole('button', { name: '生成配对码' }, POLL)) as HTMLButtonElement;
    await waitFor(() => expect(gen.disabled).toBe(false));
    fireEvent.click(gen);
    const code = await screen.findByLabelText('配对码');
    expect(code.textContent).toMatch(/^\d{4} \d{4}$/);
    expect(code.textContent!.replace(' ', '')).toBe(svc.invitation!.code);
    expect(screen.getByText(/^[12]:\d\d 后失效$/)).toBeTruthy();

    act(() => {
      svc.pairAs('Pixel 8', 'android', FP);
    });
    const card = await screen.findByRole('group', { name: '「Pixel 8」请求配对' }, POLL);
    expect(within(card).getByLabelText('设备指纹').textContent).toBe('ab12 cd34 ef56 7890');
    expect(within(card).getByText(FP)).toBeTruthy();
    // The code is gone once someone is waiting.
    expect(screen.queryByLabelText('配对码')).toBeNull();
    fireEvent.click(within(card).getByRole('button', { name: '允许配对' }));
    await waitFor(() => expect(decide).toHaveBeenCalledWith(expect.any(String), true, FP, true));
    expect(await screen.findByText('Pixel 8')).toBeTruthy();
    expect(screen.queryByRole('group', { name: /请求配对/ })).toBeNull();
    expect(screen.getByRole('button', { name: '生成配对码' })).toBeTruthy();
  });

  it.each([true,false])('binds the checked permission to the invitation being accepted (%s)', async allowWrite => {
    Object.assign(svc,{phoneLink:async()=>({ok:true,data:{enabled:false}})});
    const decide = vi.spyOn(svc, 'decidePairing');
    await svc.createPairing();
    svc.pairAs('手机', 'android', FP);
    ui();
    const box = await screen.findByRole('checkbox', {name:'也允许这台手机发任务和审批'});
    expect((box as HTMLInputElement).checked).toBe(true);
    if (!allowWrite) fireEvent.click(box);
    fireEvent.click(screen.getByRole('button', {name:'允许配对'}));
    await waitFor(()=>expect(decide).toHaveBeenCalledWith(expect.any(String),true,FP,allowWrite));
  });

  it('a slow page read from before the code was made does not hide the new code', async () => {
    const read = svc.devices.bind(svc);
    vi.spyOn(svc, 'devices').mockImplementation(async () => {
      const r = await read();
      await new Promise((ok) => setTimeout(ok, 150));
      return r;
    });
    enable();
    ui();
    const gen = (await screen.findByRole('button', { name: '生成配对码' }, POLL)) as HTMLButtonElement;
    await waitFor(() => expect(gen.disabled).toBe(false));
    fireEvent.click(gen);
    const code = await screen.findByLabelText('配对码', {}, POLL);
    expect(code.textContent!.replace(' ', '')).toBe(svc.invitation!.code);
    // Still there after the next poll.
    await new Promise((ok) => setTimeout(ok, 2600));
    expect(screen.getByLabelText('配对码').textContent!.replace(' ', '')).toBe(svc.invitation!.code);
  });

  it('declining sends allow=false with no fingerprint and pairs nothing', async () => {
    const decide = vi.spyOn(svc, 'decidePairing');
    enable();
    ui();
    const gen = (await screen.findByRole('button', { name: '生成配对码' }, POLL)) as HTMLButtonElement;
    await waitFor(() => expect(gen.disabled).toBe(false));
    fireEvent.click(gen);
    await screen.findByLabelText('配对码');
    act(() => {
      svc.pairAs('陌生手机', 'ios', FP);
    });
    const card = await screen.findByRole('group', { name: '「陌生手机」请求配对' }, POLL);
    fireEvent.click(within(card).getByRole('button', { name: '拒绝' }));
    await waitFor(() => expect(decide).toHaveBeenCalledWith(expect.any(String), false, null));
    await waitFor(() => expect(screen.queryByRole('group', { name: /请求配对/ })).toBeNull());
    expect(svc.deviceItems.map((d) => d.name)).not.toContain('陌生手机');
  });

  it('the plain code is not shown again after leaving the page', async () => {
    enable();
    ui();
    const gen = (await screen.findByRole('button', { name: '生成配对码' }, POLL)) as HTMLButtonElement;
    await waitFor(() => expect(gen.disabled).toBe(false));
    fireEvent.click(gen);
    await screen.findByLabelText('配对码');
    cleanup();
    ui();
    expect(await screen.findByText('配对码只显示一次。没记下的话，生成新码。')).toBeTruthy();
    expect(screen.queryByLabelText('配对码')).toBeNull();
    expect(screen.getByRole('button', { name: '生成新码' })).toBeTruthy();
  });

  it('removing asks first, names the device and fingerprint, and sends the generation it read', async () => {
    const revoke = vi.spyOn(svc, 'revokeDevice');
    ui();
    const row = (await screen.findByText('示例设备 · iPad')).closest('.dp-row') as HTMLElement;
    fireEvent.click(within(row).getByRole('button', { name: '撤销' }));
    const ask = within(row).getByRole('alertdialog', { name: '撤销「示例设备 · iPad」？' });
    expect(within(ask).getByText(/c81e 5a2f 907b 3d64/)).toBeTruthy();
    fireEvent.click(within(ask).getByRole('button', { name: '撤销这台设备' }));
    await waitFor(() => expect(revoke).toHaveBeenCalledWith('device-a1c4e7f0-6b2d-4e8a-b5c3-9d0f1e2a3b4c', 2));
    await waitFor(() => expect(screen.queryByText('示例设备 · iPad')).toBeNull());
  });

  it('a stale generation is a conflict: say so, re-read, never retry with the new one', async () => {
    const revoke = vi.spyOn(svc, 'revokeDevice');
    ui();
    const row = (await screen.findByText('示例设备 · Android 手机')).closest('.dp-row') as HTMLElement;
    fireEvent.click(within(row).getByRole('button', { name: '撤销' }));
    // Re-paired elsewhere meanwhile: generation moved on.
    svc.deviceItems[0] = { ...svc.deviceItems[0]!, generation: 5 };
    fireEvent.click(within(row).getByRole('button', { name: '撤销这台设备' }));
    expect(await screen.findByRole('alert')).toHaveProperty('textContent', '状态变了，已经重新读取，再选一次');
    expect(revoke).toHaveBeenCalledTimes(1);
    expect(svc.deviceItems.map((d) => d.name)).toContain('示例设备 · Android 手机');
  });
});
