// @vitest-environment jsdom
import { cleanup, fireEvent, render } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { attachGlide } from '@/lib/fluid/glide';
import { installPhoneGlass, slideAway } from '@/mobile/phoneGlass';
import { PhoneSheet } from '@/mobile/PhoneSheet';

const pointer = (type: string, y: number, at: number) => {
  const e = new MouseEvent(type, { bubbles: true, cancelable: true, clientX: 50, clientY: y });
  Object.defineProperties(e, { pointerId: { value: 1 }, timeStamp: { value: at } });
  return e;
};

afterEach(() => {
  cleanup();
  document.body.innerHTML = '';
  delete document.documentElement.dataset.glass;
  delete document.documentElement.dataset.refract;
});

describe('phone glass (S480)', () => {
  it('is on by default and stays solid on phones with little memory', () => {
    const off = installPhoneGlass(document, 2);
    expect(document.documentElement.dataset.glass).toBeUndefined();
    off();
    installPhoneGlass(document, 8)();
    expect(document.documentElement.dataset.glass).toBe('on');
  });

  it('puts the lens behind the tab marked with aria-pressed', () => {
    const track = document.createElement('div');
    track.innerHTML = '<button aria-pressed="false">a</button><button aria-pressed="true">b</button>';
    document.body.append(track);
    track.querySelectorAll('button').forEach((b, i) => {
      for (const [k, v] of Object.entries({ offsetLeft: i * 80, offsetTop: 0, offsetWidth: 80, offsetHeight: 38 })) Object.defineProperty(b, k, { value: v });
    });
    const off = attachGlide(track);
    const lens = track.querySelector<HTMLElement>('.glide-lens')!;
    expect(lens.hidden).toBe(false);
    expect(lens.style.transform).toContain('translate(80px');
    off();
  });

  it('closes a sheet pulled far down, springs back from a short or upward pull', () => {
    const onClose = vi.fn();
    const { container } = render(<PhoneSheet title="t" onClose={onClose}>x</PhoneSheet>);
    const sheet = container.querySelector<HTMLElement>('.pt-sheet')!;
    const head = container.querySelector('.pt-sheet-head')!;
    const pull = (to: number) => {
      fireEvent(head, pointer('pointerdown', 100, 10));
      fireEvent(head, pointer('pointermove', to, 500));
      const held = sheet.style.translate;
      fireEvent(head, pointer('pointerup', to, 1000));
      return parseFloat(held.split(' ')[1]!);
    };
    const up = pull(0);
    expect(up).toBeLessThan(0);
    expect(up).toBeGreaterThan(-60);
    expect(sheet.style.translate).toBe('');
    expect(pull(140)).toBe(40);
    expect(onClose).not.toHaveBeenCalled();
    pull(260);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('slides out once, then closes', () => {
    const el = document.createElement('div');
    const runs: { onfinish?: () => void }[] = [];
    el.animate = vi.fn(() => { const r = {}; runs.push(r); return r as Animation; });
    const close = vi.fn();
    slideAway(el, '0 110%', close);
    slideAway(el, '0 110%', close);
    expect(el.animate).toHaveBeenCalledTimes(2); // backdrop and panel
    expect(close).not.toHaveBeenCalled();
    runs[1]!.onfinish!();
    expect(close).toHaveBeenCalledTimes(1);
  });
});
