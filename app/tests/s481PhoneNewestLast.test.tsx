// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ChatScroll } from '@/mobile/ChatScroll';
import { PhoneHistory } from '@/mobile/PhoneHistory';

let height = 1000;
beforeEach(() => {
  height = 1000;
  vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockImplementation(() => height);
  vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(400);
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

const view = (page: string, last: string, own = false) => <ChatScroll page={page} last={last} own={own} label="end">
  <button data-land="end">older</button><button data-land="start">newer</button>
</ChatScroll>;
const box = () => document.querySelector<HTMLElement>('.pt-history')!;
const readAt = (top: number) => { box().scrollTop = top; fireEvent.scroll(box()); };

it('opens at the newest message and follows new ones only while at the end', () => {
  const { rerender } = render(view('p', '1'));
  expect(box().scrollTop).toBe(1000);
  height = 1100;
  rerender(view('p', '2'));
  expect(box().scrollTop).toBe(1100);
  readAt(300);
  height = 1200;
  rerender(view('p', '3'));
  expect(box().scrollTop).toBe(300);
  fireEvent.click(screen.getByLabelText('end'));
  expect(box().scrollTop).toBe(1200);
  expect(screen.queryByLabelText('end')).toBeNull();
  readAt(300);
  rerender(view('p', '4', true)); // my own message
  expect(box().scrollTop).toBe(1200);
});

it('starts an older page at its end and a newer page at its start', () => {
  const { rerender } = render(view('p', '1'));
  readAt(0);
  fireEvent.click(screen.getByText('older'));
  rerender(view('q', '0'));
  expect(box().scrollTop).toBe(1000);
  fireEvent.click(screen.getByText('newer'));
  rerender(view('p', '1'));
  expect(box().scrollTop).toBe(0);
});

it('lists a page oldest first', () => {
  const line = (key: string, time: number) => ({ key, author: 'A', time, own: false, text: 'text ' + key });
  render(<PhoneHistory locale="en" me="Me" disabled={false} go={{ older() {}, latest() {} }}
    page={{ current: 'c', older: 'o', lines: [line('new', 2), line('old', 1)] }}/>);
  expect([...document.querySelectorAll('.phone-line p')].map(p => p.textContent)).toEqual(['text old', 'text new']);
  const order = [...document.querySelectorAll('button')].map(b => b.textContent);
  expect(order).toEqual(['Older', 'Latest']);
});
