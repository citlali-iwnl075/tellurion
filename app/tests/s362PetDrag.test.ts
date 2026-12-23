import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { haptic } from '@/lib/haptics';
import { PET_POS_KEY, readPetPos, snapPetPos } from '@/lib/petInlineDrag';

type Win = Window & { Capacitor?: unknown };

afterEach(() => {
  delete (window as Win).Capacitor;
  vi.restoreAllMocks();
});
beforeEach(() => localStorage.clear());

describe('haptic', () => {
  it('prefers the phone shell plugin, then the Vibration API, else does nothing', () => {
    const native = vi.fn(async () => undefined);
    (window as Win).Capacitor = { Plugins: { TellurionPhone: { haptic: native } } };
    expect(haptic('snap')).toBe('native');
    expect(native).toHaveBeenCalledWith({ style: 'snap' });
    delete (window as Win).Capacitor;

    const vibrate = vi.fn(() => true);
    Object.defineProperty(navigator, 'vibrate', { value: vibrate, configurable: true });
    expect(haptic('light')).toBe('vibrate');
    expect(vibrate).toHaveBeenCalledWith(8);

    Object.defineProperty(navigator, 'vibrate', { value: undefined, configurable: true });
    expect(haptic()).toBe('none');
  });

  it('never throws when the plugin rejects or blows up', () => {
    (window as Win).Capacitor = { Plugins: { TellurionPhone: { haptic: () => { throw new Error('x'); } } } };
    expect(() => haptic()).not.toThrow();
    (window as Win).Capacitor = { Plugins: { TellurionPhone: { haptic: () => Promise.reject(new Error('y')) } } };
    expect(haptic()).toBe('native');
  });
});

describe('snapPetPos', () => {
  const vp = { width: 400, height: 800 };
  it('docks to the nearest side and keeps the height inside the window', () => {
    expect(snapPetPos({ left: 20, width: 42, bottom: 500, height: 60 }, vp, 80)).toEqual({ side: 'left', bottom: 300 });
    expect(snapPetPos({ left: 300, width: 42, bottom: 790, height: 60 }, vp, 80)).toEqual({ side: 'right', bottom: 80 });
    // dragged above the top: stops below the top gap
    expect(snapPetPos({ left: 300, width: 42, bottom: 10, height: 60 }, vp, 80)).toEqual({ side: 'right', bottom: 676 });
  });
});

describe('readPetPos', () => {
  it('ignores missing or broken saved values', () => {
    expect(readPetPos()).toBeNull();
    localStorage.setItem(PET_POS_KEY, '{"side":"top","bottom":5}');
    expect(readPetPos()).toBeNull();
    localStorage.setItem(PET_POS_KEY, 'not json');
    expect(readPetPos()).toBeNull();
    localStorage.setItem(PET_POS_KEY, '{"side":"left","bottom":120.6}');
    expect(readPetPos()).toEqual({ side: 'left', bottom: 121 });
  });
});
