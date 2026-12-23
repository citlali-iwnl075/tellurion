// S385: floating glass panels get a rim cut to their own size (S366 stretched one map over every
// panel, so a wide bar bent 100+ px of its ends). Only with liquid glass on and only for things
// that float above content; cards in the page keep plain frost, as Apple advises.

import { subscribeGlass } from '@/lib/glass';
import { lensFilter } from './lensMap';

export const GLASS_PANELS = '.dock, .bottom-nav, .spotlight-box, .composer-inner, .modal, .sp-panel';

export function createPanels(doc: Document = document, selector: string = GLASS_PANELS): { scan: () => void; stop: () => void } {
  const seen = new Set<HTMLElement>();
  const on = () => doc.documentElement.dataset.glass === 'on';
  const fit = (el: HTMLElement) => {
    const width = Math.ceil(el.offsetWidth / 8) * 8;
    const height = Math.ceil(el.offsetHeight / 8) * 8;
    const radius = Math.min(parseFloat(getComputedStyle(el).borderTopLeftRadius) || 0, height / 2);
    const url = lensFilter({ width, height, radius, bevel: Math.min(18, Math.floor(height / 2.4)), depth: 22 });
    if (url) el.style.setProperty('--panel-lens', url);
  };
  const resize = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver((entries) => {
    if (on()) for (const e of entries) fit(e.target as HTMLElement);
  });
  const scan = () => {
    for (const el of seen) {
      if (el.isConnected) continue;
      resize?.unobserve(el);
      seen.delete(el);
    }
    if (!on()) return;
    for (const el of doc.querySelectorAll<HTMLElement>(selector)) {
      if (seen.has(el)) continue;
      seen.add(el);
      resize?.observe(el); // reports the first size right away
    }
  };
  const off = subscribeGlass(() => {
    scan();
    if (on()) for (const el of seen) fit(el);
  });
  return { scan, stop: () => { off(); resize?.disconnect(); seen.clear(); } };
}
