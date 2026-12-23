// S385: one call wires the fluid controls for the whole window (desktop, and the page phones open).

import { attachGlide, GLIDE_TRACKS } from './glide';
import { ELASTIC_BUTTONS, installElastic } from './elastic';
import { createPanels, GLASS_PANELS } from './panels';
import { installSwitches } from './switches';

/** S480: the phone app has its own class names, so it passes its own selectors. */
export interface FluidParts { tracks?: string; panels?: string; buttons?: string }

export function installFluid(doc: Document = document, parts: FluidParts = {}): () => void {
  const trackSelector = parts.tracks ?? GLIDE_TRACKS;
  const tracks = new Map<HTMLElement, () => void>();
  const panels = createPanels(doc, parts.panels ?? GLASS_PANELS);
  let queued = 0;
  const scan = () => {
    queued = 0;
    for (const [el, off] of tracks) {
      if (el.isConnected) continue;
      off();
      tracks.delete(el);
    }
    for (const el of doc.querySelectorAll<HTMLElement>(trackSelector)) {
      if (!tracks.has(el)) tracks.set(el, attachGlide(el));
    }
    panels.scan();
  };
  const observer = new MutationObserver(() => {
    if (!queued) queued = requestAnimationFrame(scan);
  });
  observer.observe(doc.body, { childList: true, subtree: true });
  scan();
  const offs = [installSwitches(doc), installElastic(doc, parts.buttons ?? ELASTIC_BUTTONS)];
  return () => {
    observer.disconnect();
    cancelAnimationFrame(queued);
    for (const off of tracks.values()) off();
    tracks.clear();
    panels.stop();
    for (const off of offs) off();
  };
}
