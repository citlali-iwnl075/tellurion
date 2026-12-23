// S485: the phone uses the computer's draft box. The computer holds the drafts and sends them once the
// partners are idle, so the phone can be put away meanwhile.
import { validRoom } from './wire';

export type DraftState = 'sending' | 'waits' | 'failed' | 'changed' | 'files' | 'storage';
/** group: this many drafts are already one message and can only go together. clipped: longer than the phone can edit; the computer keeps the whole text. */
export type PhoneDraft = { id: string; text: string; to: string[]; state?: DraftState; files?: number; clipped?: true; group?: number };
export type DraftAct =
  | { act: 'hold'; id: string; text: string; to: string[]; version: string }
  | { act: 'send' | 'remove'; id: string }
  | { act: 'edit'; id: string; text: string }
  | { act: 'move'; id: string; index: number };
export type DraftRequest = { direction: 'drafts'; room: string; act: DraftAct };
export const PHONE_DRAFTS = 20;
export const PHONE_DRAFT_TEXT = 600;

const states: readonly unknown[] = ['sending', 'waits', 'failed', 'changed', 'files', 'storage'];
const uuid = (v: unknown) => typeof v === 'string' && /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(v);
const partner = (v: unknown) => typeof v === 'string' && /^[A-Za-z0-9._:-]{1,128}$/.test(v);
const people = (v: unknown, max: number) => Array.isArray(v) && v.length > 0 && v.length <= max && v.every(partner) && new Set(v).size === v.length;
const written = (v: unknown) => typeof v === 'string' && !!v.trim() && new TextEncoder().encode(JSON.stringify(v)).length <= 768;

export function validDraftAct(input: unknown): input is DraftAct {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return false;
  const a = input as Record<string, unknown>;
  if (!uuid(a.id)) return false;
  const keys = Object.keys(a).sort().join(',');
  switch (a.act) {
    case 'hold': return keys === 'act,id,text,to,version' && written(a.text) && people(a.to, 12) && typeof a.version === 'string' && /^[0-9a-f]{64}$/.test(a.version);
    case 'send': case 'remove': return keys === 'act,id';
    case 'edit': return keys === 'act,id,text' && written(a.text);
    case 'move': return keys === 'act,id,index' && Number.isSafeInteger(a.index) && (a.index as number) >= 0 && (a.index as number) < PHONE_DRAFTS;
    default: return false;
  }
}

export function parseDrafts(input: unknown): DraftRequest {
  const q = input as DraftRequest | null;
  if (!q || typeof q !== 'object' || Object.keys(q).sort().join(',') !== 'act,direction,room' || q.direction !== 'drafts'
    || !validRoom(q.room) || !validDraftAct(q.act)) throw Error('INVALID');
  return q;
}

export const validDrafts = (list: unknown): list is PhoneDraft[] => Array.isArray(list) && list.length <= PHONE_DRAFTS
  && new Set(list.map((d) => d?.id)).size === list.length
  && list.every((d: PhoneDraft) => d && uuid(d.id) && typeof d.text === 'string' && d.text.length <= PHONE_DRAFT_TEXT && people(d.to, 64)
    && (d.state === undefined || states.includes(d.state)) && (d.clipped === undefined || d.clipped === true)
    && (d.group === undefined || (Number.isSafeInteger(d.group) && d.group > 1))
    && (d.files === undefined || (Number.isSafeInteger(d.files) && d.files > 0)));

/** What the page tells main: the drafts of every team that has some. */
export type DraftsPublished = Record<string, PhoneDraft[]>;
export type DraftAsk = { n: number; channelId: string; act: DraftAct; names: string[] };
export type DraftBoxBridge = {
  publish(all: DraftsPublished): unknown;
  onAsk(cb: (ask: DraftAsk) => void): () => void;
  answer(n: number, ok: boolean): unknown;
};
