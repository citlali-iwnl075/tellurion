import { useEffect, useRef } from 'react';
import { RemoteBar } from '@/components/RemoteBar';
import { remoteStripBridge } from '@/lib/remote';

/**
 * The always-on-top strip window (`?window=remote-strip`): the same strip as in the main window, so
 * the owner sees who is watching and can stop it even with the app minimized. The window follows the
 * height of what is shown (a session plus up to two request cards).
 */
export function RemoteStripRoot() {
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = box.current;
    const strip = remoteStripBridge();
    if (!el || !strip) return;
    let last = 0;
    const report = () => {
      const px = Math.min(400, Math.max(60, Math.ceil(el.getBoundingClientRect().height)));
      if (px === last) return;
      last = px;
      void strip.setHeight(px).catch(() => undefined);
    };
    report();
    if (typeof ResizeObserver === 'undefined') return;
    const watcher = new ResizeObserver(report);
    watcher.observe(el);
    return () => watcher.disconnect();
  }, []);
  return (
    <div className="rs-root" ref={box}>
      <RemoteBar />
    </div>
  );
}
