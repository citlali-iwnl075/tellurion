import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';

const NEAR_END = 60;

/** S481: the chat reads downward, newest last, and opens at the end. It stays there while messages
 *  arrive, the composer grows or the keyboard opens; someone reading further up is left alone.
 *  Page buttons say where the next page starts with data-land="start" | "end". */
export function ChatScroll({ page, last, own, label, children }: {
  page: string; last: string; own: boolean; label: string; children: ReactNode;
}) {
  const box = useRef<HTMLDivElement>(null);
  const stick = useRef(true);
  const land = useRef<{ from: string; at: string } | null>(null);
  const [away, setAway] = useState(false);
  // With a keyboard open the whole room scrolls instead of this box (phoneTeam.css).
  const scroller = () => {
    const el = box.current!;
    return getComputedStyle(el).overflowY === 'visible' ? el.closest<HTMLElement>('.pt-room') ?? el : el;
  };
  const toEnd = () => {
    const el = scroller();
    el.scrollTop = el.scrollHeight;
    stick.current = true;
    setAway(false);
  };
  useLayoutEffect(() => {
    const landing = land.current;
    if (landing && landing.from !== page) {
      land.current = null;
      if (landing.at === 'start') {
        scroller().scrollTop = 0;
        stick.current = false;
        return;
      }
      return toEnd();
    }
    if (stick.current || own) toEnd();
  }, [page, last]);
  useEffect(() => {
    const el = box.current!;
    const room = el.closest<HTMLElement>('.pt-room');
    const read = (e: Event) => {
      const s = scroller();
      if (e.target !== s || !s.clientHeight) return;
      stick.current = s.scrollHeight - s.scrollTop - s.clientHeight < NEAR_END;
      setAway(!stick.current);
    };
    el.addEventListener('scroll', read, { passive: true });
    room?.addEventListener('scroll', read, { passive: true });
    const sized = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(() => { if (stick.current && el.clientHeight) toEnd(); });
    sized?.observe(el);
    return () => {
      el.removeEventListener('scroll', read);
      room?.removeEventListener('scroll', read);
      sized?.disconnect();
    };
  }, []);
  return <>
    <div className="pt-history" ref={box} onClickCapture={e => {
      const at = (e.target as Element).closest<HTMLElement>('[data-land]')?.dataset['land'];
      if (at) land.current = { from: page, at };
    }}>{children}</div>
    {away && <button type="button" className="pt-to-end" aria-label={label} onClick={toEnd}>
      <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 5v14m-6-6 6 6 6-6"/></svg>
    </button>}
  </>;
}
