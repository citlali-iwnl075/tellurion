import { useEffect, useState } from 'react';
import { useThemeChoice } from '@/lib/theme';

export type DeviceClass = 'desktop' | 'tablet' | 'phone';

export function classify(width: number): DeviceClass {
  if (width < 700) return 'phone';
  if (width < 1100) return 'tablet';
  return 'desktop';
}

/** Tracks the layout class and mirrors it on <html data-device> so the stylesheet can follow. */
export function useDevice(): DeviceClass {
  const [device, setDevice] = useState<DeviceClass>(() => classify(window.innerWidth));
  useEffect(() => {
    const onResize = () => setDevice(classify(window.innerWidth));
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);
  useEffect(() => {
    document.documentElement.dataset['device'] = device;
  }, [device]);
  return device;
}

export type Theme = 'light' | 'dark';

export function useSystemTheme(): Theme {
  const query = '(prefers-color-scheme: dark)';
  const choice = useThemeChoice();
  const [system, setTheme] = useState<Theme>(() => (window.matchMedia?.(query).matches ? 'dark' : 'light'));
  useEffect(() => {
    const mq = window.matchMedia?.(query);
    if (!mq) return;
    const onChange = () => setTheme(mq.matches ? 'dark' : 'light');
    mq.addEventListener('change', onChange);
    return () => mq.removeEventListener('change', onChange);
  }, []);
  const theme = choice === 'system' ? system : choice;
  useEffect(() => {
    document.documentElement.dataset['theme'] = theme;
  }, [theme]);
  return theme;
}
