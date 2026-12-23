import { randomBytes } from 'node:crypto';
import type { LocalClient } from '../../../../protocol/local.mjs';
import { type PhonePermission, type PhoneSection, validSectionPage } from '../../shared/phone/wire';
import { excerpt } from './roomView';

// A cursor expires with the exact opt-in object, including revoke-then-regrant.
const cursors = new WeakMap<PhonePermission, Map<string,number>>();
function project(section:PhoneSection, row:Record<string,unknown>) {
  let clipped = false;
  function clean(value:unknown, max=128) {
    if (typeof value !== 'string') throw Error('INVALID');
    const safe = excerpt(value, max);
    if (safe !== value.trim()) clipped = true;
    return safe;
  }
  function list(value:unknown, files=false) {
    if (!Array.isArray(value)) throw Error('INVALID');
    if (value.length>16) clipped = true;
    return value.slice(0,16).map(s => clean(files && typeof s==='string' ? s.split(/[\\/]/).pop() : s));
  }
  const item = section==='usage' ? {
    partner:clean(row.partner), ...(row.model ? {model:clean(row.model)} : {}),
    inputTokens:row.inputTokens, outputTokens:row.outputTokens, period:row.period,
  } : section==='memory' ? {
    id:clean(row.id), text:clean(row.text,256), updatedAt:row.updatedAt,
  } : section==='tasks' ? {
    id:clean(row.id), title:clean(row.title,256), status:clean(row.status,32), updatedAt:row.updatedAt,
    ...(row.owner ? {owner:clean(row.owner)} : {}),
    ...(row.description ? {description:clean(row.description,1600)} : {}),
    waitingFor:list(row.waitingFor),
  } : {
    id:clean(row.id), title:clean(row.title,256), partner:clean(row.partner), version:row.version,
    createdAt:row.createdAt, summary:clean(row.summary,1600), files:list(row.files,true),
  };
  return clipped ? {...item,clipped:true} : item;
}

export async function sectionPage(c: Pick<LocalClient,'request'>, channel:string, grant:PhonePermission,
  section:PhoneSection, cursor?:string) {
  const pages = cursors.get(grant) ?? new Map<string,number>();
  const offset = cursor === undefined ? 0 : pages.get(cursor);
  if (offset === undefined || grant.scope !== section) throw Error('DENIED');
  const rows = await c.request(`/v1/device/sections/${encodeURIComponent(channel)}/${section}/${offset}`);
  const items = [];
  let bytes = 0;
  for (const row of rows.slice(0,30)) {
    const item = project(section,row);
    bytes += Buffer.byteLength(JSON.stringify(item)) + 1;
    if (bytes > 500*1024) break;
    items.push(item);
  }
  const next = rows.length>items.length ? randomBytes(16).toString('hex') : undefined;
  const page = {section,items,...(next ? {next} : {})};
  if (!validSectionPage(page,section)) throw Error('INVALID');
  if (next) {
    pages.set(next,offset+items.length);
    if (pages.size>128) pages.delete(pages.keys().next().value!);
    cursors.set(grant,pages);
  }
  return page;
}
