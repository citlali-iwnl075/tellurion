// S162 (#42): root of the hidden `?window=share-card` window. Main puts the poster render task
// in its map, this root fetches it, paints the card, measures it and tells main to capture.

import { useEffect, useRef, useState } from 'react';
import { ShareCard } from '@/components/ShareCard';
import { host } from '@/lib/host';
import type { ShareCardRenderTask } from '../../../shared/shareCard';

export function ShareCardRoot() {
  const [task, setTask] = useState<ShareCardRenderTask | null>(null);
  const [failed, setFailed] = useState(false);
  const stageRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const bridge = host()?.shareCard;
    if (!bridge) {
      setFailed(true);
      return;
    }
    let alive = true;
    void (async () => {
      try {
        const res = await bridge.payload();
        if (!alive) return;
        if (!res.ok) {
          setFailed(true);
          return;
        }
        setTask(res.data);
      } catch {
        if (alive) setFailed(true);
      }
    })();
    return () => {
      alive = false;
    };
  }, []);

  useEffect(() => {
    if (!task) return;
    const bridge = host()?.shareCard;
    const stage = stageRef.current;
    if (!bridge || !stage) return;
    let cancelled = false;
    void (async () => {
      try {
        await document.fonts.ready;
      } catch {
        // older engines: no FontFaceSet, keep going
      }
      await new Promise<void>((resolve) => {
        requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
      });
      if (cancelled) return;
      const rect = stage.getBoundingClientRect();
      await bridge.ready({ width: Math.ceil(rect.width), height: Math.ceil(rect.height) });
    })();
    return () => {
      cancelled = true;
    };
  }, [task]);

  if (!task) {
    return failed ? <div className="sc-boot sc-boot-error" data-share-error="" /> : <div className="sc-boot" />;
  }
  return (
    <div className="sc-stage" data-theme={task.options.theme} ref={stageRef}>
      <ShareCard payload={task.payload} {...task.options} />
    </div>
  );
}
