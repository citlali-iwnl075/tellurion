// S384: quote only the words the user selected. Mount once per message list; it watches the text
// selection inside `root` and offers one floating button next to it.

import { useEffect, useRef, useState, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import { useI18n } from '@/i18n';
import '@/styles/selectionQuote.css';

/** Same cap the service applies to an excerpt. */
export const EXCERPT_CHARS = 200;
const SETTLE_MS = 120;
const TEXT_SELECTOR = '.script-text, .pv-text';

export interface TextPick {
  messageId: string;
  text: string;
}

/** Collapses whitespace and shortens to the cap (counted in characters, not UTF-16 units). */
export function cleanExcerpt(raw: string): string {
  const chars = Array.from(raw.replace(/\s+/g, ' ').trim());
  return chars.length > EXCERPT_CHARS ? `${chars.slice(0, EXCERPT_CHARS - 1).join('')}…` : chars.join('');
}

/** The selected words when the whole selection sits inside one message's text; otherwise null. */
export function readPick(root: HTMLElement | null, selection: Selection | null): TextPick | null {
  if (!root || !selection || selection.isCollapsed || selection.rangeCount === 0) return null;
  const node = selection.getRangeAt(0).commonAncestorContainer;
  const el = node instanceof Element ? node : node.parentElement;
  const body = el?.closest(TEXT_SELECTOR);
  if (!body || !root.contains(body)) return null;
  const row = body.closest<HTMLElement>('[data-mid]');
  if (row?.dataset.noquote !== undefined) return null;
  const messageId = row?.dataset.mid;
  const text = cleanExcerpt(selection.toString());
  return messageId && text ? { messageId, text } : null;
}

type Shown = TextPick & { x: number; y: number };

export function SelectionQuote({ root, onPick }: { root: RefObject<HTMLElement | null>; onPick: (pick: TextPick) => void }) {
  const { t } = useI18n();
  const [shown, setShown] = useState<Shown | null>(null);
  const dragging = useRef(false);

  useEffect(() => {
    let timer: number | undefined;
    const read = () => {
      const selection = window.getSelection();
      const pick = readPick(root.current, selection);
      if (!pick) return setShown(null);
      const box = selection!.getRangeAt(0).getBoundingClientRect?.();
      const view = root.current!.getBoundingClientRect();
      // Scrolled out of the list: nothing to point at until it comes back.
      if (box && (box.bottom < view.top || box.top > view.bottom)) return setShown(null);
      const x = Math.min(Math.max((box?.left ?? 0) + (box?.width ?? 0) / 2, 60), window.innerWidth - 60);
      // Above the selection; below it when there is no room.
      // Kept on screen: a selection taller than the window leaves no room on either side.
      const y = Math.min((box?.top ?? 0) > 90 ? box!.top - 38 : (box?.bottom ?? 0) + 8, window.innerHeight - 56);
      setShown({ ...pick, x, y });
    };
    const settle = () => {
      window.clearTimeout(timer);
      if (!dragging.current) timer = window.setTimeout(read, SETTLE_MS);
    };
    const down = (e: PointerEvent) => {
      dragging.current = e.pointerType !== 'touch';
    };
    const up = () => {
      dragging.current = false;
      settle();
    };
    // The list moves under the button (new messages scroll it too): hide, then come back once it rests.
    const hide = () => {
      setShown(null);
      settle();
    };
    document.addEventListener('selectionchange', settle);
    document.addEventListener('pointerdown', down);
    document.addEventListener('pointerup', up);
    document.addEventListener('pointercancel', up);
    window.addEventListener('blur', up);
    window.addEventListener('scroll', hide, true);
    window.addEventListener('resize', hide);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener('selectionchange', settle);
      document.removeEventListener('pointerdown', down);
      document.removeEventListener('pointerup', up);
      document.removeEventListener('pointercancel', up);
      window.removeEventListener('blur', up);
      window.removeEventListener('scroll', hide, true);
      window.removeEventListener('resize', hide);
    };
  }, [root]);

  if (!shown) return null;
  return createPortal(
    <button
      type="button"
      className="selection-quote"
      style={{ left: shown.x, top: shown.y }}
      // Keep the selection while pressing, so the user sees what is being quoted.
      onMouseDown={(e) => e.preventDefault()}
      onClick={() => {
        onPick({ messageId: shown.messageId, text: shown.text });
        window.getSelection()?.removeAllRanges();
        setShown(null);
      }}
    >
      {t('quote.selection')}
    </button>,
    document.body,
  );
}
