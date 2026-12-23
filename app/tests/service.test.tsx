import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { setServiceBridge, useChannelHistory } from '@/lib/service';
import { MemoryService as FakeService } from '@/mock/memoryService';
import { pullOverride, pushOverride, useTeamOverrideSync } from '@/lib/teamOverrides';
import { resetPartnerSettings, resolvePartner } from '@/lib/partnerSettings';
import { PARTNERS } from '@/mock/data';


let svc: FakeService;

beforeEach(() => {
  localStorage.clear();
  resetPartnerSettings();
  svc = new FakeService();
  setServiceBridge(svc);
});
afterEach(() => {
  cleanup();
  setServiceBridge(undefined);
});

describe('useChannelHistory', () => {
  it('refreshes a corrected historical name when the open room receives an import event without new rows', async () => {
    const first = svc.external('general', '同一条消息');
    svc.store.set('general', [{ ...first.message!, imported: true, authorId: 'codex', authorName: 'Codex CLI' }]);
    const { result } = renderHook(() => useChannelHistory('general'));
    await waitFor(() => expect(result.current.messages[0]?.authorName).toBe('Codex CLI'));
    const old = result.current.messages[0]!;
    const corrected = { ...old, authorName: '旧搭档' };
    svc.store.set('general', [corrected]);
    act(() => {
      const event = { ...first, id: 'import', seq: ++svc.seq, kind: 'historyImported' as const, message: null };
      svc.eventListeners.forEach(fn => fn(event));
    });
    await waitFor(() => expect(result.current.messages).toEqual([corrected]));
  });

  it('loads the newest page first, then every older message when scrolling up', async () => {
    for (let i = 1; i <= 120; i++) svc.external('general', `#${i}`);
    const { result } = renderHook(() => useChannelHistory('general'));
    await waitFor(() => expect(result.current.messages).toHaveLength(50));
    expect(result.current.messages[0]!.text).toBe('#71');
    expect(result.current.hasOlder).toBe(true);
    await act(() => result.current.loadOlder());
    await act(() => result.current.loadOlder());
    const texts = result.current.messages.map((m) => m.text);
    expect(texts).toHaveLength(120);
    expect(new Set(texts).size).toBe(120);
    expect(texts[0]).toBe('#1');
    expect(result.current.hasOlder).toBe(false);
  });

  it('shows messages sent from another device, once, in this channel only', async () => {
    svc.external('general', 'hello');
    const { result } = renderHook(() => useChannelHistory('general'));
    await waitFor(() => expect(result.current.messages).toHaveLength(1));
    act(() => {
      svc.external('general', 'from phone');
      svc.external('lab', 'other channel');
    });
    expect(result.current.messages.map((m) => m.text)).toEqual(['hello', 'from phone']);
  });

  it('subscribes from the health seq read before the snapshot', async () => {
    svc.external('general', 'a');
    svc.external('general', 'b');
    renderHook(() => useChannelHistory('general'));
    await waitFor(() => expect(svc.subscribedAfter).toBe(2));
  });

  it('a sent message appears once even though its event also arrives', async () => {
    const { result } = renderHook(() => useChannelHistory('general'));
    await waitFor(() => expect(result.current.loading).toBe(false));
    await act(async () => {
      await result.current.send('hi', null);
    });
    expect(result.current.messages.map((m) => m.text)).toEqual(['hi']);
  });
});

describe('team overrides through the service', () => {
  const claude = PARTNERS.find((p) => p.id === 'claude')!;

  it('writes to the service for this team only; defaults and other teams unchanged', async () => {
    await pushOverride('team-a', 'claude', { model: 'sonnet' });
    expect(svc.overrides.get('team-a/claude')).toMatchObject({ model: 'sonnet', effort: null, revision: 1 });
    expect(svc.overrides.has('team-b/claude')).toBe(false);
    expect(resolvePartner(claude, 'team-a').model).toBe('sonnet');
    expect(resolvePartner(claude, 'team-b').model).toBe(claude.model);
    expect(resolvePartner(claude).model).toBe(claude.model);
  });

  it('keeps both fields when changing one, and survives a conflict with another device', async () => {
    await pushOverride('team-a', 'claude', { model: 'sonnet' });
    svc.externalOverride('team-a', 'claude', 'haiku', 'low'); // phone wins the race
    await pushOverride('team-a', 'claude', { effort: 'max' });
    expect(svc.overrides.get('team-a/claude')).toMatchObject({ model: 'haiku', effort: 'max' });
    expect(resolvePartner(claude, 'team-a')).toMatchObject({ model: 'haiku', effort: 'max' });
  });

  it('picks up changes made on another device', async () => {
    renderHook(() => useTeamOverrideSync('team-a', ['claude']));
    await waitFor(() => expect(svc.subscribedAfter).not.toBeNull());
    act(() => {
      svc.externalOverride('team-a', 'claude', 'haiku', null);
    });
    await waitFor(() => expect(resolvePartner(claude, 'team-a').model).toBe('haiku'));
  });

  it('teams the service does not know stay local', async () => {
    expect(await pullOverride('local-only', 'claude')).toBe(false);
    await pushOverride('local-only', 'claude', { effort: 'low' });
    expect(resolvePartner(claude, 'local-only').effort).toBe('low');
  });
});
