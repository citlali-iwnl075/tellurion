import type { FileAccess, PhoneFile } from './files';
import type { PhoneLane, PhoneInboxAction } from '../../../../protocol/index';

export const PHONE_PORT = 43821;
export const PHONE_PATH = '/phone/v1';
export type WriteAccess = { deviceId: string; generation: number; allow: boolean };
export const inboxActions=['answer','dismiss','ackNote','readSummary'] as const satisfies readonly PhoneInboxAction[];
export const isInboxAction=(action:unknown):action is PhoneInboxAction=>inboxActions.some(a=>a===action);
export const phoneSections = ['tasks','submissions','memory','usage'] as const;
export type PhoneSection = typeof phoneSections[number];
export const isPhoneSection = (v:unknown): v is PhoneSection => phoneSections.some(s => s === v);
export type PhoneSectionItems = {
  tasks: { id:string; title:string; status:string; owner?:string; description?:string; waitingFor?:string[]; updatedAt:number };
  submissions: { id:string; title:string; partner:string; version:number; createdAt:number; summary:string; files:string[] };
  memory: { id:string; text:string; author?:string; updatedAt:number };
  usage: { partner:string; model?:string; inputTokens:number|null; outputTokens:number|null; period:'day'|'week' };
};
export type PhoneSectionPage<S extends PhoneSection = PhoneSection> = {
  [K in S]: { section:K; items:(PhoneSectionItems[K] & {clipped?:true})[]; next?:string }
}[S];

export function validSectionPage<S extends PhoneSection>(page:unknown, section:S): page is PhoneSectionPage<S> {
  const p = page as Partial<PhoneSectionPage> | null;
  if (!p || p.section !== section || !Array.isArray(p.items) || p.items.length > 30 ||
      (p.next !== undefined && (!validPage(p.next) || !p.items.length))) return false;
  const text = (v:unknown, n=128) => typeof v === 'string' && v.length <= n*2;
  const count = (v:unknown) => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
  const list = (v:unknown) => Array.isArray(v) && v.length <= 16 && v.every(s => text(s));
  return p.items.every(row => {
    if (!row || (row.clipped !== undefined && row.clipped !== true)) return false;
    const r = row as unknown as Record<string,unknown>;
    if (section==='usage') return text(r.partner) && (r.model===undefined || text(r.model)) &&
      (r.period==='day'||r.period==='week') && [r.inputTokens,r.outputTokens].every(n=>n===null || count(n));
    if (!text(r.id) || !r.id) return false;
    if (section==='memory') return text(r.text,256) && count(r.updatedAt) && (r.author===undefined || text(r.author));
    if (!text(r.title,256)) return false;
    if (section==='tasks') return text(r.status,32) && count(r.updatedAt) &&
      (r.owner===undefined || text(r.owner)) && (r.description===undefined || text(r.description,1600)) &&
      (r.waitingFor===undefined || list(r.waitingFor));
    return text(r.partner) && count(r.version) && count(r.createdAt) && text(r.summary,1600) &&
      list(r.files) && (r.files as string[]).every(s => !/[\\/]/.test(s));
  });
}
export const phoneScopes = ['upload','members','history','inbox',...inboxActions,...phoneSections] as const;
export type PhoneScope = typeof phoneScopes[number];
export type PhonePermission = { deviceId: string; generation: number; room: string; scope: PhoneScope };
export type PhoneAccess = (WriteAccess & { all:true }) | WriteAccess | FileAccess | (WriteAccess & { room: string; scope?: PhoneScope });
export type ListenerState = { enabled: false } | {
  enabled: true;
  address: string;
  pin: string;
  full?: string[];
  writers?: string[];
  permissions?: PhonePermission[];
  rooms?: { ref: string; name: string; canShareFiles?: boolean }[];
  fileShares?: { deviceId: string; generation: number; room: string; names: string[] }[];
  shared?: { deviceId: string; generation: number; room: string }[];
};
/** by: the partner in this room's member list who wrote it, whatever name the line was signed with. mark: brand of a writer no longer listed. */
export type PhoneLine = { author: string; text: string; time: number; own: boolean; by?: string; mark?: typeof phoneMarks[number] };
export const phoneMarks = ['anthropic','openai','google','deepseek','moonshot','dashscope','minimax','zhipu','openrouter'] as const;
export type TeamDisplay = PhoneMember & {
  avatar?: string;
  permission?: import('../memberPermission').Permission;
  model?: string;
  mark?: typeof phoneMarks[number];
  state?: 'idle'|'running'|'queued';
};
export type HistoryLine = PhoneLine & {
  key: string;
  clipped?: true;
  quote?: { author:string; text:string };
};
export type HistoryPage = { current: string; older?: string; lines: HistoryLine[] };
export const validPage = (v: unknown): v is string => typeof v === 'string' && /^[0-9a-f]{32}$/.test(v);
export type InboxItem = {
  id:string;
  kind:'question'|'notice'|'summary'|'proposal'|'unsupported';
  name?:string;
  body?:string;
  options?:string[];
  version?:string;
  canAnswer?:true;
  actions?:PhoneInboxAction[];
};
export type InboxDecision = { id:string; version:string; room:string; action:PhoneInboxAction; text:string };
export function acceptsDecision(item:InboxItem,action:PhoneInboxAction) {
  if (!item.version || !item.body) return false;
  switch (item.kind) {
    case 'question':return action==='dismiss' || (action==='answer' && !!item.canAnswer);
    case 'notice':return action==='ackNote';
    case 'summary':return action==='readSummary';
    default:return false;
  }
}
export type InboxView = {status:'ready'|'partial'|'unavailable'|'unshared';items:InboxItem[]};
export type PhoneRoom = {
  sections?: PhoneSection[];
  inbox?: InboxView;
  members?: TeamDisplay[];
  history?: HistoryPage;
  /** S485: the computer's draft box; absent when it cannot hold anything for this phone. */
  drafts?: import('./drafts').PhoneDraft[];
  summary?: { taskCount?: number; running?:number; approvals?:number };
  ref: string; shared: boolean; recent?: PhoneLine[]; fileCount?: number; files?: PhoneFile[]; chunked?: true; upload?: true };
export type PhonePost = {
  channelId: string | null;
  version: string;
  recipientIds: string[];
  upload?: import('../../../../protocol/index').PhoneUpload;
  text: string;
};
export type PhoneMember = { id: string; name: string };
export type PhonePartner = PhoneMember & {
  mark?: TeamDisplay['mark'];
  avatar?: string;
  balance?: { text: string; checkedAt: number };
  windows: { windowMinutes: number; usedPercent: number; resetsAt: number | null; fresh: boolean }[];
};
export type Progress = {
  partners?: PhonePartner[];
  /** voice: this computer can turn a recording into text right now (S406). */
  compose?: { createVersion: string; dispatchEnabled: boolean; voice?: true };
  /** S407: this computer can show its screen. Every start still has to be allowed on the computer. */
  screen?: true;
  teams: {
    name: string;
    tasks: { title: string; status: string }[];
    lanes?: PhoneLane[];
    room?: PhoneRoom;
    faces?: Pick<TeamDisplay,'id'|'avatar'|'mark'>[];
    chat?: { channelId: string; version: string; members: PhoneMember[] };
  }[];
  truncated: boolean;
};

export const AVATAR_BYTES = 96 * 1024;
export function validFacePng(data: Uint8Array) {
  if (data.length < 45 || data.length > AVATAR_BYTES) return false;
  const view = new DataView(data.buffer,data.byteOffset,data.byteLength);
  const edge = (n:number) => n >= 1 && n <= 256;
  return view.getUint32(0)===0x89504e47 && view.getUint32(4)===0x0d0a1a0a &&
    view.getUint32(8)===13 && view.getUint32(12)===0x49484452 && edge(view.getUint32(16)) && edge(view.getUint32(20));
}

export const validRoom = (ref: unknown): ref is string => typeof ref === 'string' && /^[a-f0-9]{24}$/.test(ref);

export function tailAddress(address: unknown): address is string {
  if (typeof address !== 'string' || !/^100\.\d{2,3}\.\d{1,3}\.\d{1,3}$/.test(address)) return false;
  const octets = address.split('.').map(Number);
  return octets.join('.') === address && octets[1] >= 64 && octets[1] <= 127
    && octets[2] <= 255 && octets[3] <= 255 && address !== '100.100.100.100';
}
