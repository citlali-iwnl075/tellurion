// @vitest-environment node
import { describe, expect, it } from 'vitest';
import type { Collaboration, Message, SubmissionRow } from '../../protocol/index';
import {
  AWAY_MIN_MS,
  AWAY_SEEN_PREFIX,
  evaluateAway,
  pendingAskIds,
  readSeen,
  seenKey,
  writeSeen,
  type AwaySeen,
  type SeenStorage,
} from '../src/renderer/src/lib/awaySummary';

const MIN = 60 * 1000;
const T0 = 1_800_000_000_000;

type Collab = Pick<Collaboration, 'approvals' | 'questions' | 'submissions'>;

const msg = (over: Partial<Message> & { authorId: string; createdAt: number }): Message =>
  ({
    id: `m-${over.authorId}-${over.createdAt}-${Math.random().toString(36).slice(2, 6)}`,
    channelId: 'team-1',
    channelSeq: 1,
    authorName: '',
    text: 'hello',
    kind: 'text',
    ...over,
  }) as unknown as Message;

const submission = (over: Partial<SubmissionRow> & { id: string; createdAt: number }): SubmissionRow => ({
  name: over.id,
  version: 1,
  partnerId: 'claude',
  state: 'submitted',
  ...over,
});

const collab = (over: Partial<{ approvals: Array<{ id: string; partnerId?: string }>; questions: Array<{ id: string; partnerId?: string }>; submissions: SubmissionRow[] }> = {}): Collab =>
  ({
    approvals: over.approvals ?? [],
    questions: over.questions ?? [],
    submissions: over.submissions ?? [],
  }) as unknown as Collab;

function memStorage(): SeenStorage & { map: Map<string, string> } {
  const map = new Map<string, string>();
  return {
    map,
    getItem: (key) => (map.has(key) ? (map.get(key) as string) : null),
    setItem: (key, value) => {
      map.set(key, value);
    },
  };
}

describe('awaySummary: seen record storage', () => {
  it('writes one JSON record per team and reads it back', () => {
    const storage = memStorage();
    writeSeen(storage, 'team-a', { at: T0, asks: ['a:ap-1', 'q:q-1'] });
    expect(storage.map.has(`${AWAY_SEEN_PREFIX}team-a`)).toBe(true);
    expect(seenKey('team-a')).toBe('tellurion.teamSeen.team-a');
    expect(JSON.parse(storage.map.get(seenKey('team-a')) as string)).toEqual({
      v: 1,
      at: T0,
      asks: ['a:ap-1', 'q:q-1'],
    });
    expect(readSeen(storage, 'team-a')).toEqual({ at: T0, asks: ['a:ap-1', 'q:q-1'] });
  });

  it('keeps teams apart', () => {
    const storage = memStorage();
    writeSeen(storage, 'team-a', { at: T0, asks: [] });
    expect(readSeen(storage, 'team-b')).toBeNull();
    writeSeen(storage, 'team-b', { at: T0 + 5, asks: ['q:1'] });
    expect(readSeen(storage, 'team-a')?.at).toBe(T0);
    expect(readSeen(storage, 'team-b')).toEqual({ at: T0 + 5, asks: ['q:1'] });
  });

  it('accepts a bare timestamp stored by hand', () => {
    const storage = memStorage();
    storage.setItem(seenKey('team-a'), String(T0));
    expect(readSeen(storage, 'team-a')).toEqual({ at: T0, asks: [] });
  });

  it('treats corrupt or incomplete records as missing', () => {
    const storage = memStorage();
    for (const raw of ['not json', '{}', 'null', '[]', '"x"', '{"at":"123"}', '{"at":0}', '{"at":-5}', '{"at":null}', '-1', '0']) {
      storage.setItem(seenKey('team-a'), raw);
      expect(readSeen(storage, 'team-a'), raw).toBeNull();
    }
    storage.setItem(seenKey('team-a'), JSON.stringify({ at: T0 }));
    expect(readSeen(storage, 'team-a')).toEqual({ at: T0, asks: [] });
  });

  it('cleans the ask snapshot (strings only, de-duplicated)', () => {
    const storage = memStorage();
    storage.setItem(seenKey('team-a'), JSON.stringify({ at: T0, asks: ['a:1', 2, null, 'a:1', 'q:2'] }));
    expect(readSeen(storage, 'team-a')).toEqual({ at: T0, asks: ['a:1', 'q:2'] });
  });

  it('never throws when storage rejects or is absent', () => {
    const broken: SeenStorage = {
      getItem: () => {
        throw new Error('blocked');
      },
      setItem: () => {
        throw new Error('full');
      },
    };
    expect(readSeen(broken, 'team-a')).toBeNull();
    expect(() => writeSeen(broken, 'team-a', { at: T0, asks: [] })).not.toThrow();
    expect(readSeen(null, 'team-a')).toBeNull();
    expect(() => writeSeen(null, 'team-a', { at: T0, asks: [] })).not.toThrow();
    expect(readSeen(memStorage(), '')).toBeNull();
    expect(() => writeSeen(memStorage(), '', { at: T0, asks: [] })).not.toThrow();
  });
});

describe('awaySummary: pendingAskIds', () => {
  it('prefixes approvals and questions so the two kinds cannot collide, and de-duplicates', () => {
    const c = collab({
      approvals: [{ id: '1' }, { id: '2' }, { id: '1' }],
      questions: [{ id: '2' }, { id: '3' }],
    });
    expect(pendingAskIds(c)).toEqual(['a:1', 'a:2', 'q:2', 'q:3']);
  });

  it('is empty without collaboration data', () => {
    expect(pendingAskIds(null)).toEqual([]);
    expect(pendingAskIds(undefined)).toEqual([]);
    expect(pendingAskIds(collab())).toEqual([]);
  });
});

describe('awaySummary: evaluateAway decision rules', () => {
  const oldSeen: AwaySeen = { at: T0, asks: ['a:ap-1', 'q:q-1'] };
  const base = { nameFor: (id: string, fb?: string) => fb || id };

  it('first visit only records the baseline and never shows a card', () => {
    const result = evaluateAway({
      seen: null,
      now: T0,
      messages: [msg({ authorId: 'claude', createdAt: T0 })],
      hasOlder: false,
      collab: collab({ approvals: [{ id: 'ap-1' }], questions: [{ id: 'q-1' }] }),
    });
    expect(result.card).toBeNull();
    expect(result.next).toEqual({ at: T0, asks: ['a:ap-1', 'q:q-1'] });
  });

  it('a first visit without collab data records an empty ask snapshot', () => {
    const result = evaluateAway({ seen: null, now: T0, messages: [], hasOlder: false, collab: null });
    expect(result.card).toBeNull();
    expect(result.next).toEqual({ at: T0, asks: [] });
  });

  it('does not show a card when the gap is under 15 minutes, even with new messages', () => {
    const now = T0 + 14 * MIN + 59 * 1000;
    const result = evaluateAway({
      seen: oldSeen,
      now,
      messages: [msg({ authorId: 'claude', createdAt: T0 + MIN })],
      hasOlder: false,
      collab: collab(),
      ...base,
    });
    expect(result.card).toBeNull();
    expect(result.next.at).toBe(now);
  });

  it('a gap of exactly 15 minutes counts as away', () => {
    const now = T0 + AWAY_MIN_MS;
    const result = evaluateAway({
      seen: oldSeen,
      now,
      messages: [msg({ authorId: 'claude', createdAt: T0 + 1 })],
      hasOlder: false,
      collab: collab(),
      ...base,
    });
    expect(result.card).not.toBeNull();
    expect(result.card?.speakers).toEqual([{ id: 'claude', name: 'claude', count: 1, plus: false }]);
  });

  it('shows nothing when nothing new happened during the absence (baseline still refreshed)', () => {
    const result = evaluateAway({
      seen: oldSeen,
      now: T0 + 60 * MIN,
      messages: [msg({ authorId: 'claude', createdAt: T0 - 1 })],
      hasOlder: false,
      collab: collab({ approvals: [{ id: 'ap-1' }], questions: [{ id: 'q-1' }] }),
      ...base,
    });
    expect(result.card).toBeNull();
    expect(result.next).toEqual({ at: T0 + 60 * MIN, asks: ['a:ap-1', 'q:q-1'] });
  });

  it('treats a clock that moved backwards as no absence', () => {
    const result = evaluateAway({
      seen: oldSeen,
      now: T0 - 5 * MIN,
      messages: [msg({ authorId: 'claude', createdAt: T0 - MIN })],
      hasOlder: false,
      collab: collab(),
      ...base,
    });
    expect(result.card).toBeNull();
    expect(result.next.at).toBe(T0 - 5 * MIN);
  });

  it('consumes the absence: next.at is always now, even when a card is shown', () => {
    const now = T0 + 30 * MIN;
    const result = evaluateAway({
      seen: oldSeen,
      now,
      messages: [msg({ authorId: 'claude', createdAt: T0 + MIN })],
      hasOlder: false,
      collab: collab({ questions: [{ id: 'q-9' }] }),
      ...base,
    });
    expect(result.card).not.toBeNull();
    expect(result.next).toEqual({ at: now, asks: ['q:q-9'] });
  });

  it('message boundary is strict: createdAt === since does not count', () => {
    const result = evaluateAway({
      seen: oldSeen,
      now: T0 + 30 * MIN,
      messages: [msg({ authorId: 'claude', createdAt: T0 }), msg({ authorId: 'claude', createdAt: T0 + 1 })],
      hasOlder: false,
      collab: collab(),
      ...base,
    });
    expect(result.card?.messageCount).toBe(1);
  });

  it('excludes own messages, the system author, and summary/summary_request rounds', () => {
    const at = T0 + MIN;
    const result = evaluateAway({
      seen: oldSeen,
      now: T0 + 30 * MIN,
      messages: [
        msg({ authorId: 'owner', createdAt: at }),
        msg({ authorId: 'system', createdAt: at }),
        msg({ authorId: 'claude', createdAt: at, kind: 'summary' }),
        msg({ authorId: 'claude', createdAt: at, kind: 'summary_request' }),
        msg({ authorId: 'claude', createdAt: at, kind: 'text' }),
      ],
      hasOlder: false,
      collab: collab(),
      ...base,
    });
    expect(result.card).not.toBeNull();
    expect(result.card?.messageCount).toBe(1);
    expect(result.card?.speakers).toEqual([{ id: 'claude', name: 'claude', count: 1, plus: false }]);
  });

  it('only summary/own messages during the absence are not "something new"', () => {
    const at = T0 + MIN;
    const result = evaluateAway({
      seen: oldSeen,
      now: T0 + 30 * MIN,
      messages: [msg({ authorId: 'owner', createdAt: at }), msg({ authorId: 'claude', createdAt: at, kind: 'summary' })],
      hasOlder: false,
      collab: collab(),
      ...base,
    });
    expect(result.card).toBeNull();
  });

  it('groups by author, sorts by count then name, lists up to 3 and folds the rest', () => {
    const at = T0 + MIN;
    const messages = [
      ...Array.from({ length: 4 }, () => msg({ authorId: 'claude', authorName: 'Claude', createdAt: at })),
      ...Array.from({ length: 3 }, () => msg({ authorId: 'codex', authorName: 'Codex', createdAt: at })),
      ...Array.from({ length: 2 }, () => msg({ authorId: 'gemini', authorName: 'Gemini', createdAt: at })),
      msg({ authorId: 'deepseek', authorName: 'DeepSeek', createdAt: at }),
    ];
    const result = evaluateAway({
      seen: oldSeen,
      now: T0 + 30 * MIN,
      messages,
      hasOlder: false,
      collab: collab(),
      nameFor: (id, fb) => (id === 'claude' ? '小克' : fb || ''),
    });
    expect(result.card?.messageCount).toBe(10);
    expect(result.card?.speakers).toEqual([
      { id: 'claude', name: '小克', count: 4, plus: false },
      { id: 'codex', name: 'Codex', count: 3, plus: false },
      { id: 'gemini', name: 'Gemini', count: 2, plus: false },
    ]);
    expect(result.card?.extraSpeakers).toBe(1);
  });

  it('falls back from nameFor to authorName and then to the author id', () => {
    const at = T0 + MIN;
    const result = evaluateAway({
      seen: oldSeen,
      now: T0 + 30 * MIN,
      messages: [
        msg({ authorId: 'c', authorName: 'ignored', createdAt: at }),
        msg({ authorId: 'c', authorName: 'ignored', createdAt: at }),
        msg({ authorId: 'a', authorName: 'Alice', createdAt: at }),
        msg({ authorId: 'a', authorName: 'Alice', createdAt: at }),
        msg({ authorId: 'b', authorName: '', createdAt: at }),
      ],
      hasOlder: false,
      collab: collab(),
      nameFor: (id, fb) => (id === 'c' ? 'Carol' : id === 'b' ? '' : fb || ''),
    });
    expect(result.card?.speakers.map((s) => `${s.name}:${s.count}`)).toEqual(['Alice:2', 'Carol:2', 'b:1']);
  });

  it('breaks equal counts by display name', () => {
    const at = T0 + MIN;
    const result = evaluateAway({
      seen: oldSeen,
      now: T0 + 30 * MIN,
      messages: [msg({ authorId: 'z', createdAt: at }), msg({ authorId: 'a', createdAt: at })],
      hasOlder: false,
      collab: collab(),
      nameFor: (id) => (id === 'z' ? 'Alpha' : 'Beta'),
    });
    expect(result.card?.speakers.map((s) => s.name)).toEqual(['Alpha', 'Beta']);
    expect(result.card?.speakers.map((s) => s.id)).toEqual(['z', 'a']);
  });

  it('adds "+" to the top speaker when the loaded page is truncated and entirely newer than last-seen', () => {
    const messages = [
      ...Array.from({ length: 30 }, () => msg({ authorId: 'claude', authorName: 'Claude', createdAt: T0 + 10 })),
      ...Array.from({ length: 20 }, () => msg({ authorId: 'codex', authorName: 'Codex', createdAt: T0 + 10 })),
    ];
    const result = evaluateAway({
      seen: oldSeen,
      now: T0 + 30 * MIN,
      messages,
      hasOlder: true,
      collab: collab(),
      ...base,
    });
    expect(result.card?.messageCount).toBe(50);
    expect(result.card?.speakers).toEqual([
      { id: 'claude', name: 'Claude', count: 30, plus: true },
      { id: 'codex', name: 'Codex', count: 20, plus: false },
    ]);
  });

  it('marks tied top speakers with "+" too when the page is truncated', () => {
    const messages = [
      ...Array.from({ length: 25 }, () => msg({ authorId: 'claude', createdAt: T0 + 10 })),
      ...Array.from({ length: 25 }, () => msg({ authorId: 'codex', createdAt: T0 + 10 })),
    ];
    const result = evaluateAway({
      seen: oldSeen,
      now: T0 + 30 * MIN,
      messages,
      hasOlder: true,
      collab: collab(),
      ...base,
    });
    expect(result.card?.speakers.map((s) => s.plus)).toEqual([true, true]);
  });

  it('does not add "+" when an older loaded message predates last-seen', () => {
    const messages = [
      ...Array.from({ length: 49 }, () => msg({ authorId: 'claude', createdAt: T0 + 10 })),
      msg({ authorId: 'codex', createdAt: T0 - 5 }),
    ];
    const result = evaluateAway({
      seen: oldSeen,
      now: T0 + 30 * MIN,
      messages,
      hasOlder: true,
      collab: collab(),
      ...base,
    });
    expect(result.card?.speakers.every((s) => s.plus === false)).toBe(true);
  });

  it('does not add "+" when the whole history is loaded (nothing older exists)', () => {
    const messages = Array.from({ length: 12 }, () => msg({ authorId: 'claude', createdAt: T0 + 10 }));
    const result = evaluateAway({
      seen: oldSeen,
      now: T0 + 30 * MIN,
      messages,
      hasOlder: false,
      collab: collab(),
      ...base,
    });
    expect(result.card?.speakers).toEqual([{ id: 'claude', name: 'claude', count: 12, plus: false }]);
  });

  it('does not add "+" to an empty welcome (no loaded messages)', () => {
    const result = evaluateAway({
      seen: oldSeen,
      now: T0 + 30 * MIN,
      messages: [],
      hasOlder: true,
      collab: collab({ questions: [{ id: 'q-new' }] }),
      ...base,
    });
    expect(result.card?.speakers).toEqual([]);
    expect(result.card?.asks).toBe(1);
  });

  it('counts only pending submissions that arrived during the absence', () => {
    const collabData = collab({
      submissions: [
        submission({ id: 's-new', createdAt: T0 + 10, state: 'submitted' }),
        submission({ id: 's-legacy-null', createdAt: T0 + 20, state: null }),
        submission({ id: 's-old', createdAt: T0 - 10 }),
        submission({ id: 's-accepted', createdAt: T0 + 30, state: 'accepted' }),
        submission({ id: 's-returned', createdAt: T0 + 40, state: 'returned' }),
        submission({ id: 's-boundary', createdAt: T0 }),
      ],
    });
    const result = evaluateAway({
      seen: oldSeen,
      now: T0 + 30 * MIN,
      messages: [],
      hasOlder: false,
      collab: collabData,
      ...base,
    });
    expect(result.card).not.toBeNull();
    expect(result.card?.submissions).toBe(2);
    expect(result.card?.messageCount).toBe(0);
    expect(result.card?.speakers).toEqual([]);
  });

  it('counts only approvals/questions whose ids were not pending when the user left', () => {
    const result = evaluateAway({
      seen: oldSeen,
      now: T0 + 30 * MIN,
      messages: [],
      hasOlder: false,
      collab: collab({
        approvals: [{ id: 'ap-1' }, { id: 'ap-new' }],
        questions: [{ id: 'q-1' }, { id: 'q-new' }],
      }),
      ...base,
    });
    expect(result.card?.asks).toBe(2);
    expect(result.next.asks).toEqual(['a:ap-1', 'a:ap-new', 'q:q-1', 'q:q-new']);
  });

  it('an old pending ask alone is not "something new"', () => {
    const result = evaluateAway({
      seen: oldSeen,
      now: T0 + 30 * MIN,
      messages: [],
      hasOlder: false,
      collab: collab({ approvals: [{ id: 'ap-1' }], questions: [{ id: 'q-1' }] }),
      ...base,
    });
    expect(result.card).toBeNull();
  });

  it('keeps the old ask snapshot when collaboration data is unavailable', () => {
    const result = evaluateAway({
      seen: oldSeen,
      now: T0 + 30 * MIN,
      messages: [msg({ authorId: 'claude', createdAt: T0 + MIN })],
      hasOlder: false,
      collab: null,
      ...base,
    });
    expect(result.card).not.toBeNull();
    expect(result.card?.submissions).toBe(0);
    expect(result.card?.asks).toBe(0);
    expect(result.next).toEqual({ at: T0 + 30 * MIN, asks: ['a:ap-1', 'q:q-1'] });
  });

  it('a single new submission alone triggers the card', () => {
    const result = evaluateAway({
      seen: oldSeen,
      now: T0 + 30 * MIN,
      messages: [],
      hasOlder: false,
      collab: collab({ submissions: [submission({ id: 's-1', createdAt: T0 + 1 })] }),
      ...base,
    });
    expect(result.card).toEqual({ speakers: [], extraSpeakers: 0, messageCount: 0, submissions: 1, asks: 0 });
  });

  it('a single new question alone triggers the card', () => {
    const result = evaluateAway({
      seen: oldSeen,
      now: T0 + 30 * MIN,
      messages: [],
      hasOlder: false,
      collab: collab({ questions: [{ id: 'q-new' }] }),
      ...base,
    });
    expect(result.card).toEqual({ speakers: [], extraSpeakers: 0, messageCount: 0, submissions: 0, asks: 1 });
  });
});

it('keeps imported history out of new activity counts even when old timestamps are recent', () => {
  const seen = { at: T0, asks: [] };
  const old = msg({ authorId: 'codex', authorName: '旧人', createdAt: T0 + 1, imported: true });
  const args = { seen, now: T0 + AWAY_MIN_MS + 1, messages: [old], hasOlder: false, collab: null };
  expect(evaluateAway(args).card).toBeNull();
  const live = msg({ authorId:'codex', authorName:'现任', createdAt:T0+2 });
  const result = evaluateAway({ ...args, messages:[old,live] });
  expect(result.card?.messageCount).toBe(1);
  expect(result.card?.speakers[0].name).toBe('现任');
});
