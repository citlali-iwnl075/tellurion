/**
 * S125 (#36 / #37): put text into a composer without sending it.
 *
 * - The home team picker carries what was typed on the home screen into the team chat as a draft
 *   (#36): the text waits here until that channel's composer has read its own draft, then it is
 *   appended below whatever draft the team already had (never overwritten, nothing sent).
 * - Prompt buttons (e.g. 「做成图表」 next to a spreadsheet attachment) append a ready-made prompt
 *   to the composer the reader is looking at (#37); they still have to press send themselves.
 */

/** Append a prompt after what the reader already typed (one line break in between, never overwriting). */
export function appendPromptToDraft(draft: string, prompt: string): string {
  if (!prompt) return draft;
  if (!draft) return prompt;
  return `${draft}${draft.endsWith('\n') ? '' : '\n'}${prompt}`;
}

/** Attachments that are tables and can be turned into a chart prompt. */
const TABULAR_EXT = ['csv', 'tsv', 'xlsx', 'xls'];

export function isTabularName(name: string): boolean {
  const m = /\.([^.]+)$/.exec(name.trim());
  return m !== null && TABULAR_EXT.includes(m[1].toLowerCase());
}

/** Text waiting for a composer that is not mounted yet, keyed by the channel id that composer edits. */
const pending = new Map<string, string>();

export function requestComposerPrefill(key: string, text: string): void {
  if (!text) return;
  const cur = pending.get(key);
  pending.set(key, cur === undefined ? text : appendPromptToDraft(cur, text));
}

/** Take (and clear) the text waiting for this channel, or null when there is none. */
export function takeComposerPrefill(key: string): string | null {
  const text = pending.get(key);
  if (text === undefined) return null;
  pending.delete(key);
  return text;
}

/** Drop waiting text (all of it when no key is given). */
export function clearComposerPrefill(key?: string): void {
  if (key === undefined) pending.clear();
  else pending.delete(key);
}
