// Draft sync rules (protocol/README.md) and the five cases from 龙娘's review of adde71a.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { setServiceBridge, useChannelHistory, type Result } from '@/lib/service';
import { resetDrafts, useServerDraft } from '@/lib/drafts';
import { MemoryService } from '@/mock/memoryService';
import type { Event } from '../../protocol/index';

let svc: MemoryService;

/** Hold calls to one service method until released. */
function hold<K extends 'saveDraft' | 'send'>(name: K) {
  const real = svc[name].bind(svc) as (...a: unknown[]) => Promise<Result<Event>>;
  const waiting: Array<() => void> = [];
  (svc as unknown as Record<string, unknown>)[name] = (...args: unknown[]) =>
    new Promise<Result<Event>>((resolve) => waiting.push(() => void real(...args).then(resolve)));
  return {
    get count() {
      return waiting.length;
    },
    releaseAll: () => waiting.splice(0).forEach((go) => go()),
    restore: () => ((svc as unknown as Record<string, unknown>)[name] = real),
  };
}

const mirror = (ch: string) => JSON.parse(localStorage.getItem(`tellurion.draft.ch-${ch}`) ?? 'null') as { text: string; base: number; dirty: boolean } | null;

beforeEach(() => {
  localStorage.clear();
  resetDrafts();
  svc = new MemoryService();
  setServiceBridge(svc);
});
afterEach(() => {
  cleanup();
  resetDrafts();
  setServiceBridge(undefined);
});

describe('drafts', () => {
  it('keeps each channel’s draft when switching away and back', async () => {
    const { result, rerender } = renderHook(({ ch }) => useServerDraft(ch), { initialProps: { ch: 'general' } });
    await waitFor(() => expect(result.current.savedRevision).toBe(0));
    act(() => result.current.setText('half a sentence'));
    rerender({ ch: 'lab' });
    await waitFor(() => expect(svc.drafts.get('general')?.text).toBe('half a sentence'));
    expect(result.current.text).toBe('');
    rerender({ ch: 'general' });
    expect(result.current.text).toBe('half a sentence');
    await waitFor(() => expect(result.current.savedRevision).toBe(1));
  });

  it('reload: the local copy shows at once, and unsaved text is saved when the service agrees on the base', async () => {
    localStorage.setItem('tellurion.draft.ch-general', JSON.stringify({ text: 'offline text', base: 0, dirty: true }));
    const { result } = renderHook(() => useServerDraft('general'));
    expect(result.current.text).toBe('offline text');
    await waitFor(() => expect(svc.drafts.get('general')?.text).toBe('offline text'));
    expect(mirror('general')).toEqual({ text: 'offline text', base: 1, dirty: false });
  });

  // Review case 2: a stale local copy must not overwrite a newer draft from the phone.
  it('stale local edits vs a newer draft from the phone: keeps both and lets you choose', async () => {
    svc.externalDraft('general', 'from phone v1'); // revision 1
    localStorage.setItem('tellurion.draft.ch-general', JSON.stringify({ text: 'old desktop text', base: 0, dirty: true }));
    const { result } = renderHook(() => useServerDraft('general'));
    await waitFor(() => expect(result.current.conflict).toBe('from phone v1'));
    expect(svc.drafts.get('general')).toEqual({ text: 'from phone v1', revision: 1 }); // untouched
    expect(result.current.text).toBe('old desktop text');
    await act(() => result.current.resolveConflict('theirs'));
    expect(result.current.text).toBe('from phone v1');
    expect(result.current.conflict).toBeNull();
    expect(svc.drafts.get('general')).toEqual({ text: 'from phone v1', revision: 1 });
  });

  it('typing while the phone saves: conflict; "keep mine" saves on top of the phone’s revision', async () => {
    const { result } = renderHook(() => useServerDraft('general'));
    await waitFor(() => expect(result.current.savedRevision).toBe(0));
    act(() => result.current.setText('mine'));
    svc.externalDraft('general', 'theirs');
    await act(() => result.current.flush());
    await waitFor(() => expect(result.current.conflict).toBe('theirs'));
    expect(svc.drafts.get('general')?.text).toBe('theirs');
    await act(() => result.current.resolveConflict('mine'));
    expect(svc.drafts.get('general')).toEqual({ text: 'mine', revision: 2 });
    expect(result.current.conflict).toBeNull();
  });

  it('a clean box follows edits made on another device', async () => {
    const { result } = renderHook(() => useServerDraft('general'));
    await waitFor(() => expect(result.current.savedRevision).toBe(0));
    act(() => svc.externalDraft('general', 'typed on phone'));
    await waitFor(() => expect(result.current.text).toBe('typed on phone'));
    expect(result.current.conflict).toBeNull();
  });

  // Review case 2b: saves are queued, so an older save can never land after a newer one.
  it('saves never overtake each other', async () => {
    const { result } = renderHook(() => useServerDraft('general'));
    await waitFor(() => expect(result.current.savedRevision).toBe(0));
    const gate = hold('saveDraft');
    act(() => result.current.setText('first'));
    const first = result.current.flush();
    await waitFor(() => expect(gate.count).toBe(1)); // 'first' is on its way
    act(() => result.current.setText('second'));
    const second = result.current.flush();
    await new Promise((r) => setTimeout(r, 50));
    expect(gate.count).toBe(1); // 'second' waits behind it instead of racing
    gate.releaseAll();
    await waitFor(() => expect(gate.count).toBe(1));
    gate.releaseAll();
    await act(async () => {
      await first;
      await second;
    });
    gate.restore();
    expect(svc.drafts.get('general')).toEqual({ text: 'second', revision: 2 });
    expect(result.current.savedRevision).toBe(2);
  });

  // Review case 1: a slow send can't wipe text typed afterwards, and an old instance can't wipe a new one.
  it('the box is read-only while sending; a late answer only clears what was sent', async () => {
    const draft = renderHook(() => useServerDraft('general'));
    const history = renderHook(() => useChannelHistory('general'));
    await waitFor(() => expect(draft.result.current.savedRevision).toBe(0));
    act(() => draft.result.current.setText('one'));
    const gate = hold('send');
    let sent!: Promise<Result<Event>>;
    act(() => {
      sent = draft.result.current.send('one', (id, text, rev) => history.result.current.send(text, rev, id));
    });
    expect(draft.result.current.sending).toBe(true);
    act(() => draft.result.current.setText('one two')); // ignored while sending
    expect(draft.result.current.text).toBe('one');
    await waitFor(() => expect(gate.count).toBe(1));
    gate.releaseAll();
    await act(async () => {
      expect((await sent).ok).toBe(true);
    });
    gate.restore();
    expect(draft.result.current.text).toBe('');
    expect(svc.drafts.get('general')?.text).toBe(''); // cleared by the service in the same write
    act(() => draft.result.current.setText('next thought'));
    // A second component on the same channel (switched back) sees the same state; unmounting the old one changes nothing.
    const again = renderHook(() => useServerDraft('general'));
    expect(again.result.current.text).toBe('next thought');
    draft.unmount();
    await waitFor(() => expect(svc.drafts.get('general')?.text).toBe('next thought'));
    expect(again.result.current.text).toBe('next thought');
  });

  // Review case 3: type, Enter at once, switch team; coming back the sent text must not reappear.
  it('send right after typing, then leaving at once: the sent text does not come back', async () => {
    const history = renderHook(() => useChannelHistory('general'));
    const { result, rerender } = renderHook(({ ch }) => useServerDraft(ch), { initialProps: { ch: 'general' } });
    await waitFor(() => expect(result.current.savedRevision).toBe(0));
    act(() => result.current.setText('quick one'));
    let sent!: Promise<Result<Event>>;
    act(() => {
      sent = result.current.send('quick one', (id, text, rev) => history.result.current.send(text, rev, id));
    });
    rerender({ ch: 'lab' }); // switched team before the 600 ms save
    await act(async () => {
      await sent;
    });
    rerender({ ch: 'general' });
    await waitFor(() => expect(svc.drafts.get('general')?.text).toBe(''));
    expect(result.current.text).toBe('');
    expect((await svc.messages('general', null, 10)).data.items.map((m) => m.text)).toEqual(['quick one']);
    expect(mirror('general')).toBeNull();
  });

  it('with @names in front the service keeps its draft, so we clear it with a normal save', async () => {
    const history = renderHook(() => useChannelHistory('general'));
    const { result } = renderHook(() => useServerDraft('general'));
    await waitFor(() => expect(result.current.savedRevision).toBe(0));
    act(() => result.current.setText('look'));
    await act(async () => {
      await result.current.send('@龙娘 look', (id, text, rev) => history.result.current.send(text, rev, id));
    });
    expect(result.current.text).toBe('');
    await waitFor(() => expect(svc.drafts.get('general')?.text).toBe(''));
  });

  // Review case 5: one logical write, one request id, even across retries.
  it('retrying a failed send reuses the request id, so the message is written once', async () => {
    const history = renderHook(() => useChannelHistory('general'));
    const { result } = renderHook(() => useServerDraft('general'));
    await waitFor(() => expect(result.current.savedRevision).toBe(0));
    act(() => result.current.setText('once'));
    const ids: string[] = [];
    let lose = true;
    const deliver = async (id: string, text: string, rev: number | null) => {
      ids.push(id);
      const res = await history.result.current.send(text, rev, id);
      if (lose) {
        lose = false;
        return { ok: false as const, code: 'NETWORK' }; // written, but the answer got lost
      }
      return res;
    };
    await act(async () => {
      expect((await result.current.send('@龙娘 once', deliver)).ok).toBe(false);
    });
    expect(result.current.sendFailed).toBe(true);
    expect(result.current.text).toBe('once');
    await act(async () => {
      expect((await result.current.send('@龙娘 once', deliver)).ok).toBe(true);
    });
    expect(new Set(ids).size).toBe(1);
    expect((await svc.messages('general', null, 10)).data.items.map((m) => m.text)).toEqual(['@龙娘 once']);
    expect(result.current.text).toBe('');
  });

  it('a save whose answer is lost is retried with the same request id', async () => {
    const { result } = renderHook(() => useServerDraft('general'));
    await waitFor(() => expect(result.current.savedRevision).toBe(0));
    const real = svc.saveDraft.bind(svc);
    let lose = true;
    svc.saveDraft = async (...a) => {
      const res = await real(...a);
      if (lose) {
        lose = false;
        return { ok: false, code: 'OFFLINE' };
      }
      return res;
    };
    act(() => result.current.setText('kept'));
    await act(() => result.current.flush());
    expect(new Set(svc.draftRequests).size).toBe(1);
    expect(svc.drafts.get('general')).toEqual({ text: 'kept', revision: 1 });
  });
});
