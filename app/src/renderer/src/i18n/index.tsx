import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from 'react';
import { host } from '@/lib/host';
import zhCN, { type MessageKey, type Messages } from './locales/zh-CN';
import zhTW from './locales/zh-TW';
import en from './locales/en';
import ja from './locales/ja';

export type Locale = 'zh-CN' | 'zh-TW' | 'en' | 'ja';
export const LOCALES: Record<Locale, Messages> = { 'zh-CN': zhCN, 'zh-TW': zhTW, en, ja };

type Vars = Record<string, string | number>;

export function format(template: string, vars?: Vars): string {
  if (!vars) return template;
  return template.replace(/\{\{(\w+)\}\}/g, (whole, name: string) =>
    name in vars ? String(vars[name]) : whole,
  );
}

interface I18n {
  locale: Locale;
  setLocale: (locale: Locale) => void;
  t: (key: MessageKey, vars?: Vars) => string;
}

const I18nContext = createContext<I18n | null>(null);
const STORAGE_KEY = 'tellurion.locale';

function initialLocale(): Locale {
  const saved = globalThis.localStorage?.getItem(STORAGE_KEY);
  if (saved && saved in LOCALES) return saved as Locale;
  const nav = globalThis.navigator?.language ?? 'zh-CN';
  if (/^zh-(TW|HK|MO|Hant)/i.test(nav)) return 'zh-TW';
  if (/^zh/i.test(nav)) return 'zh-CN';
  if (/^ja/i.test(nav)) return 'ja';
  return 'en';
}

export function I18nProvider({ children, locale: fixed }: { children: ReactNode; locale?: Locale }) {
  const [locale, setLocaleState] = useState<Locale>(fixed ?? initialLocale);
  const setLocale = useCallback((next: Locale) => {
    setLocaleState(next);
    globalThis.localStorage?.setItem(STORAGE_KEY, next);
    document.documentElement.lang = next;
  }, []);
  // S154 (#113): main writes the Windows toast text; keep it in the same language as the app.
  useEffect(() => {
    try {
      host()?.notify?.setLocale(locale);
    } catch {
      /* browser / older preload: no notifications to localize */
    }
    document.documentElement.lang = locale;
  }, [locale]);
  const value = useMemo<I18n>(
    () => ({
      locale,
      setLocale,
      t: (key, vars) => format(LOCALES[locale][key] ?? zhCN[key], vars),
    }),
    [locale, setLocale],
  );
  return <I18nContext.Provider value={value}>{children}</I18nContext.Provider>;
}

export function useI18n(): I18n {
  const ctx = useContext(I18nContext);
  if (!ctx) throw new Error('useI18n must be used inside I18nProvider');
  return ctx;
}
