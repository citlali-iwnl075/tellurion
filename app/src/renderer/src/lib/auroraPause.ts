// S215: the liquid-glass aurora is a full-screen background animation. Every time it moves, the
// app layer and the translucent backdrop-filter panels in front of it have to be rasterised again,
// so it is slowed down to one step per second in CSS and stopped entirely while nobody can see it:
// the app window lost focus (another window/app is active) or the document is hidden (minimised).
// The CSS keys off `data-aurora="paused"` on <html>; the value is removed when the window is back.

export interface AuroraPauseEnv {
  win?: Window;
  doc?: Document;
}

export function installAuroraPause(env: AuroraPauseEnv = {}): () => void {
  const doc = env.doc ?? (typeof document !== 'undefined' ? document : undefined);
  const win = env.win ?? (typeof window !== 'undefined' ? window : undefined);
  const root = doc?.documentElement;
  if (!doc || !win || !root) return () => undefined;

  const sync = () => {
    const paused = doc.visibilityState !== 'visible' || !doc.hasFocus();
    if (paused) root.dataset.aurora = 'paused';
    else delete root.dataset.aurora;
  };

  win.addEventListener('blur', sync);
  win.addEventListener('focus', sync);
  win.addEventListener('pagehide', sync);
  win.addEventListener('pageshow', sync);
  doc.addEventListener('visibilitychange', sync);
  sync();

  return () => {
    win.removeEventListener('blur', sync);
    win.removeEventListener('focus', sync);
    win.removeEventListener('pagehide', sync);
    win.removeEventListener('pageshow', sync);
    doc.removeEventListener('visibilitychange', sync);
    delete root.dataset.aurora;
  };
}
