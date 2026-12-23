// S480: liquid glass and fluid touch for the phone app. The springs, sliding lens and rim lenses are
// the desktop's (lib/fluid); this file only says which phone parts use them.
// Only floating parts are glass. Phones with little memory keep solid surfaces: every glass layer
// is redrawn while the chat scrolls. iOS has no backdrop refraction and stays frosted.

import { installFluid } from '@/lib/fluid';
import { haptic } from '@/lib/haptics';
import { motionReduced } from '@/lib/motion';
import { installRefraction } from '@/lib/refraction';

export const PHONE_FLUID = {
  tracks: '.pt-tabs',
  panels: '.pt-top .pt-icon, .pt-tabs-glass, .pt-running, .pt-to-end, .phone-compose-bar, .phone-capsule',
  buttons: '.pt-icon, .pt-running, .pt-to-end, .phone-compose-send, .pt-add-file, .pt-member, .phone-compose-all, .pt-side-new, .pt-page button',
};

const LOW_MEMORY_GB = 4;

export function installPhoneGlass(doc: Document = document, memory = (navigator as { deviceMemory?: number }).deviceMemory): () => void {
  if (memory === undefined || memory >= LOW_MEMORY_GB) {
    doc.documentElement.dataset.glass = 'on';
    installRefraction({ doc });
  }
  const sent = (e: MouseEvent) => {
    if (e.target instanceof Element && e.target.closest('.phone-compose-send:not(:disabled)')) haptic('light');
  };
  doc.addEventListener('click', sent);
  const off = installFluid(doc, PHONE_FLUID);
  return () => {
    doc.removeEventListener('click', sent);
    off();
  };
}

/** Slide a panel off the screen from wherever the finger left it, then close it. */
export function slideAway(el: HTMLElement | null, to: string, close: () => void): void {
  if (!el?.animate || motionReduced()) return close();
  if (el.dataset['leaving'] !== undefined) return;
  el.dataset['leaving'] = '';
  const timing = { duration: 200, easing: 'cubic-bezier(.4, 0, .8, .4)', fill: 'forwards' as const };
  el.animate({ opacity: 0 }, { ...timing, pseudoElement: '::backdrop' });
  const run = el.animate({ translate: to }, timing);
  run.onfinish = close;
  run.oncancel = close;
}
