/**
 * Minimal translator shape used by these prompts. The old file imported
 * `TFunction` from `i18next`; the new app has no i18next dependency, so the
 * two-argument call shape is declared locally instead.
 */
export type TFunction = (key: string, options?: Record<string, string>) => string;

/**
 * Ready-made requests the app drops into the composer (never sent on their own).
 * Shared by every entry point so the explorer menu and the attachment chips ask
 * for the same thing. See design/office-v1.md.
 */

/** Chart a table that is already attached to the message. */
export const chartPrompt = (t: TFunction, fileName: string): string => t('transcribe.prompt.chart', { file: fileName });

/** Turn a transcript into minutes with key points, decisions and to-dos. */
export const minutesPrompt = (t: TFunction, transcriptPath: string): string => {
  const dot = transcriptPath.lastIndexOf('.');
  const base = dot > 0 ? transcriptPath.slice(0, dot) : transcriptPath;
  // 「会议录音.逐字稿.md」 → 「会议录音.纪要.md」, and a numbered duplicate
  // 「会议录音.逐字稿 (1).md」 → 「会议录音 (1).纪要.md」; other names get the suffix appended.
  const stem = base.replace(/\.(逐字稿|transcript)( \(\d+\))?$/i, '$2');
  return t('transcribe.prompt.minutes', {
    transcript: transcriptPath,
    minutes: `${stem}.${t('transcribe.minutesSuffix')}.md`,
  });
};
