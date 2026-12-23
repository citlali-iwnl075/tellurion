import { useCallback } from 'react';
import { LOCALES, format, useI18n, type Locale } from '@/i18n';

export type TextVars = Record<string, string | number>;

function rawMessage(locale: Locale, key: string): string | undefined {
  const own = (LOCALES[locale] as unknown as Record<string, string | undefined>)[key];
  if (typeof own === 'string' && own !== '') return own;
  const zh = (LOCALES['zh-CN'] as unknown as Record<string, string | undefined>)[key];
  return typeof zh === 'string' && zh !== '' ? zh : undefined;
}

/**
 * S194 (#122): read a locale key that the locale owner may not have added yet, falling back to the
 * component's built-in zh-CN text. Once the key exists in the locale files, the locale wins.
 */
export function useFallbackText(): (key: string, fallback: string, vars?: TextVars) => string {
  const { locale } = useI18n();
  return useCallback(
    (key: string, fallback: string, vars?: TextVars) => format(rawMessage(locale, key) ?? fallback, vars),
    [locale]
  );
}
