// @vitest-environment jsdom
// S386: gestures that end badly (second finger, lost focus, layout change) leave nothing stuck.
import { afterEach, expect, it, vi } from 'vitest';
import { attachGlide } from '@/lib/fluid/glide';
import { installElastic } from '@/lib/fluid/elastic';
import { installSwitches } from '@/lib/fluid/switches';

vi.mock('@/lib/fluid/lensMap', () => ({ lensFilter: () => null }));
vi.mock('@/lib/haptics', () => ({ haptic: () => {} }));

const send = (el: EventTarget, type: string, x: number, id = 1) =>
  el.dispatchEvent(new PointerEvent(type, { pointerId: id, button: 0, clientX: x, bubbles: true }));
let off = () => {};
afterEach(() => { off(); document.body.replaceChildren(); localStorage.clear(); });

function group(tops = [0, 0]) {
  document.body.innerHTML = '<div class="seg-group"><button class="active">a</button><button>b</button></div>';
  const track = document.querySelector('div')!;
  const [a, b] = Array.from(track.querySelectorAll('button')) as [HTMLButtonElement, HTMLButtonElement];
  [a, b].forEach((el, i) => Object.defineProperties(el, { offsetLeft: { value: i * 80 }, offsetTop: { value: tops[i] }, offsetWidth: { value: 80 }, offsetHeight: { value: 30 } }));
  off = attachGlide(track);
  const picked = vi.fn();
  b.onclick = picked;
  return { a, b, track, picked };
}

it('after a drag only the browser\'s leftover click is dropped', () => {
  const { a, b, picked } = group();
  send(a, 'pointerdown', 10); send(window, 'pointermove', 90); send(window, 'pointerup', 90);
  picked.mockClear();
  b.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 1 }));
  expect(picked).not.toHaveBeenCalled();
  b.click();
  expect(picked).toHaveBeenCalledTimes(1);
});

it('items vanishing mid-drag cancel it instead of throwing', () => {
  const { a, b, track } = group();
  const caught = vi.fn((e: ErrorEvent) => e.preventDefault());
  window.addEventListener('error', caught);
  send(a, 'pointerdown', 10); send(window, 'pointermove', 50);
  a.remove(); b.remove();
  send(window, 'pointermove', 60); send(window, 'pointerup', 60);
  window.removeEventListener('error', caught);
  expect(caught).not.toHaveBeenCalled();
  expect(track.hasAttribute('data-gliding')).toBe(false);
});

it('a wrapped group is click-only, so a drag cannot pick a permission on another line', () => {
  const { a, b, track, picked } = group([0, 34]);
  send(a, 'pointerdown', 10); send(window, 'pointermove', 90);
  expect(track.hasAttribute('data-gliding')).toBe(false);
  send(window, 'pointerup', 90);
  expect(picked).not.toHaveBeenCalled();
  b.click();
  expect(picked).toHaveBeenCalledTimes(1);
});

it('losing focus mid-drag chooses nothing', () => {
  const { a, track, picked } = group();
  send(a, 'pointerdown', 10); send(window, 'pointermove', 90);
  window.dispatchEvent(new Event('blur'));
  send(window, 'pointerup', 90);
  expect(track.hasAttribute('data-gliding')).toBe(false);
  expect(picked).not.toHaveBeenCalled();
});

it('a second finger or lost focus frees the first switch without toggling it', () => {
  document.body.innerHTML = '<button class="dc-switch" role="switch"><span></span></button>'.repeat(2);
  const [a, b] = Array.from(document.querySelectorAll('button')) as [HTMLButtonElement, HTMLButtonElement];
  const toggled = vi.fn();
  a.onclick = toggled;
  off = installSwitches();
  send(a, 'pointerdown', 2); send(window, 'pointermove', 12); send(b, 'pointerdown', 1, 2);
  expect(a.hasAttribute('data-dragging')).toBe(false);
  expect(a.style.getPropertyValue('--knob')).toBe('');
  send(window, 'pointermove', 14, 2); window.dispatchEvent(new Event('blur'));
  expect(b.hasAttribute('data-held') || b.hasAttribute('data-dragging')).toBe(false);
  expect(toggled).not.toHaveBeenCalled();
});

it('a dialog pulled when the window loses focus lets go', () => {
  document.body.innerHTML = '<div class="modal">a</div>';
  const sheet = document.querySelector('.modal')!;
  off = installElastic();
  send(sheet, 'pointerdown', 2); send(window, 'pointermove', 15);
  expect(sheet.hasAttribute('data-pulling')).toBe(true);
  window.dispatchEvent(new Event('blur'));
  expect(sheet.hasAttribute('data-pulling')).toBe(false);
});
