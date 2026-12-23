import { isPermission } from '../../shared/memberPermission';
import { createHmac, randomBytes } from 'node:crypto';
import type { LocalClient } from '../../../../protocol/local.mjs';
import type { Message, PhoneDirectory } from '../../../../protocol/index';
import { phoneMarks, type HistoryLine, type HistoryPage, type TeamDisplay } from '../../shared/phone/wire';

type Reader = Pick<LocalClient,'request'>;
export const clip = (value: string, length: number) => {
  const chars = Array.from(value);
  return chars.length > length ? chars.slice(0, length - 1).join('') + '…' : value;
};

// Do not expose machine paths or common credential lines in excerpts. This is
// defense in depth: the user must explicitly choose a room even for plain text.
export function excerpt(text: string, limit: number) {
  return clip(text.split(/[\r\n\u2028\u2029]+/).map(line =>
    /[a-z]:[\\/]|\\\\|file:|(?:^|[\s("'`=：>,，])(?:~?\/|\.\.?[\\/])\S|(?:api[_ -]?key|password|authorization|access[_ -]?token|secret)\s*[:=]|(?:sk-|ghp_|Bearer )[a-z0-9_-]{8,}|---BEGIN [^-\r\n]*PRIVATE KEY/i.test(line)
      ? '…' : line).join('\n').trim(), limit);
}

const denied = (): never => { throw Error('DENIED'); };
type DirectoryTeam = PhoneDirectory['teams'][number];

export async function displayMembers(c: Reader, team: DirectoryTeam): Promise<TeamDisplay[]> {
  const live = await c.request(`/v1/channels/${team.channelId}/activities`).catch(()=>[]);
  return team.members.slice(0,64).map(({id,name}) => {
    const display = team.display?.find(p=>p.id===id);
    const model = display?.model;
    const permission = display?.permission;
    const mark = phoneMarks.find(p=>p===display?.provider);
    const a = live.find(l=>l.channelId===team.channelId && l.partnerId===id);
    const state = a && (a.runId || a.phase==='running' ? 'running' : a.queued>0 || a.phase==='queued' ? 'queued' : 'idle');
    // Never pass a private URL, model path, custom avatar or arbitrary provider name through.
    return { id, name:excerpt(name,80), ...(isPermission(permission) ? {permission} : {}), ...(state ? {state} : {}), ...(mark ? {mark} : {}),
      ...(model && /^[\p{L}\p{N}][\p{L}\p{N}._:+ -]{0,71}$/u.test(model) && excerpt(model,72)===model ? {model} : {}) };
  });
}

/** Who wrote a line, for its picture. Ids only of members this phone may already see; otherwise a known brand. */
export function writer(m: Pick<Message,'authorId'|'avatar'>, members?: readonly {id:string}[]): Pick<HistoryLine,'by'|'mark'> {
  if (!members || m.authorId==='owner') return {};
  if (members.some(p=>p.id===m.authorId)) return {by:m.authorId};
  const mark = phoneMarks.find(p=>p===m.avatar);
  return mark ? {mark} : {};
}

function allowed(m: Message, id:string) {
  return m.channelId===id && (!m.kind || m.kind==='text') && !m.attachments?.length && !m.crossTeam && !m.peer;
}

// Cursors belong to a single in-memory grant (device, generation, team incarnation).
// Losing or revoking it also invalidates every previously issued cursor and row key.
export function roomHistory() {
  const key = randomBytes(32);
  const tag = (value:string)=>createHmac('sha256',key).update(value).digest('hex').slice(0,32);
  const pages = new Map<string,number>();
  function remember(before:number) {
    const token = tag('page:'+before);
    pages.delete(token);
    pages.set(token,before);
    if (pages.size>256) pages.delete(pages.keys().next().value!);
    return token;
  }
  return async (c:Reader, channel:string, active:()=>boolean, cursor?:string, members?:readonly {id:string}[]):Promise<HistoryPage> => {
    const before = cursor && pages.get(cursor);
    if ((cursor && !before) || !active()) return denied();
    const page = await c.request(`/v1/channels/${channel}/messages?limit=30${before ? '&before='+before : ''}`);
    if (!active()) return denied();
    const lines:HistoryLine[]=[];
    let next=page.nextBefore;
    let bytes=0, boundary=before || Number.MAX_SAFE_INTEGER;
    const sorted=page.items.slice().reverse();
    const newest = sorted[0]?.channelSeq ?? 0;
    const quotes = new Map(sorted.map(m=>[m.channelSeq,m]));
    for (const m of sorted) {
      if (!active() || !Number.isSafeInteger(m.channelSeq) || m.channelSeq<1 || m.channelSeq>=boundary) return denied();
      if (allowed(m,channel)) {
        const text=excerpt(m.text,4096);
        if (text) {
          const line:HistoryLine = {key:tag('row:'+m.id), author:excerpt(m.authorName,48), time:m.createdAt, own:m.authorId==='owner', text, ...writer(m,members)};
          if (Array.from(m.text).length>4096) line.clipped=true;
          const q=m.replyTo;
          if (q && Number.isSafeInteger(q.channelSeq) && q.channelSeq>0 && q.channelSeq<m.channelSeq) {
            // Never trust embedded quote text. Resolve the row in this channel, and
            // run the very same exclusion rules even when it predates this page.
            if (!quotes.has(q.channelSeq)) {
              const earlier=await c.request(`/v1/channels/${channel}/messages?limit=1&before=${q.channelSeq+1}`);
              if (!active()) return denied();
              if (earlier.items[0]?.channelSeq===q.channelSeq) quotes.set(q.channelSeq,earlier.items[0]);
            }
            const src=quotes.get(q.channelSeq);
            if (src?.id===q.id && allowed(src,channel)) {
              const preview=excerpt(src.text,160);
              if (preview) line.quote={author:excerpt(src.authorName,48),text:preview};
            }
          }
          const size=Buffer.byteLength(JSON.stringify(line))+1;
          if (bytes+size>120*1024) { next=boundary; break; }
          lines.push(line);
          bytes+=size;
        }
      }
      // Always advance over filtered rows. An empty visible page can still have a predecessor.
      boundary=m.channelSeq;
    }
    if (!active()) return denied();
    const current=remember(before || Math.min(Number.MAX_SAFE_INTEGER,newest+1));
    return {current,lines,...(next && next>=1 && next<=(before || newest) && (!before || next<before) ? {older:remember(next)} : {})};
  };
}
