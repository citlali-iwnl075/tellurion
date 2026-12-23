import { useCallback, useEffect, useRef, useState } from 'react';

// Every conversation keeps its own unsent text. Switching teams, opening a new conversation or
// reloading must never lose it. Batch 2 moves storage to the local service so phones see it too.

const PREFIX = 'tellurion.draft.';

export function readDraft(conversationId: string): string {
  return globalThis.localStorage?.getItem(PREFIX + conversationId) ?? '';
}

export function writeDraft(conversationId: string, text: string): void {
  if (!globalThis.localStorage) return;
  if (text) globalThis.localStorage.setItem(PREFIX + conversationId, text);
  else globalThis.localStorage.removeItem(PREFIX + conversationId);
}

export function useDraft(conversationId: string): [string, (text: string) => void, () => void] {
  const [text, setText] = useState(() => readDraft(conversationId));
  const idRef = useRef(conversationId);

  // Load the other conversation's draft when the id changes.
  useEffect(() => {
    if (idRef.current !== conversationId) {
      idRef.current = conversationId;
      setText(readDraft(conversationId));
    }
  }, [conversationId]);

  const update = useCallback(
    (next: string) => {
      setText(next);
      writeDraft(conversationId, next);
    },
    [conversationId],
  );
  const clear = useCallback(() => update(''), [update]);
  return [text, update, clear];
}
