import { pairMessage, proveMessage, type PairingPlatform } from '../../../shared/pairing/devicePairing';
import { PHONE_FILE_BYTES, PHONE_FILE_COUNT, validPhoneFile, validUpload, type TransferRequest, type PhoneFile } from '../../../shared/phone/files';
import type { VoiceRequest } from '../../../shared/phone/voice';
import { validDrafts, type DraftRequest } from '../../../shared/phone/drafts';
import type { ScreenRequest } from '../../../shared/phone/screen';
import { validFacePng, AVATAR_BYTES, isPhoneSection, validSectionPage, type PhoneSection, type PhoneSectionPage } from '../../../shared/phone/wire';
import { acceptsDecision, isInboxAction, type InboxDecision, tailAddress, validRoom, validPage, phoneMarks, type PhoneRoom, type PhoneMember, type PhonePost, type Progress } from '../../../shared/phone/wire';
import type { DeviceChallenge, PhoneApproval, PhoneLane, PhoneCommand, PhoneReceipt } from '../../../../../protocol/index';

export type Computer = { address: string; pin: string };
export type Binding = Computer & { nextPin?: string; fingerprint: string; deviceId: string; generation: number };
export type PhoneKey = { publicKey: string; fingerprint: string; platform: PairingPlatform };
export type PhoneBridge = {
  key(): Promise<PhoneKey>;
  savePart?(input:{ref:string;name:string;bytes:number;sha256:string;offset:number;content:string}):Promise<{received:number; saved?:boolean}>;
  saveFile?(input: { name: string; content: string }): Promise<{ saved: boolean }>;
  sign(input: { message: string }): Promise<{ signature: string }>;
  exchange(input: Computer & { body: string }): Promise<{ body: string }>;
  // S413: direct API chat. Only says whether a key is saved; the key itself never comes back.
  apiKey?(input: { baseUrl: string; key?: string }): Promise<{ saved: boolean }>;
  apiRequest?(input: { id: string; baseUrl: string; body?: string }): Promise<{ status: number }>;
  apiStop?(input: { id: string }): Promise<void>;
  addListener?(event: 'apiChunk', cb: (event: { id: string; data: string }) => void): Promise<{ remove(): Promise<void> | void }>;
};

export function nativePhone(): PhoneBridge | undefined {
  return (window as { Capacitor?: { Plugins?: { TellurionPhone?: PhoneBridge } } }).Capacitor?.Plugins?.TellurionPhone;
}

export function validComputer(pc: Computer) {
  return tailAddress(pc?.address) && typeof pc?.pin === 'string' && /^[0-9a-f]{32}$/.test(pc.pin);
}

const storage = 'tellurion.phone.computer.v1';
export function remembered(): Binding | null {
  try {
    const pc = JSON.parse(localStorage.getItem(storage) ?? 'null');
    return validComputer(pc) && /^[0-9a-f]{64}$/.test(pc.fingerprint) && /^device-[a-f0-9-]{36}$/.test(pc.deviceId)
      && Number.isSafeInteger(pc.generation) && pc.generation > 0 ? pc : null;
  } catch { return null; }
}
export function remember(binding: Binding | null) {
  if (binding) localStorage.setItem(storage, JSON.stringify(binding));
  else { pictureBatch=undefined; localStorage.removeItem(storage); }
}

function check(active: () => boolean) {
  if (!active()) throw Error('OFFLINE');
}

export async function call(bridge: PhoneBridge, pc: Computer, active: () => boolean, input: object) {
  check(active);
  if (!validComputer(pc)) throw Error('INVALID');
  const result = await bridge.exchange({ address: pc.address, pin: pc.pin, body: JSON.stringify(input) });
  check(active);
  return JSON.parse(result.body);
}

/** A short reason to show next to a failed pairing, such as NET-1200 or HTTP403. Anything else stays hidden. */
export function failureCode(cause: unknown): string {
  const { code, message } = (cause ?? {}) as { code?: unknown; message?: unknown };
  return [code, message].find((v): v is string => typeof v === 'string' && /^[A-Z]{3,9}-?\d{0,6}$/.test(v)) ?? 'APP';
}

export async function pair(bridge: PhoneBridge, pc: Computer, code: string, active: () => boolean,
  scanned?: Pick<import('../../../shared/phone/ticket').PairTicket,'inviteId'|'expiresAt'> | null) {
  if (!/^\d{8}$/.test(code)) throw Error('INVALID');
  const { inviteId, expiresAt } = await call(bridge, pc, active, { op: 'invitation' });
  if (!/^[a-f0-9-]{36}$/.test(inviteId) || !Number.isSafeInteger(expiresAt) || expiresAt <= Date.now()) throw Error('EXPIRED');
  if (scanned && (scanned.inviteId !== inviteId || scanned.expiresAt !== expiresAt)) throw Error('EXPIRED');
  const { publicKey, platform, fingerprint } = await bridge.key();
  const fields = { inviteId, publicKey, platform, name: { android: 'Android', ios: 'iPhone', ipados: 'iPad' }[platform] };
  check(active);
  const { signature } = await bridge.sign({ message: pairMessage(fields) });
  const reply = await call(bridge, pc, active, { op: 'pair', ...fields, code, signature });
  if (reply.fingerprint !== fingerprint || reply.expiresAt !== expiresAt) throw Error('MISMATCH');
  return { ...pc, fingerprint, expiresAt };
}

export type Waiting = Computer & { fingerprint: string; expiresAt: number };
async function challengeFor(bridge: PhoneBridge, target: Waiting | Binding, active: () => boolean, op: 'challenge' | 'writeChallenge' | {room:string; section:PhoneSection; cursor?:string} | {room:string; ref:string} | { transfer:TransferRequest | VoiceRequest | ScreenRequest | DraftRequest }) {
  const type = typeof op === 'string' ? {op} : 'transfer' in op ? {op:'transferChallenge',...op} : {op:'section' in op ? 'sectionChallenge' : 'fileChallenge',...op};
  const challenge: DeviceChallenge & {view?:1; nextPin?:string} = await call(bridge, target, active, { ...type, fingerprint:target.fingerprint });
  const { deviceId, generation, nonce, expiresAt } = challenge;
  if (!/^device-[a-f0-9-]{36}$/.test(deviceId) || !/^[a-f0-9]{64}$/.test(nonce)
      || !Number.isSafeInteger(expiresAt) || expiresAt <= Date.now() || !Number.isSafeInteger(generation) || generation < 1
      || ('deviceId' in target && (deviceId !== target.deviceId || generation !== target.generation))) throw Error('MISMATCH');
  return challenge;
}

const hints = {
  command: ['git-status','git-diff','test','build','command'],
  file_edit: ['write','edit','files'],
  other: ['other'],
};
function validCard(a: PhoneApproval) {
  return !!a && typeof a.id === 'string' && /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(a.id)
    && [a.summaryHash,a.resourceVersion].every(v=>typeof v === 'string' && /^[0-9a-f]{64}$/.test(v))
    && Number.isSafeInteger(a.expiresAt) && Object.hasOwn(hints,a.operation) && hints[a.operation].includes(a.hint);
}

const validId = (id:unknown): id is string => typeof id === 'string' && /^[A-Za-z0-9._:-]{1,128}$/.test(id);
const validVersion = (v:unknown) => typeof v === 'string' && /^[a-f0-9]{64}$/.test(v);
const validMember = (m:PhoneMember) => m && validId(m.id) && typeof m.name === 'string' && m.name.length <= 192;
const validWriter = (l:{by?:unknown;mark?:unknown}) => (l.by===undefined || validId(l.by)) && (l.mark===undefined || phoneMarks.some(m=>m===l.mark));
const validTimestamp = (at:number) => Number.isSafeInteger(at) && at > 0 && at <= 8640000000000000;
function validDirectory(data:Progress) {
  const {partners,compose} = data;
  if (compose !== undefined && (!compose || !validVersion(compose.createVersion)
    || typeof compose.dispatchEnabled !== 'boolean' || (compose.voice !== undefined && compose.voice !== true) || !partners)) return false;
  if (partners !== undefined) {
    if (!Array.isArray(partners) || partners.some(p => !validMember(p) || (p.mark!==undefined && !phoneMarks.includes(p.mark)) || (p.avatar!==undefined && !validVersion(p.avatar))
      || !Array.isArray(p.windows) || p.windows.length>8 || p.windows.some(w =>
        !w || !Number.isSafeInteger(w.windowMinutes) || w.windowMinutes < 1 ||
        !Number.isFinite(w.usedPercent) || w.usedPercent<0 || w.usedPercent>100 ||
        typeof w.fresh !== 'boolean' || (w.resetsAt !== null && !validTimestamp(w.resetsAt)))
      || (p.balance !== undefined && (!compose || p.id !== 'deepseek' || !p.balance || !validTimestamp(p.balance.checkedAt)
        || typeof p.balance.text !== 'string' || p.balance.text.length > 96
        || !/^(?:¥|US\$)\d+(?:\.\d+)?(?: · (?:¥|US\$)\d+(?:\.\d+)?)*$/.test(p.balance.text))))) return false;
    if (new Set(partners.map(p=>p.id)).size !== partners.length) return false;
  }
  const seen = new Set<string>();
  for (const team of data.teams) {
    if (compose && !compose.dispatchEnabled && team.lanes?.length) return false;
    if (team.faces!==undefined && (!Array.isArray(team.faces) || team.faces.length>2 ||
      team.faces.some(f=>!f || !validId(f.id) || (f.avatar!==undefined && !validVersion(f.avatar)) ||
        (f.mark!==undefined && !phoneMarks.includes(f.mark))))) return false;
    const {chat} = team;
    if (chat === undefined) continue;
    if (!compose || !chat || !validId(chat.channelId) || seen.has(chat.channelId) || !validVersion(chat.version)
      || !Array.isArray(chat.members) || chat.members.length>64 || !chat.members.every(validMember)
      || new Set(chat.members.map(m=>m.id)).size !== chat.members.length) return false;
    seen.add(chat.channelId);
  }
  return true;
}

function validRoomDetails(detail:PhoneRoom,selected:boolean) {
  const {members,history,summary,inbox,sections}=detail;
  if (sections!==undefined && (!Array.isArray(sections) || !sections.every(isPhoneSection) ||
      new Set(sections).size!==sections.length)) return false;
  if (inbox!==undefined) {
    const hex=(s:unknown)=>typeof s==='string' && /^[0-9a-f]{64}$/.test(s);
    const text=(s:unknown,max:number)=>typeof s==='string' && !!s.trim() && s.length<=max;
    if (!selected || !inbox || !['ready','partial','unshared','unavailable'].includes(inbox.status) ||
        !Array.isArray(inbox.items) || inbox.items.length>36 || new Set(inbox.items.map(i=>i?.id)).size!==inbox.items.length ||
        (inbox.items.length && inbox.status!=='ready' && inbox.status!=='partial') ||
        !inbox.items.every(i=>i && hex(i.id) && (i.kind==='unsupported' ? Object.keys(i).length===2 :
          ['question','summary','notice','proposal'].includes(i.kind) && hex(i.version) && text(i.body,2400) &&
          (i.actions===undefined || (Array.isArray(i.actions) && i.actions.length<=2 && i.actions.length>0 &&
            new Set(i.actions).size===i.actions.length && i.actions.every(a=>isInboxAction(a) && acceptsDecision(i,a)))) &&
          (i.name===undefined || text(i.name,160)) && (i.canAnswer===undefined || (i.kind==='question' && i.canAnswer===true && i.name)) &&
          (i.options===undefined || (i.kind==='question' && Array.isArray(i.options) && i.options.length>=2 && i.options.length<=6 &&
            i.options.every(s=>text(s,192))))))) return false;
  }
  if (summary!==undefined && (!summary || typeof summary!=='object' || Array.isArray(summary) ||
      Object.values(summary).some(count=>!Number.isSafeInteger(count) || count<0))) return false;
  if (members!==undefined && (!selected || !Array.isArray(members) || members.length>64 ||
      new Set(members.map(m=>m?.id)).size!==members.length || members.some(m=>!validMember(m) || (m.avatar!==undefined && !validVersion(m.avatar)) ||
        (m.model!==undefined && (typeof m.model!=='string' || m.model.length>144)) ||
        (m.permission!==undefined && !['ask','auto-edit','full-auto'].includes(m.permission)) ||
        (m.mark!==undefined && !phoneMarks.includes(m.mark)) ||
        (m.state!==undefined && !['idle','running','queued'].includes(m.state))))) return false;
  if (detail.drafts!==undefined && (!selected || !detail.shared || !validDrafts(detail.drafts))) return false;
  if (history===undefined) return true;
  if (!history || !selected || !detail.shared || detail.recent!==undefined || !validPage(history.current) ||
      (history.older!==undefined && (!validPage(history.older) || history.older===history.current)) ||
      !Array.isArray(history.lines) || history.lines.length>30 ||
      new Set(history.lines.map(l=>l?.key)).size!==history.lines.length) return false;
  const text=(v:unknown,cap:number)=>typeof v==='string' && v.length<=cap;
  return history.lines.every(l=>l && validPage(l.key) && typeof l.own==='boolean' && validWriter(l) && text(l.author,96) &&
    text(l.text,8192) && (l.clipped===undefined || l.clipped===true) && Number.isSafeInteger(l.time) &&
    Math.abs(l.time)<=8640000000000000 && (l.quote===undefined || (l.quote && text(l.quote.author,96) && text(l.quote.text,320))));
}

export async function readProgress(bridge: PhoneBridge, target: Waiting | Binding, active: () => boolean,
  room?: string, options?: {cursor?:string}) {
  if (options?.cursor!==undefined && (!room || !validPage(options.cursor))) throw Error('INVALID');
  if (room !== undefined && !validRoom(room)) throw Error('INVALID');
  // Only a previously pinned connection may introduce a successor. Retry
  // just the read challenge, never a signed write or the pairing request.
  let challenge;
  try { challenge = await challengeFor(bridge,target,active,'challenge'); }
  catch (error) {
    if (!('deviceId' in target) || !target.nextPin || !/^[a-f0-9]{32}$/.test(target.nextPin)
        || target.nextPin === target.pin || (error instanceof Error && error.message === 'MISMATCH')) throw error;
    target = { ...target, pin: target.nextPin, nextPin: undefined };
    challenge = await challengeFor(bridge,target,active,'challenge');
  }
  const { address, pin, fingerprint } = target;
  const { deviceId, generation, nonce, view, nextPin } = challenge;
  const proof = { deviceId, generation, nonce };
  const { signature } = await bridge.sign({ message: proveMessage(proof) });
  const data: Progress & {avatarKey?:string} = await call(bridge, target, active, { op: 'progress', ...proof, signature, ...(room ? {room} : {}),
    ...(options && view===1 ? {view:1,...(options.cursor ? {cursor:options.cursor} : {})} : {}) });
  if (!Array.isArray(data?.teams) || data.teams.length > 1024 || data.teams.some(team => typeof team?.name !== 'string'
    || !Array.isArray(team.tasks) || team.tasks.some(t => typeof t?.title !== 'string' || typeof t.status !== 'string'))) throw Error('INVALID');
  if (!validDirectory(data)) throw Error('INVALID');
  let opened = false;
  let hasFiles = false;
  for (const {chat, lanes, room: detail} of data.teams) {
    if (detail !== undefined) {
      if (!detail || !validRoom(detail.ref) || typeof detail.shared !== 'boolean') throw Error('INVALID');
      if (!validRoomDetails(detail,detail.ref===room && view===1 && !!options)) throw Error('INVALID');
      if (detail.inbox?.items.some(i=>i.actions && (!data.compose || !chat ||
          (i.actions.includes('answer') && !data.compose.dispatchEnabled)))) throw Error('INVALID');
      const {fileCount,files} = detail;
      if (fileCount !== undefined && (!Number.isInteger(fileCount) || fileCount < 1 || fileCount > PHONE_FILE_COUNT)) throw Error('INVALID');
      if (files !== undefined) {
        if (hasFiles || detail.ref !== room || !Array.isArray(files) || files.length !== fileCount ||
            !files.every(validPhoneFile) || new Set(files.map(f=>f.ref)).size !== files.length) throw Error('INVALID');
        hasFiles = true;
      }
      if (detail.recent !== undefined) {
        if (opened || !detail.shared || detail.ref !== room || !Array.isArray(detail.recent) || detail.recent.length > 12
          || detail.recent.some(line => !line || typeof line.text !== 'string' || line.text.length > 1200
            || !validWriter(line) || typeof line.author !== 'string' || line.author.length > 96 || typeof line.own !== 'boolean'
            || !Number.isSafeInteger(line.time) || Math.abs(line.time) > 8640000000000000)) throw Error('INVALID');
        opened = true;
      }
    }
    if (lanes !== undefined && (!Array.isArray(lanes) || lanes.length > 512 || lanes.some(l => !l ||
      ![l.channelId,l.partnerId,l.runId,l.name,l.version].every(v => typeof v === 'string') ||
      !/^[0-9a-f]{64}$/.test(l.version) || (l.approvals !== undefined &&
        (!l.runId || !Array.isArray(l.approvals) || l.approvals.length > 32 || l.approvals.some((a:PhoneApproval)=>!validCard(a))))))) throw Error('INVALID');
  }
  // Commit only after both the device proof and the complete snapshot succeeded.
  const binding: Binding = { address, pin, fingerprint, deviceId, generation };
  if (typeof nextPin === 'string' && /^[a-f0-9]{32}$/.test(nextPin) && nextPin !== pin) binding.nextPin = nextPin;
  const key=data.avatarKey;
  delete data.avatarKey;
  const allowed=new Set((data.partners ?? []).flatMap(p=>p.avatar ? [p.avatar] : []));
  if (key && validVersion(key) && allowed.size) {
    const scope=avatarScope(binding);
    const cache=pictureBatch?.scope===scope ? pictureBatch.cache : new Map<string,string>();
    for (const hash of cache.keys()) if (!allowed.has(hash)) cache.delete(hash);
    pictureBatch={scope,key,allowed,cache};
  } else pictureBatch=undefined;
  return { binding, data };
}

const avatarScope=(b:Binding)=>JSON.stringify([b.address,b.pin,b.deviceId,b.generation,b.fingerprint]);
let pictureBatch:{scope:string;key:string;allowed:Set<string>;cache:Map<string,string>} | undefined;
export async function readAvatar(bridge:PhoneBridge,target:Binding,active:()=>boolean,avatar:string):Promise<string> {
  check(active);
  const batch=pictureBatch;
  if (!batch || batch.scope!==avatarScope(target) || !batch.allowed.has(avatar)) throw Error('INVALID');
  const cached=batch.cache.get(avatar);
  if (cached) return cached;
  const {content}=await call(bridge,target,active,{op:'avatar',deviceId:target.deviceId,key:batch.key,avatar});
  if (typeof content!=='string' || content.length>AVATAR_BYTES*4/3) throw Error('INVALID');
  const binary=atob(content);
  const bytes=Uint8Array.from(binary,c=>c.charCodeAt(0));
  if (btoa(binary)!==content || !validFacePng(bytes)) throw Error('INVALID');
  const hash=new Uint8Array(await crypto.subtle.digest('SHA-256',bytes));
  check(active);
  if (pictureBatch?.cache!==batch.cache || !pictureBatch.allowed.has(avatar) ||
    Array.from(hash,b=>b.toString(16).padStart(2,'0')).join('')!==avatar) throw Error('INVALID');
  const url='data:image/png;base64,'+content;
  batch.cache.set(avatar,url);
  return url;
}

export async function readSection<S extends PhoneSection>(bridge:PhoneBridge, target:Binding, active:()=>boolean,
  room:string, section:S, cursor?:string): Promise<PhoneSectionPage<S>> {
  if (!validRoom(room) || !isPhoneSection(section) || (cursor!==undefined && !validPage(cursor))) throw Error('INVALID');
  const {deviceId,generation,nonce} = await challengeFor(bridge,target,active,{room,section,...(cursor?{cursor}:{})});
  const proof = {deviceId,generation,nonce};
  const {signature} = await bridge.sign({message:proveMessage(proof)});
  const page = await call(bridge,target,active,{op:'section',...proof,signature});
  if (!validSectionPage(page,section)) throw Error('INVALID');
  return page;
}

export async function readPhoneFile(bridge: PhoneBridge, target: Binding, room: string, file: PhoneFile, active: () => boolean) {
  if (!validRoom(room) || !validPhoneFile(file) || file.bytes > PHONE_FILE_BYTES) throw Error('INVALID');
  const { ref, bytes } = file;
  const { deviceId, generation, nonce } = await challengeFor(bridge,target,active,{room,ref});
  const proof = {deviceId,generation,nonce};
  const { signature } = await bridge.sign({message:proveMessage(proof)});
  const reply = await call(bridge,target,active,{op:'file',room,ref,...proof,signature});
  if (!reply || reply.room !== room || reply.ref !== ref || !validVersion(reply.digest) ||
      typeof reply.content !== 'string' || reply.content.length !== 4*Math.ceil(bytes/3)) throw Error('INVALID');
  const binary = atob(reply.content);
  if (binary.length !== bytes || btoa(binary) !== reply.content) throw Error('INVALID');
  const data = new Uint8Array(bytes);
  for (let i=0;i<bytes;i++) data[i] = binary.charCodeAt(i);
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', data));
  check(active);
  if (Array.from(digest,b=>b.toString(16).padStart(2,'0')).join('') !== reply.digest) throw Error('INVALID');
  return { data, content:reply.content as string };
}

export async function startTransfer(bridge:PhoneBridge, target:Binding, transfer:TransferRequest | VoiceRequest | ScreenRequest | DraftRequest, active:()=>boolean) {
  const {deviceId,generation,nonce}=await challengeFor(bridge,target,active,{ transfer });
  const proof={deviceId,generation,nonce};
  check(active);
  const {signature}=await bridge.sign({message:proveMessage(proof)});
  return call(bridge,target,active,{op:'transfer',...proof,signature});
}

export type Intent = Pick<PhoneCommand, 'action'|'text'|'channelId'|'partnerId'|'version'|'runId'|'requestId'|'approval'|'recipientIds'|'dispatch'|'upload'|'card'>;

export function inboxIntent(channelId:string,input:InboxDecision):Intent {
  const {id,room,version,text,action}=input;
  return {requestId:crypto.randomUUID(),channelId,partnerId:'',runId:'',version,action,text,card:{id,room}};
}

export function postIntent(input: PhonePost, dispatch: boolean): Intent {
  return {channelId:input.channelId ?? '',partnerId:'',runId:'',requestId:crypto.randomUUID(),
    version:input.version,text:input.text,action:input.channelId === null ? 'create' : 'chat',
    recipientIds:[...input.recipientIds],dispatch,...(input.upload?{upload:{...input.upload}}:{})};
}

export function intentFor(lane: PhoneLane, action: 'send'|'stop'|'allow'|'deny', text='', approval?:PhoneApproval): Intent {
  const {channelId,partnerId,version,runId} = lane;
  return { channelId,partnerId,version,runId,action,text,requestId:crypto.randomUUID(),...(approval ? {approval} : {}) };
}

export function validTask(text: string) {
  return text.trim().length > 0 && new TextEncoder().encode(JSON.stringify(text)).length <= 768;
}

export class NotSubmitted extends Error {}

// An intent never changes during signing. Use the same ordered tuple as pairing/phone.rs.
export async function writeOnce(bridge: PhoneBridge, target: Binding, intent: Intent, active: () => boolean): Promise<PhoneReceipt> {
  const { requestId,channelId,partnerId,version,action,runId,text,approval } = intent;
  const posting = action === 'chat' || action === 'create';
  const {dispatch} = intent;
  const card=intent.card ? {...intent.card} : undefined;
  if (isInboxAction(action)!==!!card || (card && (!validRoom(card.room) || !validVersion(card.id) ||
      !validVersion(version) || !validId(channelId) || partnerId || runId || dispatch!==undefined || intent.recipientIds ||
      (action==='answer' ? !validTask(text) : text!=='')))) throw new NotSubmitted();
  const upload=intent.upload ? {...intent.upload} : undefined;
  if (upload && (action!=='chat' || !validUpload(upload) || upload.expiresAt<=Date.now())) throw new NotSubmitted();
  const recipientIds = intent.recipientIds?.slice();
  if (posting && (!validVersion(version) || (action === 'create' ? channelId !== '' : !validId(channelId))
    || runId || partnerId || typeof dispatch !== 'boolean' || !recipientIds?.length || recipientIds.length > 12
    || recipientIds.some(id => !validId(id)) || new Set(recipientIds).size !== recipientIds.length)) throw new NotSubmitted();
  if ((action === 'allow' || action === 'deny') !== !!approval ||
      (approval && (!validCard(approval) || approval.expiresAt <= Date.now()))) throw new NotSubmitted();
  if (!card && ((posting || action === 'send') ? !(upload && text==='') && !validTask(text) : (!runId || text))) throw Error('INVALID');
  const { deviceId,generation,nonce,expiresAt } = await challengeFor(bridge,target,active,'writeChallenge')
    .catch(()=>{ throw new NotSubmitted(); });
  const base = [deviceId,generation,requestId,channelId,partnerId,version,action,runId,text];
  const tuple = JSON.stringify(card ? [base,card.room,card.id] : approval ? [base,approval.id,approval.operation,approval.resourceVersion,
    approval.summaryHash,approval.expiresAt,approval.hint] : upload ?
      [base,recipientIds,dispatch,upload.token,upload.name,upload.bytes,upload.sha256,upload.expiresAt] :
      posting ? [base,recipientIds,dispatch] : base);
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(tuple)));
  const hex = Array.from(digest, b=>b.toString(16).padStart(2,'0')).join('');
  check(active);
  const { signature } = await bridge.sign({ message: ['Tellurion/phone-write/v1',nonce,expiresAt,hex].join('\n') });
  if (expiresAt <= Date.now() || (approval && approval.expiresAt <= Date.now())) throw new NotSubmitted();
  const result = await call(bridge,target,active,{op:'write',deviceId,generation,nonce,expiresAt,signature,
    requestId,channelId,partnerId,version,action,runId,text,...(card ? {card} : {}),...(upload ? {upload} : {}),...(approval ? {approval} : {}),...(posting ? {recipientIds,dispatch} : {})});
  if (result?.requestId === requestId && result.rejected === true) throw new NotSubmitted();
  if (result?.requestId !== requestId || typeof result.duplicate !== 'boolean') throw Error('UNCONFIRMED');
  return result;
}
