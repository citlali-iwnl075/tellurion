// T4: useDraft 每个对话各自存草稿：A 打字 → 换 B 是空的 → 换回 A 还在；清掉后 localStorage 没有这个键。
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { useDraft } from '@/lib/useDraft';

function Composer({ conversationId }: { conversationId: string }) {
  const [text, setText, clear] = useDraft(conversationId);
  return (
    <div>
      <textarea aria-label="输入框" value={text} onChange={(e) => setText(e.target.value)} />
      <button type="button" onClick={clear}>
        清掉
      </button>
    </div>
  );
}

describe('useDraft', () => {
  beforeEach(() => {
    localStorage.clear();
  });
  afterEach(() => {
    cleanup();
    localStorage.clear();
  });

  it('在 A 对话打字 → 换到 B 对话是空的 → 换回 A 字还在；清掉以后 localStorage 里没有这个键', () => {
    const view = render(<Composer conversationId="conv-a" />);
    const input = () => screen.getByLabelText('输入框') as HTMLTextAreaElement;
    const keyA = 'tellurion.draft.conv-a';
    const keyB = 'tellurion.draft.conv-b';

    // 在 A 对话打字：画面与 localStorage 都存起来。
    fireEvent.change(input(), { target: { value: '写给 A 对话的半句话' } });
    expect(input().value).toBe('写给 A 对话的半句话');
    expect(localStorage.getItem(keyA)).toBe('写给 A 对话的半句话');
    expect(localStorage.getItem(keyB)).toBeNull();

    // 换到 B 对话：输入框是空的，A 的草稿还在。
    view.rerender(<Composer conversationId="conv-b" />);
    expect(input().value).toBe('');
    expect(localStorage.getItem(keyA)).toBe('写给 A 对话的半句话');

    // 换回 A 对话：字还在。
    view.rerender(<Composer conversationId="conv-a" />);
    expect(input().value).toBe('写给 A 对话的半句话');
    expect(localStorage.getItem(keyA)).toBe('写给 A 对话的半句话');

    // 清掉以后：输入框空的，localStorage 里也没有这个键。
    fireEvent.click(screen.getByText('清掉'));
    expect(input().value).toBe('');
    expect(localStorage.getItem(keyA)).toBeNull();
    expect(localStorage.getItem(keyB)).toBeNull();
  });

  it('两个对话的草稿互不影响', () => {
    const view = render(<Composer conversationId="conv-a" />);
    const input = () => screen.getByLabelText('输入框') as HTMLTextAreaElement;

    fireEvent.change(input(), { target: { value: 'A 的草稿' } });
    view.rerender(<Composer conversationId="conv-b" />);
    fireEvent.change(input(), { target: { value: 'B 的草稿' } });
    expect(localStorage.getItem('tellurion.draft.conv-a')).toBe('A 的草稿');
    expect(localStorage.getItem('tellurion.draft.conv-b')).toBe('B 的草稿');

    view.rerender(<Composer conversationId="conv-a" />);
    expect(input().value).toBe('A 的草稿');
    view.rerender(<Composer conversationId="conv-b" />);
    expect(input().value).toBe('B 的草稿');
  });
});
