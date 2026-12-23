// S125 (#34): touch long-press on a message shows its 「引用」 action.

import { useCallback, useEffect, useRef, useState, type TouchEvent as ReactTouchEvent } from 'react';

/** Hold this long on a message on a touch screen to get its 「引用」 button. */
export const LONG_PRESS_MS = 450;
/** Moving the finger further than this cancels the press (the reader is scrolling). */
export const LONG_PRESS_MOVE_PX = 10;

export interface LongPressPoint {
  /** The message id (`data-mid`) of the row that was held. */
  mid: string;
  /** Where the finger was, in viewport coordinates. */
  x: number;
  y: number;
}

export interface LongPressHandlers {
  onTouchStart: (e: ReactTouchEvent) => void;
  onTouchMove: (e: ReactTouchEvent) => void;
  onTouchEnd: (e: ReactTouchEvent) => void;
  onTouchCancel: (e: ReactTouchEvent) => void;
}

interface Press {
  mid: string;
  x: number;
  y: number;
  timer: ReturnType<typeof setTimeout> | null;
  fired: boolean;
}

/**
 * Spread `handlers` on the message list container and render the floating button while `point`
 * is set. Only rows that carry the `.msg-act` quote button (ordinary messages; not summaries or
 * notices) can be quoted. Mouse / pen input is left alone: desktop keeps its hover 「引用」 button,
 * and the button stays visible on touch layouts when someone prefers tapping it directly.
 */
export function useLongPressQuote(enabled: boolean): {
  point: LongPressPoint | null;
  dismiss: () => void;
  handlers: LongPressHandlers;
} {
  const [point, setPoint] = useState<LongPressPoint | null>(null);
  const press = useRef<Press | null>(null);
  const enabledRef = useRef(enabled);
  enabledRef.current = enabled;

  const clearTimer = useCallback(() => {
    const p = press.current;
    if (p?.timer) {
      clearTimeout(p.timer);
      p.timer = null;
    }
  }, []);

  const dismiss = useCallback(() => {
    clearTimer();
    press.current = null;
    setPoint(null);
  }, [clearTimer]);

  // Scrolling the list (or resizing the window) closes the floating button.
  useEffect(() => {
    if (!point) return;
    const onMove = () => dismiss();
    window.addEventListener('scroll', onMove, true);
    window.addEventListener('resize', onMove);
    return () => {
      window.removeEventListener('scroll', onMove, true);
      window.removeEventListener('resize', onMove);
    };
  }, [point, dismiss]);

  useEffect(
    () => () => {
      clearTimer();
      press.current = null;
    },
    [clearTimer],
  );

  const onTouchStart = (e: ReactTouchEvent) => {
    if (!enabledRef.current || e.touches.length !== 1) return;
    const target = e.target as Element | null;
    if (!target || typeof target.closest !== 'function') return;
    // Buttons, links and inputs inside a message keep their own tap behaviour.
    if (target.closest('button, a, input, textarea, select, label')) return;
    const row = target.closest('[data-mid]');
    if (!row) return;
    if (!row.querySelector('.msg-act')) return;
    const mid = row.getAttribute('data-mid');
    if (!mid) return;
    const touch = e.touches[0];
    clearTimer();
    const next: Press = { mid, x: touch.clientX, y: touch.clientY, timer: null, fired: false };
    next.timer = setTimeout(() => {
      next.timer = null;
      next.fired = true;
      setPoint({ mid, x: next.x, y: next.y });
    }, LONG_PRESS_MS);
    press.current = next;
  };

  const onTouchMove = (e: ReactTouchEvent) => {
    const p = press.current;
    if (!p) return;
    const touch = e.touches[0];
    if (!touch) return;
    if (Math.hypot(touch.clientX - p.x, touch.clientY - p.y) <= LONG_PRESS_MOVE_PX) return;
    if (p.fired) {
      dismiss();
    } else {
      clearTimer();
      press.current = null;
    }
  };

  const onTouchEnd = () => {
    const p = press.current;
    if (!p) return;
    if (!p.fired) {
      // Lifted the finger before the hold completed: that was a tap or a swipe, not a long press.
      clearTimer();
      press.current = null;
    }
    // After it fired the button stays up; lifting the finger must not close it.
  };

  const onTouchCancel = () => {
    const p = press.current;
    if (!p) return;
    if (p.fired) {
      dismiss();
    } else {
      clearTimer();
      press.current = null;
    }
  };

  return { point, dismiss, handlers: { onTouchStart, onTouchMove, onTouchEnd, onTouchCancel } };
}
