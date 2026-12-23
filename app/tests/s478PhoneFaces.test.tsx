// @vitest-environment jsdom
import { cleanup, fireEvent, render } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { lineText } from '@/mobile/LineText';
import { AuthorFace, PillSlot, type PillInfo } from '@/mobile/PhonePills';
import { PhoneSheet } from '@/mobile/PhoneSheet';

afterEach(cleanup);

it('shows the writer picture by id, then by brand, then by a unique name', () => {
  const info = new Map<string, PillInfo>([['claude', { face: { name: 'Claude Code', mark: 'anthropic' } }]]);
  const face = (props: Parameters<typeof AuthorFace>[0]) => {
    const { container } = render(<PillSlot.Provider value={{ slot: null, info }}><AuthorFace {...props} /></PillSlot.Provider>);
    return container.querySelector('.pt-avatar')!;
  };
  expect(face({ name: '旧名字', by: 'claude' }).querySelector('svg, img')).toBeTruthy();
  expect(face({ name: '旧名字', mark: 'openai' }).querySelector('svg, img')).toBeTruthy();
  expect(face({ name: 'Claude Code' }).querySelector('svg, img')).toBeTruthy();
  expect(face({ name: '旧名字' }).textContent).toBe('旧');
});

it('renders bold and code but leaves links and HTML as typed', () => {
  const { container } = render(<p>{lineText('1. **两倍**：`npm test` <b>x</b> [a](http://x) 2 * 3 * 4')}</p>);
  expect(container.querySelector('.pl-strong')!.textContent).toBe('两倍');
  expect(container.querySelector('code')!.textContent).toBe('npm test');
  expect(container.querySelector('a, b')).toBeNull();
  expect(container.textContent).toBe('1. 两倍：npm test <b>x</b> [a](http://x) 2 * 3 * 4');
});

it('closes the sheet on a long drag, not on a short one', () => {
  const close = vi.fn();
  const { container } = render(<PhoneSheet title="切换团队" onClose={close}>x</PhoneSheet>);
  const head = container.querySelector('.pt-sheet-head')!;
  const drag = (to: number) => {
    fireEvent(head, new MouseEvent('pointerdown', { bubbles: true, clientY: 100 }));
    fireEvent(head, new MouseEvent('pointermove', { bubbles: true, clientY: to }));
    fireEvent(head, new MouseEvent('pointerup', { bubbles: true, clientY: to }));
  };
  drag(110);
  expect(close).not.toHaveBeenCalled();
  drag(300);
  expect(close).toHaveBeenCalledTimes(1);
});
