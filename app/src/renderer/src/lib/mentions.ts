// S117: typing "@" in a team-room composer opens the member picker (old ChatFeed behaviour).
// Pure helpers so the caret math can be unit-tested without React.

export interface MentionQuery {
  /** Index of the "@" that opened the picker. */
  start: number;
  /** Caret position (end of the typed query). */
  end: number;
  /** What the user typed after "@" (may be empty). */
  query: string;
}

/** The "@query" being typed right before the caret, or null when the caret is not in a mention. */
export function mentionQueryAt(text: string, caret: number): MentionQuery | null {
  if (caret < 0 || caret > text.length) return null;
  const before = text.slice(0, caret);
  // "@" (half- or full-width, S142) must start the line or follow a boundary so e-mail addresses and "@@" don't trigger it.
  const match = /(?:^|[\s(（[【,，])[@＠]([^\s@＠]{0,24})$/.exec(before);
  if (!match) return null;
  const query = match[1];
  return { start: caret - query.length - 1, end: caret, query };
}

/** Replace the "@query" with "@name " and report where the caret should go next. */
export function applyMention(text: string, mention: MentionQuery, name: string): { text: string; caret: number } {
  const inserted = `@${name} `;
  const next = text.slice(0, mention.start) + inserted + text.slice(mention.end);
  return { text: next, caret: mention.start + inserted.length };
}

/** Prefix picked @names once; names already typed at the front (from the @ picker) are not doubled. */
export function prefixMentions(body: string, names: string[]): string {
  if (names.length === 0) return body;
  let rest = body;
  let changed = true;
  while (changed) {
    changed = false;
    for (const name of names) {
      if (rest === name) {
        rest = '';
        changed = true;
        break;
      }
      if (rest.startsWith(`${name} `)) {
        rest = rest.slice(name.length + 1);
        changed = true;
        break;
      }
    }
  }
  return rest ? `${names.join(' ')} ${rest}` : names.join(' ');
}

/** One partner as the composer knows them: routing id plus the name shown in this team. */
export interface MentionMember {
  id: string;
  name: string;
}

/** Who a send goes to: the whole team, or the listed partner ids. */
export type MentionTarget = 'all' | string[];

/** A typed leading @ that can't be routed safely; sending must stop until the user fixes it. */
export type MentionProblem = { kind: 'unknown' | 'ambiguous'; token: string };

export interface LeadingMentions {
  /** Partner ids named by the leading @mentions, in the order they were typed. */
  mentioned: string[];
  /** The draft with the leading @mentions removed, trimmed. */
  body: string;
  /** The first unresolvable @, or null when every leading @ resolved. */
  problem: MentionProblem | null;
}

// A typed mention starts with half-width @ or full-width ＠ (S142).
const MENTION_MARK = /^[@＠]/;
/** What may follow a full name: end, whitespace or punctuation (half- and full-width). */
const NAME_END = /^(?:$|[\s,，、:：;；.。!！?？])/;
/** What may separate two typed mentions before the body starts. */
const MENTION_GAP = /^[\s,，、:：;；]+/;

/**
 * S142 (#4): reads leading "@name" / "＠name" mentions off a draft, longest complete name first
 * and case-insensitively (so "@Codex CLI" wins over "Codex"; "@Codex2" does not match "Codex").
 * A leading @ that names nobody, or a name several members share, comes back as a problem
 * rather than being dropped — the caller never quietly falls back to sending to everyone.
 * Mentions later in the text (after the first word) stay untouched.
 */
export function parseLeadingMentions(input: string, members: ReadonlyArray<MentionMember>): LeadingMentions {
  const named = members.filter((m) => m.name.trim().length > 0);
  const byLength = [...named].sort((a, b) => b.name.length - a.name.length);
  const mentioned: string[] = [];
  let rest = input.trimStart();
  while (MENTION_MARK.test(rest)) {
    const after = rest.slice(1);
    const lower = after.toLowerCase();
    const hit = byLength.find((m) => {
      const name = m.name.toLowerCase();
      return lower.startsWith(name) && NAME_END.test(after.slice(name.length));
    });
    if (!hit) {
      return { mentioned, body: rest.trim(), problem: { kind: 'unknown', token: rest.split(/\s/, 1)[0] ?? rest } };
    }
    const sameName = named.filter((m) => m.name.toLowerCase() === hit.name.toLowerCase());
    if (sameName.length > 1) {
      return { mentioned, body: rest.trim(), problem: { kind: 'ambiguous', token: `@${hit.name}` } };
    }
    if (!mentioned.includes(hit.id)) mentioned.push(hit.id);
    rest = after.slice(hit.name.length).replace(MENTION_GAP, '');
  }
  return { mentioned, body: rest.trim(), problem: null };
}

/** Same target set (order doesn't matter; "all" only equals "all"). */
export function sameMentionTarget(a: MentionTarget, b: MentionTarget): boolean {
  if (a === 'all' || b === 'all') return a === b;
  if (a.length !== b.length) return false;
  const set = new Set(a);
  return b.every((id) => set.has(id));
}

/** Explicit picks win; otherwise leading @mentions; otherwise everyone. */
export function resolveMentionTarget(picked: string[], mentioned: string[]): MentionTarget {
  const ids = picked.length > 0 ? picked : mentioned;
  return ids.length > 0 ? ids : 'all';
}

/** Why a draft can't go out yet: nothing written, an unresolvable @, or @ vs「发给」disagreeing. */
export type MentionSendBlock = 'empty' | 'conflict' | MentionProblem['kind'];

export interface MentionSendPlan {
  /** What goes into the message text (the leading @mentions are cut out; the caller re-prefixes the final names). */
  body: string;
  /** Who it is for; picked partners win, otherwise the typed @names, otherwise everyone. */
  to: MentionTarget;
  /** Null when the draft can be sent; otherwise why it is held back. */
  blocked: MentionSendBlock | null;
  /** The offending @ token for unknown/ambiguous (includes the leading @ or ＠). */
  token?: string;
}

/**
 * S142 (#4): decides who a draft goes to, or why it can't be sent yet.
 * - an unresolved leading @ blocks the send (unknown name / several members with that name);
 * - picked「发给」partners and typed @names must agree when both are given;
 * - attached files alone count as a message.
 */
export function planSend(
  draft: string,
  picked: string[],
  members: ReadonlyArray<MentionMember>,
  hasAttachments = false,
): MentionSendPlan {
  const { mentioned, body, problem } = parseLeadingMentions(draft, members);
  const to = resolveMentionTarget(picked, mentioned);
  if (problem) return { body, to, blocked: problem.kind, token: problem.token };
  if (picked.length > 0 && mentioned.length > 0 && !sameMentionTarget(picked, mentioned)) {
    return { body, to, blocked: 'conflict' };
  }
  return { body, to, blocked: body || hasAttachments ? null : 'empty' };
}

// S142 (#4): which one-line notice explains why a leading @ blocks the send, plus the name to show.
export function mentionProblemLine(block: MentionSendBlock | null, token?: string): { key: 'team.mentionUnknown' | 'team.mentionAmbiguous' | 'team.mentionConflict'; name?: string } | null {
  // A bare "@" / "＠" (nothing typed after it yet) keeps the mark as the name so the line never says「没有叫  的伙伴」.
  const stripped = (token ?? '').replace(/^[@＠]/, '');
  const name = stripped.length > 0 ? stripped : (token ?? '');
  if (block === 'unknown') return { key: 'team.mentionUnknown', name };
  if (block === 'ambiguous') return { key: 'team.mentionAmbiguous', name };
  if (block === 'conflict') return { key: 'team.mentionConflict' };
  return null;
}
