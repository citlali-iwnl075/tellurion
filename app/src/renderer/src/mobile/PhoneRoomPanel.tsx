import { useLayoutEffect, useRef, type ReactNode } from 'react';
import './phoneBoardPanel.css';

export type PanelMode = 'tab' | 'drawer' | 'side';

type Props = {
  title:string;
  label:string;
  mode:PanelMode;
  saving:boolean;
  close():void;
  children:ReactNode;
};

export function PhoneRoomPanel({title,label,mode,saving,close:onClose,children}: Props) {
  const panel = useRef<HTMLDialogElement>(null);
  const close = () => {
    if (saving) return;
    panel.current?.close?.();
    onClose();
  };
  // Keep the same controls mounted across keyboard and orientation changes.
  useLayoutEffect(()=>{
    const node = panel.current;
    if (!node) return;
    if (mode==='drawer' && node.showModal) node.showModal();
    else node.open = true;
    return () => {
      if (node.open && node.close) node.close();
      else node.open = false;
    };
  },[mode]);
  return <dialog data-panel={mode} ref={panel} className="pt-work pt-board-panel" aria-label={title}
      onCancel={event=>{event.preventDefault(); close();}}
      onClick={event=>{
        if (mode!=='drawer' || event.target!==event.currentTarget) return;
        const box=event.currentTarget.getBoundingClientRect();
        if (event.clientX<box.left || event.clientX>box.right || event.clientY<box.top || event.clientY>box.bottom) close();
      }}>
      {mode!=='tab' && <header>
        <strong>{title}</strong>
        <button className="pt-icon" type="button" disabled={saving} aria-label={label} onClick={close}>
          <svg viewBox="0 0 24 24" aria-hidden="true"><path d="m6 6 12 12M18 6 6 18"/></svg>
        </button>
      </header>}
      {children}
    </dialog>;
}
