// S362: light touch feedback for drags and presses (phones buzz a little when you pull
// the capsule). Desktop has no vibration, so this is a no-op there.
//
// Order: the phone shell's own plugin (TellurionPhone.haptic, native impact feedback on Android/iOS,
// added in the native layer) → the web Vibration API (Android WebView / browsers) → nothing.
// iOS WebViews have no Vibration API, so iPhone/iPad only buzz once the native method exists.

export type HapticStyle = 'light' | 'medium' | 'snap';

const VIBRATE_MS: Record<HapticStyle, number> = { light: 8, medium: 14, snap: 18 };

type HapticPlugin = { haptic?: (opts: { style: HapticStyle }) => Promise<unknown> | unknown };

function nativePlugin(): HapticPlugin | undefined {
  return (window as { Capacitor?: { Plugins?: { TellurionPhone?: HapticPlugin } } }).Capacitor?.Plugins?.TellurionPhone;
}

/** Fire-and-forget; never throws. Returns which path was used (for tests). */
export function haptic(style: HapticStyle = 'light'): 'native' | 'vibrate' | 'none' {
  try {
    const plugin = nativePlugin();
    if (plugin?.haptic) {
      void Promise.resolve(plugin.haptic({ style })).catch(() => {});
      return 'native';
    }
    if (typeof navigator !== 'undefined' && typeof navigator.vibrate === 'function') {
      return navigator.vibrate(VIBRATE_MS[style]) ? 'vibrate' : 'none';
    }
  } catch {
    /* ignore: feedback is optional */
  }
  return 'none';
}
