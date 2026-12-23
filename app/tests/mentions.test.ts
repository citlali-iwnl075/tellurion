// S117: pure caret helpers behind the composer's @ member picker and the @name prefix de-doubling.
// S142 (#4): pure typed-leading-@ resolution (parseLeadingMentions / planSend) and full-width ＠.
import { describe, expect, it } from 'vitest';
import {
  applyMention,
  mentionQueryAt,
  parseLeadingMentions,
  planSend,
  prefixMentions,
  resolveMentionTarget,
  sameMentionTarget,
  type MentionMember,
} from '@/lib/mentions';

describe('mentionQueryAt', () => {
  it('opens at a bare @ and with a partial name, using the caret position', () => {
    expect(mentionQueryAt('@', 1)).toEqual({ start: 0, end: 1, query: '' });
    expect(mentionQueryAt('hello @小', 8)).toEqual({ start: 6, end: 8, query: '小' });
    expect(mentionQueryAt('@小克 看这里', 2)).toEqual({ start: 0, end: 2, query: '小' });
  });

  it('stays closed once the mention is finished (space after it) or the caret is elsewhere', () => {
    expect(mentionQueryAt('@小克 看这里', 8)).toBeNull();
    expect(mentionQueryAt('hi @小克', 2)).toBeNull();
    expect(mentionQueryAt('no mention here', 5)).toBeNull();
  });

  it('ignores e-mail addresses, doubled @@ and out-of-range carets', () => {
    expect(mentionQueryAt('a@b', 3)).toBeNull();
    expect(mentionQueryAt('@@', 2)).toBeNull();
    expect(mentionQueryAt('@x', -1)).toBeNull();
    expect(mentionQueryAt('@x', 9)).toBeNull();
  });

  it('allows a mention after a space or an opening bracket / Chinese comma', () => {
    expect(mentionQueryAt('请 (@龙', 5)).toEqual({ start: 3, end: 5, query: '龙' });
    expect(mentionQueryAt('问一下，@am', 7)).toEqual({ start: 4, end: 7, query: 'am' });
  });
});

describe('applyMention', () => {
  it('replaces the typed @query with @name and a trailing space, moving the caret after it', () => {
    const m = mentionQueryAt('hi @克', 5)!;
    expect(applyMention('hi @克', m, '小克')).toEqual({ text: 'hi @小克 ', caret: 7 });
    const start = mentionQueryAt('@', 1)!;
    expect(applyMention('@', start, '哈基米')).toEqual({ text: '@哈基米 ', caret: 5 });
  });

  it('keeps the text after the caret untouched', () => {
    const text = '问 @龙一下';
    const m = mentionQueryAt(text, 4)!;
    expect(applyMention(text, m, '龙娘')).toEqual({ text: '问 @龙娘 一下', caret: 6 });
  });
});

describe('prefixMentions', () => {
  it('does nothing when no partner is picked', () => {
    expect(prefixMentions('看这里', [])).toBe('看这里');
  });

  it('prefixes picked names once and keeps the typed body', () => {
    expect(prefixMentions('看这里', ['@小克'])).toBe('@小克 看这里');
    expect(prefixMentions('看这里', ['@小克', '@龙娘'])).toBe('@小克 @龙娘 看这里');
  });

  it('does not double a name that came from the @ picker (in any order)', () => {
    expect(prefixMentions('@小克 看这里', ['@小克'])).toBe('@小克 看这里');
    expect(prefixMentions('@龙娘 看这里', ['@小克', '@龙娘'])).toBe('@小克 @龙娘 看这里');
    expect(prefixMentions('@龙娘 @小克 看这里', ['@小克', '@龙娘'])).toBe('@小克 @龙娘 看这里');
    expect(prefixMentions('@小克', ['@小克'])).toBe('@小克');
  });

  it('leaves genuinely different leading text alone', () => {
    expect(prefixMentions('@小克多 看这里', ['@小克'])).toBe('@小克 @小克多 看这里');
  });
});

// S142 (#4): the composer lets people type "@name" (half- or full-width ＠) at the front of a draft
// to pick recipients. These cover the resolution and the "don't send yet" rules the composer uses.
const members: MentionMember[] = [
  { id: 'claude', name: '小克' },
  { id: 'codex', name: '龙娘' },
  { id: 'gemini', name: 'Kimi' },
];

describe('mentionQueryAt with full-width ＠ (S142)', () => {
  it('opens the picker for ＠ just like @', () => {
    expect(mentionQueryAt('＠', 1)).toEqual({ start: 0, end: 1, query: '' });
    expect(mentionQueryAt('hello ＠小', 8)).toEqual({ start: 6, end: 8, query: '小' });
    expect(mentionQueryAt('请 (＠龙', 5)).toEqual({ start: 3, end: 5, query: '龙' });
    expect(mentionQueryAt('问一下，＠am', 7)).toEqual({ start: 4, end: 7, query: 'am' });
  });

  it('still ignores e-mail addresses, doubled marks and finished mentions', () => {
    expect(mentionQueryAt('a＠b', 3)).toBeNull();
    expect(mentionQueryAt('＠＠', 2)).toBeNull();
    expect(mentionQueryAt('@＠', 2)).toBeNull();
    expect(mentionQueryAt('＠小克 看这里', 8)).toBeNull();
  });
});

describe('parseLeadingMentions (S142)', () => {
  it('reads every leading @name (or ＠name) and keeps the rest as the body', () => {
    expect(parseLeadingMentions('@龙娘 @小克 先对一下接口', members)).toEqual({
      mentioned: ['codex', 'claude'],
      body: '先对一下接口',
      problem: null,
    });
    expect(parseLeadingMentions('＠龙娘 @小克 先对一下接口', members)).toEqual({
      mentioned: ['codex', 'claude'],
      body: '先对一下接口',
      problem: null,
    });
  });

  it('matches names case-insensitively and drops duplicates', () => {
    expect(parseLeadingMentions('  @kimi @KIMI look', members)).toEqual({
      mentioned: ['gemini'],
      body: 'look',
      problem: null,
    });
  });

  it('matches whole names with spaces, longest first', () => {
    const team: MentionMember[] = [
      { id: 'short', name: 'Codex' },
      { id: 'long', name: 'Codex CLI' },
    ];
    expect(parseLeadingMentions('@Codex CLI 先查', team)).toMatchObject({ mentioned: ['long'], body: '先查' });
    expect(parseLeadingMentions('@Codex 先查', team)).toMatchObject({ mentioned: ['short'], body: '先查' });
    // "Codex" must not swallow the start of "CodexBot".
    expect(parseLeadingMentions('@CodexBot hi', team).problem).toEqual({ kind: 'unknown', token: '@CodexBot' });
    // Longer names win even when the shorter name comes first in the member list.
    const reversed: MentionMember[] = [
      { id: 'long', name: '小克二号' },
      { id: 'short', name: '小克' },
    ];
    expect(parseLeadingMentions('@小克二号 来', reversed)).toMatchObject({ mentioned: ['long'], body: '来' });
  });

  it('accepts punctuation right after the name (half- and full-width)', () => {
    expect(parseLeadingMentions('＠龙娘，先估时间', members)).toMatchObject({ mentioned: ['codex'], body: '先估时间' });
    expect(parseLeadingMentions('@小克:看一下', members)).toMatchObject({ mentioned: ['claude'], body: '看一下' });
    expect(parseLeadingMentions('@小克、@龙娘 看这里', members)).toMatchObject({
      mentioned: ['claude', 'codex'],
      body: '看这里',
    });
    expect(parseLeadingMentions('@小克, 看这里', members)).toMatchObject({ mentioned: ['claude'], body: '看这里' });
  });

  it('reports an @ that names nobody instead of dropping it', () => {
    expect(parseLeadingMentions('@小克 @someone 你好', members)).toEqual({
      mentioned: ['claude'],
      body: '@someone 你好',
      problem: { kind: 'unknown', token: '@someone' },
    });
    expect(parseLeadingMentions('＠没有这个人 你好', members).problem).toEqual({
      kind: 'unknown',
      token: '＠没有这个人',
    });
    // A partial name does not count as a match.
    expect(parseLeadingMentions('@小 你好', members).problem?.kind).toBe('unknown');
  });

  it('reports a name several members share (whether two or more)', () => {
    const two: MentionMember[] = [...members, { id: 'codex2', name: '龙娘' }];
    expect(parseLeadingMentions('@龙娘 hi', two).problem).toEqual({ kind: 'ambiguous', token: '@龙娘' });
    const three: MentionMember[] = [...two, { id: 'codex3', name: '龙娘' }];
    expect(parseLeadingMentions('＠龙娘 hi', three).problem).toEqual({ kind: 'ambiguous', token: '@龙娘' });
    // A different partner with another name still resolves.
    expect(parseLeadingMentions('@小克 hi', three)).toMatchObject({ mentioned: ['claude'], problem: null });
  });

  it('leaves mentions in the middle of the text alone', () => {
    expect(parseLeadingMentions('请 @小克 看一下', members)).toEqual({
      mentioned: [],
      body: '请 @小克 看一下',
      problem: null,
    });
    expect(parseLeadingMentions('plain text', members)).toEqual({ mentioned: [], body: 'plain text', problem: null });
  });
});

describe('resolveMentionTarget / sameMentionTarget (S142)', () => {
  it('prefers explicit picks, then mentions, then everyone', () => {
    expect(resolveMentionTarget(['claude'], ['codex'])).toEqual(['claude']);
    expect(resolveMentionTarget([], ['codex'])).toEqual(['codex']);
    expect(resolveMentionTarget([], [])).toBe('all');
  });

  it('compares audiences as sets', () => {
    expect(sameMentionTarget('all', 'all')).toBe(true);
    expect(sameMentionTarget('all', ['claude'])).toBe(false);
    expect(sameMentionTarget(['claude', 'codex'], ['codex', 'claude'])).toBe(true);
    expect(sameMentionTarget(['claude'], ['claude', 'codex'])).toBe(false);
  });
});

describe('planSend (S142)', () => {
  it('sends to everyone, the picked pills or the typed mentions', () => {
    expect(planSend('hi', [], members)).toEqual({ body: 'hi', to: 'all', blocked: null });
    expect(planSend('hi', ['claude'], members)).toEqual({ body: 'hi', to: ['claude'], blocked: null });
    expect(planSend('@龙娘 hi', [], members)).toEqual({ body: 'hi', to: ['codex'], blocked: null });
    expect(planSend('＠龙娘 hi', [], members)).toEqual({ body: 'hi', to: ['codex'], blocked: null });
    expect(planSend('@龙娘 hi', ['codex'], members)).toEqual({ body: 'hi', to: ['codex'], blocked: null });
    // Order of picked partners does not matter.
    expect(planSend('@龙娘 @小克 hi', ['claude', 'codex'], members)).toEqual({
      body: 'hi',
      to: ['claude', 'codex'],
      blocked: null,
    });
  });

  it('never falls back to everyone when the @ is unclear or disagrees with the pills', () => {
    expect(planSend('@nobody hi', [], members)).toMatchObject({ blocked: 'unknown', token: '@nobody' });
    expect(planSend('@nobody hi', ['claude'], members)).toMatchObject({ blocked: 'unknown', token: '@nobody' });
    expect(planSend('@龙娘 hi', ['claude'], members).blocked).toBe('conflict');
    expect(planSend('@小克 @龙娘 hi', ['claude'], members).blocked).toBe('conflict');
    expect(planSend('@龙娘  ', [], members).blocked).toBe('empty');
  });

  it('names the partner once when several typed mentions resolve to the same person', () => {
    expect(planSend('@龙娘 @龙娘 hi', [], members)).toEqual({ body: 'hi', to: ['codex'], blocked: null });
  });

  it('lets attached files go out on their own, but never past an unclear @', () => {
    expect(planSend('', [], members, true)).toEqual({ body: '', to: 'all', blocked: null });
    expect(planSend('@龙娘', [], members, true)).toEqual({ body: '', to: ['codex'], blocked: null });
    expect(planSend('', [], members, false).blocked).toBe('empty');
    expect(planSend('@nobody', [], members, true).blocked).toBe('unknown');
    expect(planSend('@龙娘', ['claude'], members, true).blocked).toBe('conflict');
  });
});
