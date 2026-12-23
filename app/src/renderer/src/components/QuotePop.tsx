// S125 (#34): the floating 「引用」 button that pops up after a touch long-press on a message.

import { useLayoutEffect, useRef } from 'react';

export interface QuotePopProps {
  /** Touch point in viewport coordinates. */
  x: number;
  y: number;
  label: string;
  onPick: () => void;
  onDismiss: () => void;
}

const EDGE = 8;

export function QuotePop({ x, y, label, onPick, onDismiss }: QuotePopProps) {
  const ref = useRef<HTMLDivElement>(null);

  // Tapping anywhere else or pressing Esc closes it. Taps on the button itself are left alone so
  // the click still goes through. Layout effect (not useEffect): the listeners are in place in the
  // same commit that puts the button on screen, so a tap right after it appears is never missed.
  useLayoutEffect(() => {
    const onDown = (e: Event) => {
      const el = ref.current;
      if (el && e.target instanceof Node && el.contains(e.target)) return;
      onDismiss();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onDismiss();
    };
    document.addEventListener('pointerdown', onDown, true);
    document.addEventListener('touchstart', onDown, true);
    document.addEventListener('mousedown', onDown, true);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('pointerdown', onDown, true);
      document.removeEventListener('touchstart', onDown, true);
      document.removeEventListener('mousedown', onDown, true);
      document.removeEventListener('keydown', onKey);
    };
  }, [onDismiss]);

  const vw = typeof window !== 'undefined' && window.innerWidth ? window.innerWidth : 1024;
  const vh = typeof window !== 'undefined' && window.innerHeight ? window.innerHeight : 768;
  const left = Math.max(EDGE, Math.min(x - 28, vw - 76));
  const top = Math.max(EDGE, Math.min(y + 18, vh - 52));

  return (
    <div ref={ref} className="quote-pop" role="menu" aria-label={label} style={{ left, top }}>
      <button type="button" role="menuitem" className="btn sm primary quote-pop-btn" onClick={onPick}>
        {label}
      </button>
    </div>
  );
}
