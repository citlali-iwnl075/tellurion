import type { LocalClient } from '../../../../protocol/local.mjs';
import type { PhoneInboxBatch, PhoneCommand, PhoneInboxAction } from '../../../../protocol/index';
import { acceptsDecision, inboxActions, isInboxAction, type InboxItem, type InboxView, type PhonePermission, type PhoneScope } from '../../shared/phone/wire';
import { excerpt } from './roomView';

const complete = (s:string|null,max:number) => {
  if (!s || !s.trim() || Array.from(s).length>max || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u202a-\u202e\u2066-\u2069]|\b(?:https?|ftp):\/\/|(?:password|passphrase|api[_ -]?key|token|cookie|secret|密码|密钥|令牌)\s*[=:：]/i.test(s)) return;
  return excerpt(s,max)===s.split(/[\r\n\u2028\u2029]+/).join('\n').trim() ? s : undefined;
};

// Project fields explicitly. Never turn a partial card into an actionable prompt.
function project(item:PhoneInboxBatch['items'][number]):InboxItem {
  const {id,kind,version}=item;
  const body=complete(item.body,1200);
  const name=complete(item.name,80);
  const choices=item.options;
  if (!body || (item.name!==null && !name) || !['question','summary','notice','proposal'].includes(kind) ||
      (choices!==null && (kind!=='question' || choices.length<2 || choices.length>6 || !choices.every(s=>complete(s,96))))) {
    return {id,kind:'unsupported'};
  }
  return {id,kind,version,body,...(name ? {name} : {}),...(choices ? {options:choices} : {}),
    ...(kind==='question' && name && item.canAnswer ? {canAnswer:true as const} : {})};
}

export async function readInbox(c:Pick<LocalClient,'request'>,channel:string):Promise<InboxView> {
  try {
    const batch=await c.request(`/v1/device/inbox/${channel}`);
    const items:InboxItem[]=[];
    let size=0;
    for (const raw of batch.items) {
      const item=project(raw);
      size+=Buffer.byteLength(JSON.stringify(item));
      if (size>80*1024 || items.length>=36) return {status:'partial',items};
      items.push(item);
    }
    return {status:batch.partial ? 'partial':'ready',items};
  } catch {
    return {status:'unavailable',items:[]};
  }
}

type Permission=(device:string,room:string,scope:PhoneScope)=>PhonePermission|undefined;

// Only complete cards actually offered in this grant may be acted on. A fresh
// authorization starts empty. Keep a short replay window for lost receipts.
// The signed command and the transactional service check remain authoritative.
export function inboxAccess(get:Permission) {
  const offered=new WeakMap<PhonePermission,Map<string,number>>();
  const key=(channel:string,id:string,version:string)=>JSON.stringify([channel,id,version]);
  function present(device:string,room:string,channel:string,view:InboxView,dispatch:boolean) {
    if (!get(device,room,'inbox')) return;
    const now=Date.now();
    for (const item of view.items) {
      if (!item.version) continue;
      const actions:PhoneInboxAction[]=[];
      for (const action of inboxActions) {
        if (!acceptsDecision(item,action) || (action==='answer' && !dispatch)) continue;
        const grant=get(device,room,action);
        if (!grant) continue;
        let entries=offered.get(grant);
        if (!entries) { entries=new Map();offered.set(grant,entries); }
        const token=key(channel,item.id,item.version);
        entries.delete(token);
        entries.set(token,now+5*60_000);
        while (entries.size>96) entries.delete(entries.keys().next().value!);
        actions.push(action);
      }
      if (actions.length) item.actions=actions;
    }
  }
  function allowed(cmd:PhoneCommand) {
    const {deviceId,card,channelId,version,action}=cmd;
    if (!isInboxAction(action) || !card || !get(deviceId,card.room,'inbox')) return false;
    const grant=get(deviceId,card.room,action);
    return !!grant && (offered.get(grant)?.get(key(channelId,card.id,version)) ?? 0)>Date.now();
  }
  return {present,allowed};
}
