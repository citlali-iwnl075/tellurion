import { useLayoutEffect, useRef, type PointerEvent, type ReactNode } from 'react';
import { rubberBand } from '@/lib/fluid/physics';
import { haptic } from '@/lib/haptics';
import { slideAway } from './phoneGlass';

/** S478: a panel that rises from the bottom edge. Drag the top down, tap outside or press Back to close it. */
export function PhoneSheet({ title, onClose, children }: { title: string; onClose(): void; children: ReactNode }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const drag = useRef<{ y: number; at: number } | null>(null);
  useLayoutEffect(() => {
    const el = dialog.current;
    if (el && !el.open) el.showModal?.();
    el?.querySelector('[aria-current]')?.scrollIntoView?.({ block: 'nearest' });
  }, []);
  /** Down follows the finger; up only gives a little and springs back. */
  const offset = (e: PointerEvent) => {
    const y = e.clientY - (drag.current?.y ?? e.clientY);
    return y < 0 ? rubberBand(y, 60) : y;
  };
  const leave = () => slideAway(dialog.current, '0 110%', onClose);
  function settle(e: PointerEvent, cancelled = false) {
    if (!drag.current) return;
    const y = offset(e);
    const speed = y / Math.max(1, e.timeStamp - drag.current.at);
    drag.current = null;
    const el = dialog.current!;
    delete el.dataset['drag'];
    if (!cancelled && (y > 110 || (y > 24 && speed > 0.6))) { haptic('snap'); leave(); }
    else el.style.translate = '';
  }
  return <dialog className="pt-sheet" ref={dialog} aria-label={title} onClose={onClose}
    onClick={e => { if (e.target === dialog.current) leave(); }}>
    <div className="pt-sheet-head"
      onPointerDown={e => { drag.current = { y: e.clientY, at: e.timeStamp }; dialog.current!.dataset['drag'] = ''; e.currentTarget.setPointerCapture?.(e.pointerId); }}
      onPointerMove={e => { if (drag.current) dialog.current!.style.translate = `0 ${offset(e)}px`; }}
      onPointerUp={e => settle(e)} onPointerCancel={e => settle(e, true)}>
      <i aria-hidden="true"/><h2>{title}</h2>
    </div>
    {children}
  </dialog>;
}

export const Tick = () => <svg className="pt-tick" viewBox="0 0 24 24" aria-hidden="true"><path d="m5 12.5 4.5 4.5L19 7.5"/></svg>;
