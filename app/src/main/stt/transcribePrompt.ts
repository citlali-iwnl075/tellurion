/**
 * S210: Chinese transcript script follows the app UI locale.
 *
 * zh-CN UI → Simplified Chinese, zh-TW UI → Traditional Chinese (via faster-whisper
 * `initial_prompt`); other UI locales keep the previous behaviour (no prompt).
 * The whitelist is the only set of locale values main accepts from the renderer.
 */

export const STT_PROMPT_LOCALES = ['zh-CN', 'zh-TW', 'en', 'ja'] as const;

export type SttPromptLocale = (typeof STT_PROMPT_LOCALES)[number];

/** initial_prompt per locale; null means "send no prompt" (unchanged behaviour). */
export const STT_TRANSCRIBE_PROMPTS: Record<SttPromptLocale, string | null> = {
  'zh-CN': '以下是普通话的句子，请使用简体中文。',
  'zh-TW': '以下是普通話的句子，請使用繁體中文。',
  en: null,
  ja: null,
};

export function isSttPromptLocale(value: unknown): value is SttPromptLocale {
  return typeof value === 'string' && (STT_PROMPT_LOCALES as readonly string[]).includes(value);
}

/** Prompt to send for a locale; unknown / non-Chinese locales get no prompt. */
export function transcribePromptForLocale(locale: unknown): string | null {
  return isSttPromptLocale(locale) ? STT_TRANSCRIBE_PROMPTS[locale] : null;
}
