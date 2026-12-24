import { useSyncExternalStore } from 'react';
import type { Locale } from '@/i18n';
import { mobileLocale } from './copy';

const KEY = 'tellurion.phone.locale';
const names: Record<Locale, string> = { 'zh-CN': '简体中文', 'zh-TW': '繁體中文', en: 'English', ja: '日本語' };
const words: Record<Locale, [label: string, system: string]> = {
  'zh-CN': ['语言', '跟随系统'], 'zh-TW': ['語言', '跟隨系統'], en: ['Language', 'Same as device'], ja: ['言語', '端末に合わせる'],
};
const listeners = new Set<() => void>();
let memory: Locale | null | undefined;

function chosen(): Locale | null {
  if (memory !== undefined) return memory;
  try {
    const saved = localStorage.getItem(KEY);
    memory = saved && Object.hasOwn(names, saved) ? saved as Locale : null;
  } catch { memory = null; }
  return memory;
}
function choose(next: Locale | null) {
  memory = next;
  try {
    if (next) localStorage.setItem(KEY, next); else localStorage.removeItem(KEY);
  } catch { /* stays for this session */ }
  listeners.forEach(fn => fn());
}
function subscribe(fn: () => void) {
  listeners.add(fn);
  return () => { listeners.delete(fn); };
}

/** The language picked on this phone, or the phone's own language. */
export function usePhoneLocale(): Locale {
  return useSyncExternalStore(subscribe, chosen) ?? mobileLocale(navigator.language);
}

export function PhoneLanguage({ locale, disabled }: { locale: Locale; disabled?: boolean }) {
  const picked = useSyncExternalStore(subscribe, chosen);
  const [label, system] = words[locale];
  return <label className="phone-language">
    <svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M3 12h18M12 3c5 5 5 13 0 18M12 3c-5 5-5 13 0 18"/></svg>
    <select aria-label={label} disabled={disabled} value={picked ?? ''} onChange={e => choose((e.target.value || null) as Locale | null)}>
      <option value="">{system}</option>
      {(Object.keys(names) as Locale[]).map(id => <option key={id} value={id} lang={id}>{names[id]}</option>)}
    </select>
  </label>;
}
