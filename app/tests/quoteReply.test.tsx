import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import type { Event } from '../../protocol/index';
import { setServiceBridge, useChannelHistory } from '@/lib/service';
import { MemoryService, QUOTE_SCREEN_CHARS } from '@/mock/memoryService';

let svc: MemoryService;

beforeEach(() => {
  localStorage.clear();
  svc = new MemoryService();
  setServiceBridge(svc);
});
afterEach(() => {
  cleanup();
  setServiceBridge(undefined);
});

function okEvent(r: Awaited<ReturnType<MemoryService['send']>>): Event {
  expect(r.ok).toBe(true);
  if (!r.ok) throw new Error('send failed');
  return r.data;
}

describe('quote replies through MemoryService', () => {
  it('attaches replyTo (id, seq, author, text) to the sent message, its event and later reads', async () => {
    const first = svc.external('general', '原本的讯息');
    const target = first.message!;
    const sent = okEvent(await svc.send('general', 'req-quote', '回覆你', null, null, `  ${target.id}  `));
    const quote = {
      id: target.id,
      channelSeq: target.channelSeq,
      authorId: target.authorId,
      authorName: target.authorName,
      text: '原本的讯息',
    };
    expect(sent.message!.replyTo).toEqual(quote);
    const page = await svc.messages('general', null, 50);
    expect(page.ok).toBe(true);
    if (!page.ok) return;
    expect(page.data.items.at(-1)!.replyTo).toEqual(quote);
  });

  it('rejects missing, cross-channel and text-less quotes with INVALID and writes nothing', async () => {
    const here = svc.external('general', '本频道');
    const other = svc.external('lab', '别的频道');
    const invalid = { ok: false, code: 'INVALID', status: 400 };

    expect(await svc.send('general', 'r-missing', '引用', null, null, 'no-such-id')).toEqual(invalid);
    expect(await svc.send('general', 'r-cross', '引用', null, null, other.message!.id)).toEqual(invalid);
    expect(await svc.send('general', 'r-blank-text', '   ', null, null, here.message!.id)).toEqual(invalid);
    expect(await svc.send('general', 'r-empty-text', '', null, null, here.message!.id)).toEqual(invalid);

    const page = await svc.messages('general', null, 50);
    expect(page.ok).toBe(true);
    if (!page.ok) return;
    expect(page.data.items.map((m) => m.text)).toEqual(['本频道']);
  });

  it('screens the quote at 200 characters, treats a blank reference as plain, and keeps plain messages plain', async () => {
    const long = '长'.repeat(QUOTE_SCREEN_CHARS + 5);
    const first = svc.external('general', long);
    const plain = okEvent(await svc.send('general', 'r-plain', '没有引用', null));
    expect(plain.message!.replyTo).toBeUndefined();
    const blankRef = okEvent(await svc.send('general', 'r-blank-ref', '空白引用', null, null, '   '));
    expect(blankRef.message!.replyTo).toBeUndefined();
    const quoted = okEvent(await svc.send('general', 'r-quote', '回覆长文', null, null, first.message!.id));
    expect(quoted.message!.replyTo!.text).toBe('长'.repeat(QUOTE_SCREEN_CHARS) + '…');

    const page = await svc.messages('general', null, 50);
    expect(page.ok).toBe(true);
    if (!page.ok) return;
    expect(page.data.items.map((m) => Boolean(m.replyTo))).toEqual([false, false, false, true]);
  });

  it('returns the same event on a retry with the same requestId', async () => {
    const first = svc.external('general', '原本');
    const a = okEvent(await svc.send('general', 'r-retry', '回覆', null, null, first.message!.id));
    const b = okEvent(await svc.send('general', 'r-retry', '回覆', null, null, first.message!.id));
    expect(b).toEqual(a);
    const page = await svc.messages('general', null, 50);
    expect(page.ok && page.data.items).toHaveLength(2);
  });
});

describe('useChannelHistory send with replyToId', () => {
  it('passes replyToId through and shows the quote on the sent message', async () => {
    const first = svc.external('general', '原本');
    const { result } = renderHook(() => useChannelHistory('general'));
    await waitFor(() => expect(result.current.loading).toBe(false));
    await act(async () => {
      await result.current.send('回覆', null, undefined, null, first.message!.id);
    });
    const last = result.current.messages.at(-1)!;
    expect(last.text).toBe('回覆');
    expect(last.replyTo).toEqual({
      id: first.message!.id,
      channelSeq: first.message!.channelSeq,
      authorId: first.message!.authorId,
      authorName: first.message!.authorName,
      text: '原本',
    });
  });
});
