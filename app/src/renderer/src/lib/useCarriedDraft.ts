// S125 (#36): append text carried over from the home team picker into a team composer.

import { useEffect, useRef } from 'react';
import { appendPromptToDraft, takeComposerPrefill } from './composerPrefill';

/** How long to wait for the service draft before applying the carried text anyway (offline). */
const LOAD_WAIT_MS = 1200;

/**
 * The text carried from home waits in composerPrefill under the channel id. Apply it once this
 * channel's draft has been read from the service, so a team that already has a draft keeps it and
 * the carried text goes below it (no overwrite, nothing sent). If the service never answers, the
 * text is applied after a short wait anyway so it is not lost.
 */
export function useCarriedDraft(
  channelId: string,
  draft: { text: string; savedRevision: number | null; setText: (text: string) => void },
): void {
  const applied = useRef<string | null>(null);
  const latest = useRef(draft);
  latest.current = draft;
  const loaded = draft.savedRevision !== null;

  useEffect(() => {
    if (applied.current === channelId) return;
    const apply = () => {
      if (applied.current === channelId) return;
      applied.current = channelId;
      const extra = takeComposerPrefill(channelId);
      if (!extra) return;
      const cur = latest.current;
      cur.setText(appendPromptToDraft(cur.text, extra));
    };
    if (loaded) {
      apply();
      return;
    }
    const timer = setTimeout(apply, LOAD_WAIT_MS);
    return () => clearTimeout(timer);
  }, [channelId, loaded, draft.text]);
}
