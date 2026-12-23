// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { useRef } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '@/i18n';
import { cleanExcerpt, EXCERPT_CHARS, SelectionQuote, type TextPick } from '@/components/SelectionQuote';

function Feed({ onPick }: { onPick: (p: TextPick) => void }) {
  const root = useRef<HTMLDivElement>(null);
  return (
    <I18nProvider locale="zh-CN">
      <div ref={root}>
        <div data-mid="m1"><span>作者</span><div className="script-text">第一句。<b>第二句。</b></div></div>
        <div data-mid="m2"><div className="pv-text">另一则</div></div>
      </div>
      <p className="script-text">列表外面</p>
      <SelectionQuote root={root} onPick={onPick} />
    </I18nProvider>
  );
}

function select(from: Node, start: number, to: Node, end: number) {
  const range = document.createRange();
  range.setStart(from, start);
  range.setEnd(to, end);
  const s = window.getSelection()!;
  s.removeAllRanges();
  s.addRange(range);
  act(() => {
    document.dispatchEvent(new Event('selectionchange'));
    vi.advanceTimersByTime(200);
  });
}
const button = () => screen.queryByRole('button', { name: '引用这段' });

describe('SelectionQuote (S384)', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { cleanup(); window.getSelection()?.removeAllRanges(); vi.useRealTimers(); });

  it('quotes only the selected sentence of one message, then clears the selection', () => {
    const onPick = vi.fn();
    render(<Feed onPick={onPick} />);
    const second = screen.getByText('第二句。').firstChild!;
    select(second, 0, second, 4);
    fireEvent.click(button()!);
    expect(onPick).toHaveBeenCalledWith({ messageId: 'm1', text: '第二句。' });
    expect(button()).toBeNull();
    expect(window.getSelection()!.isCollapsed).toBe(true);
  });

  it('works in the parallel view text too', () => {
    const onPick = vi.fn();
    render(<Feed onPick={onPick} />);
    const text = screen.getByText('另一则').firstChild!;
    select(text, 0, text, 2);
    fireEvent.click(button()!);
    expect(onPick).toHaveBeenCalledWith({ messageId: 'm2', text: '另一' });
  });

  it('offers nothing across two messages, outside the list, or on the author name', () => {
    render(<Feed onPick={vi.fn()} />);
    select(screen.getByText('第二句。').firstChild!, 0, screen.getByText('另一则').firstChild!, 1);
    expect(button()).toBeNull();
    const outside = screen.getByText('列表外面').firstChild!;
    select(outside, 0, outside, 2);
    expect(button()).toBeNull();
    const author = screen.getByText('作者').firstChild!;
    select(author, 0, author, 2);
    expect(button()).toBeNull();
  });

  it('caps long selections by characters', () => {
    const out = Array.from(cleanExcerpt(`  ${'😀'.repeat(300)}\n`));
    expect(out).toHaveLength(EXCERPT_CHARS);
    expect(out.at(-1)).toBe('…');
    expect(cleanExcerpt(' 一\n\n二 ')).toBe('一 二');
  });
});
