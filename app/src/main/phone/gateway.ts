import { createHash, randomBytes } from 'node:crypto';
import { createServer } from 'node:https';
import { once } from 'node:events';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { LocalClient } from '../../../../protocol/local.mjs';
import type { Channel, Collaboration, Device, DeviceChallenge, DeviceProof, PairDevice, PhoneCommand, PhoneDirectory, PhoneLane, QuotaRow } from '../../../../protocol/index';
import { inboxActions, isInboxAction, tailAddress, validPage, PHONE_PATH, PHONE_PORT, validRoom, phoneScopes, type PhoneScope, type PhonePermission, type Progress, type PhonePartner, type PhoneAccess, type PhoneLine } from '../../shared/phone/wire';
import { phoneMarks, validFacePng, AVATAR_BYTES, phoneSections, isPhoneSection, type PhoneSection } from '../../shared/phone/wire';
import { sectionPage } from './sections';
import { inboxAccess, readInbox } from './phoneInbox';
import { clip, displayMembers, excerpt, roomHistory, writer } from './roomView';
import { transfers, parseTransfer } from './transfers';
import { parseVoice, voices, type Listening } from './voice';
import { parseScreen, screens, type Screening } from './screen';
import type { Drafting } from './drafts';
import { parseDrafts, type DraftRequest, type PhoneDraft } from '../../shared/phone/drafts';
import type { ScreenRequest } from '../../shared/phone/screen';
import type { VoiceRequest } from '../../shared/phone/voice';
import { PHONE_PART_BODY, validFileRef, type TransferRequest, type FileAccess } from '../../shared/phone/files';
import { sameWorkspace, readSelected, type Selection } from './files';
import { quotaVisible, QUOTA_STALE_AFTER_MS } from '../../shared/quotaAge';
import type { identity, Grant } from './identity';
import type { CliApprovals } from '../cliApprovals';
import type { privateNetwork } from './tailscale';

type Network = Awaited<ReturnType<typeof privateNetwork>>;
type Store = Awaited<ReturnType<typeof identity>>;
type Service = Pick<LocalClient, 'request'>;
type Ticket = { panel?: { grant:PhonePermission; section:PhoneSection; cursor?:string }; challenge: DeviceChallenge; grant: Grant; write: boolean; used: boolean; transfer?: TransferRequest | VoiceRequest | ScreenRequest | DraftRequest; file?: {room:string; ref:string} };
const denied = () => { throw Error('DENIED'); };
const exact = (value: Record<string, unknown>, keys: string[]) =>
  Object.keys(value).length === keys.length && keys.every(k => Object.hasOwn(value,k));

// The phone can ask for one opaque team reference. Resolve it against team channels
// server-side. No arbitrary path, channel, time range or private thread is accepted.
export function roomRef(id: string, incarnation?: number | null) {
  // Stable within a team lifetime. An imported team may reuse a deleted channel id.
  const suffix = incarnation == null ? '' : '\0' + incarnation;
  return createHash('sha256').update('tellurion-room\0' + id + suffix).digest('hex').slice(0,24);
}

async function recent(c: Service, channel: string, members?: readonly {id:string}[]): Promise<PhoneLine[]> {
  const { items } = await c.request(`/v1/channels/${channel}/messages?limit=12`);
  return items.flatMap(m => {
    if (m.channelId !== channel || (m.kind && m.kind !== 'text') || m.attachments?.length || m.crossTeam || m.peer) return [];
    const text = excerpt(m.text, 600);
    return text ? [{ text, author: excerpt(m.authorName, 48), own: m.authorId === 'owner', time: m.createdAt, ...writer(m, members) }] : [];
  });
}

type Balance = { text: string; checkedAt: number };
type ListenerOptions = { faces?: () => Promise<Partial<Record<string,string>>>; local?: string; dispatchEnabled: () => boolean; balance?: () => Balance | undefined; listening?: Listening; screening?: Screening; drafting?: Drafting };

// The phone never refreshes a provider or receives account ids, keys or raw responses.
export function phonePartners(list: PhoneDirectory['partners'], rows: QuotaRow[], now: number, balance?: Balance, providers?: ReadonlyMap<string,string>) {
  return list.map(({ id, name }) => {
    const windows: PhonePartner['windows'] = [];
    const mine = rows.filter(q => q.partnerId === id && q.limitId === id && quotaVisible(q.observedAt,now)
      && Number.isFinite(q.usedPercent) && q.usedPercent >= 0 && q.usedPercent <= 100
      && Number.isSafeInteger(q.windowMinutes) && q.windowMinutes > 0
      && (q.resetsAt === null || (Number.isSafeInteger(q.resetsAt) && q.resetsAt > now)))
      .sort((a,b) => b.observedAt-a.observedAt);
    for (const { windowMinutes, usedPercent, resetsAt, observedAt } of mine) {
      if (windows.some(w => w.windowMinutes === windowMinutes)) continue;
      windows.push({ windowMinutes, usedPercent, resetsAt, fresh: now-observedAt <= QUOTA_STALE_AFTER_MS });
      if (windows.length === 8) break;
    }
    windows.sort((a,b) => a.windowMinutes-b.windowMinutes);
    const show = id === 'deepseek' && balance && balance.checkedAt <= now && balance.text.length <= 96;
    const mark = phoneMarks.find(value => value === providers?.get(id));
    return { id, name: clip(name, 96), windows, ...(mark ? {mark} : {}), ...(show ? {balance: {text:balance.text, checkedAt:balance.checkedAt}} : {}) };
  });
}

// Keep the full directory ahead of task history. Stay inside the native 512 KiB cap
// even when the maximum number of tasks, long Unicode names and approvals coincide.
function boundSnapshot(data: Progress, requested?: string) {
  const limit = 512 * 1024;
  let bytes = Buffer.byteLength(JSON.stringify(data));
  if (bytes <= limit) return data;
  data.truncated = true;
  const ordered = [...data.teams].reverse().sort((a,b) =>
    Number(!!requested && a.room?.ref === requested) - Number(!!requested && b.room?.ref === requested));
  for (const field of ['tasks','lanes','chat','faces'] as const) {
    for (const team of ordered) {
      if (bytes <= limit) return data;
      if (!team[field]) continue;
      const before = Buffer.byteLength(JSON.stringify(team));
      if (field === 'tasks') team.tasks = [];
      else delete team[field];
      bytes -= before - Buffer.byteLength(JSON.stringify(team));
    }
  }
  return bytes <= limit ? data : denied();
}

type Reading = {
  avatars?: Map<string,string>;
  compact?: boolean;
  cursor?: string;
  members?: PhoneDirectory['teams'];
  drafts?: (channelId:string) => PhoneDraft[] | undefined;
  history?: (room:string) => ReturnType<typeof roomHistory> | undefined;
  permitted?: (room:string, scope:PhoneScope)=>boolean; requested?: string; shared?: Pick<Set<string>,'has'>; files?: Map<string, Selection>; directory?: PhoneDirectory };

// Replacing this bounded snapshot on reconnect also removes deleted tasks. Do not
// spread Channel, Collaboration or BoardRow: they contain private desktop fields.
export async function progress(c: Service, active: () => boolean, lanes?: PhoneLane[], capture?: CliApprovals['forPhone'], reading?: Reading): Promise<Progress> {
  const teams = (await c.request('/v1/channels')).items.filter(channel => channel.kind === 'team');
  const result: Progress = { teams: [], truncated: false };
  const byChannel = new Map(reading?.directory?.teams.map(t=>[t.channelId,t]));
  let budget = 0;
  for (const channel of teams) {
    if (!active()) return denied();
    if (result.teams.length >= 1024) { result.truncated = true; break; }
    const ref = roomRef(channel.id, channel.incarnation);
    const details = !reading?.compact || ref===reading.requested;
    const metadata = reading?.members?.find(t=>t.channelId===channel.id);
    // The existing writer-only quick composer on the directory needs the recipients.
    const chat = details || !reading?.requested ? byChannel.get(channel.id) : undefined;
    const scopedLanes = lanes?.filter(l => l.channelId===channel.id);
    const summary = reading?.compact ? {
      ...(metadata?.taskCount !== undefined ? {taskCount:metadata.taskCount} : {}),
      ...(scopedLanes ? {running:scopedLanes.filter(l=>l.runId).length,
        approvals:scopedLanes.reduce((n,l)=>n+(l.approvals?.filter(card=>capture?.(l.runId,card) && card.expiresAt>Date.now()).length ?? 0),0)} : {})
    } : undefined;
    const tasks: Progress['teams'][number]['tasks'] = [];
    let cursor: string | null = null;
    if (details && budget >= 500) result.truncated = true;
    else if (details) do {
      if (!active()) return denied();
      const page: Collaboration = await c.request(cursor
        ? `/v1/channels/${channel.id}/collaboration?afterTask=${encodeURIComponent(cursor)}`
        : `/v1/channels/${channel.id}/collaboration`);
      for (const row of page.board) {
        if (budget >= 500) { result.truncated = true; break; }
        tasks.push({ title: excerpt(row.title,120), status: row.status.slice(0, 32) });
        budget++;
      }
      if (!page.nextTask) break;
      if (budget >= 500 || !page.board.length || page.nextTask === cursor) { result.truncated = true; break; }
      cursor = page.nextTask;
    } while (cursor);
    const shared = reading?.shared?.has(ref) ?? false;
    const selected = reading?.files?.get(ref);
    if (selected && !sameWorkspace(selected,channel)) reading?.files?.delete(ref);
    const entries = reading?.files?.get(ref)?.entries;
    if (!active()) return denied();
    const single = reading?.compact && ref===reading.requested;
    const inboxAllowed = single && reading?.permitted?.(ref,'inbox');
    const inbox = single ? inboxAllowed ? await readInbox(c,channel.id) : {status:'unshared' as const,items:[]} : undefined;
    const showMembers = single && metadata && reading?.permitted?.(ref,'members');
    const readPage = single && shared ? reading?.history?.(ref) : undefined;
    if (single && reading?.cursor && !readPage) return denied();
    const members = showMembers ? await displayMembers(c,metadata!) : undefined;
    for (const member of members ?? []) {
      const avatar = reading?.avatars?.get(member.id);
      if (avatar) member.avatar = avatar;
    }
    const faces = metadata && reading?.permitted?.(ref,'members') ? metadata.members.slice(0,2).map(({id})=>{
      const avatar = reading.avatars?.get(id);
      const mark = phoneMarks.find(m=>m===metadata.display?.find(p=>p.id===id)?.provider);
      return {id,...(avatar ? {avatar} : {}),...(mark ? {mark} : {})};
    }) : undefined;
    const history = readPage ? await readPage(c,channel.id,active,reading?.cursor,members) : undefined;
    const messages = !history && shared && reading?.requested === ref ? await recent(c,channel.id,members) : undefined;
    // A delete + reimport can race the history read even if the desktop
    // missed the delete reply. Never return text from a replacement room.
    if (messages || history || members || inboxAllowed) {
      const fresh = await c.request('/v1/channels');
      if (!active() || ((messages || history) && !reading?.shared?.has(ref)) ||
          (inboxAllowed && !reading?.permitted?.(ref,'inbox')) ||
        (history && reading?.history?.(ref)!==readPage) || (members && !reading?.permitted?.(ref,'members')) || !fresh.items.some(ch =>
        ch.kind === 'team' && ch.id === channel.id && roomRef(ch.id, ch.incarnation) === ref)) return denied();
    }
    const drafts = single && shared && chat ? reading?.drafts?.(channel.id) : undefined;
    const sections = phoneSections.filter(s => reading?.permitted?.(ref,s));
    result.teams.push({ ...(faces?.length ? {faces} : {}), name: Array.from(channel.name).slice(0,96).join(''), tasks,
      room: { ref, shared, ...(sections.length ? {sections} : {}), ...(inbox ? {inbox} : {}), ...(summary ? {summary} : {}), ...(members ? { members } : {}), ...(drafts ? { drafts } : {}), ...(history ? { history } : {}),
        ...(messages ? { recent:messages } : {}),
        ...(entries ? {fileCount:entries.length} : {}),
        ...(chat && reading?.permitted?.(ref,'upload') ? {upload:true as const} : {}),
        ...(entries && reading?.requested === ref ? {files:entries.map(e=>e.public),chunked:true as const} : {}) },
      ...(chat ? {chat:{channelId:channel.id, version:chat.version, members:chat.members.map(({id,name})=>({id,name:clip(name,96)}))}} : {}),
      ...(details && scopedLanes ? { lanes: scopedLanes.map(({ channelId, partnerId, name, version, runId, approvals }) => {
        const cards = approvals?.filter(card => capture?.(runId,card))
          .map(({id,operation,summaryHash,resourceVersion,expiresAt,hint}) =>
            ({id,operation,summaryHash,resourceVersion,expiresAt,hint}));
        return { channelId, partnerId, name: Array.from(name).slice(0,96).join(''), version, runId,
          ...(cards?.length ? { approvals: cards } : {}) };
      }) } : {}) });
  }
  return result;
}

async function body(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let length = 0;
  for await (const chunk of req) {
    if ((length += chunk.length) > PHONE_PART_BODY) return denied();
    chunks.push(chunk);
  }
  const data = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  if (!data || typeof data !== 'object' || Array.isArray(data) || (length > 4096 && data.op !== 'part')) return denied();
  return data;
}

export async function listenPhone(c: Service, network: Network, store: Store, port = PHONE_PORT, capture?: CliApprovals['forPhone'],
  options?: ListenerOptions) {
  const canDispatch = options?.dispatchEnabled ?? (() => true);
  const { self } = network;
  if (!tailAddress(self.address) && !(port === 0 && self.address === '127.0.0.1')) return denied();
  let open = true;
  // Session-only opt-in, never persisted with a read grant.
  const writers = new Map<string, Grant>();
  const readers = new Map<string, Set<string>>();
  const files = new Map<string, Map<string, Selection>>();
  const permits = new Map<string, PhonePermission>();
  // Explicit grants stay session-only. A persistent grant belongs to this exact
  // pairing, never to a room list, a file selection or a screen session.
  const full = new Map<string,Map<string,PhonePermission>>();
  const writer = (id:string) => full.has(id) ? grants.get(id) : writers.get(id);
  const sharedRoom = (id:string,room:string) => full.has(id) || !!readers.get(id)?.has(room);
  function getPermit(id:string,room:string,scope:PhoneScope) {
    const key = permission(id,room,scope);
    const cache = full.get(id);
    if (!cache || (scope==='upload' && !options?.local)) return permits.get(key);
    const grant = grants.get(id);
    if (!grant) return;
    let item = cache.get(key);
    if (!item) {
      if (cache.size >= 8192) cache.delete(cache.keys().next().value!);
      item = {deviceId:id,generation:grant.generation,room,scope};
      cache.set(key,item);
    }
    return item;
  }
  const historyReaders = new WeakMap<PhonePermission,ReturnType<typeof roomHistory>>();
  function historyReader(id:string,room:string) {
    const grant = getPermit(id,room,'history');
    if (!grant || !sharedRoom(id,room)) return;
    let reader = historyReaders.get(grant);
    if (!reader) { reader=roomHistory(); historyReaders.set(grant,reader); }
    return reader;
  }
  const permission = (device:string,room:string,scope:PhoneScope) => JSON.stringify([device,room,scope]);
  const cards=inboxAccess((id,room,scope)=>getPermit(id,room,scope));
  const permitted = (id:string, room:string, scope:PhoneScope) => !!getPermit(id,room,scope);
  const drop = (device?: string, room?: string, scope?: PhoneScope) => {
    for (const [key,p] of permits) {
      if ((!device || device===p.deviceId) && (!room || p.room===room) && (!scope || p.scope===scope)) {
        permits.delete(key);
        tickets.delete(p.deviceId);
      }
    }
  };
  const chunks = transfers(options?.local);
  const speech = voices(options?.listening);
  const screen = screens(c,options?.screening);
  let picking = 0;
  let pickingRoom: string | undefined;
  // One proof nonce per device. Images use a short-lived read capability from
  // a signed progress response so concurrent images cannot cancel a send.
  const pictures = new Map<string,{grant:Grant; key:string; until:number; images:Map<string,string>}>();
  const tickets = new Map<string, Ticket>();
  const grants = new Map(Object.entries(store.grants).map(([id,g])=>[id,{...g}]));
  for (const [id,g] of grants) if (g.full === true && g.self === self.id) full.set(id,new Map());
  let pending: { inviteId: string; fingerprint: string; peer: string } | undefined;
  let writes = Promise.resolve();
  const save = () => {
    writes = writes.catch(() => {}).then(() => store.save(Object.fromEntries([...grants].map(([id,g])=>[id,{...g}]))));
    return writes;
  };

  async function currentDevice(id: string, grant: Grant) {
    const devices = await c.request('/v1/devices');
    return devices.items.find(d => d.id === id && d.generation === grant.generation && d.fingerprint === grant.fingerprint);
  }
  async function teamFor(room: string) {
    const channels = await c.request('/v1/channels');
    const teams = channels.items.filter(ch => ch.kind === 'team' && roomRef(ch.id, ch.incarnation) === room);
    if (teams.length !== 1) return denied();
    return teams[0]!;
  }

  async function route(input: Record<string, unknown>, peer: string, live: () => boolean) {
    const { op, ...args } = input;
    if (op === 'avatar' && exact(args,['deviceId','key','avatar']) && typeof args.deviceId==='string' && typeof args.avatar==='string') {
      const id=args.deviceId, batch=pictures.get(id);
      if (!batch || batch.key!==args.key || batch.grant.peer!==peer) return denied();
      const content=batch.images.get(args.avatar);
      const allowed=()=>live() && pictures.get(id)===batch && grants.get(id)===batch.grant && batch.until>Date.now();
      if (!content || !allowed() || !await currentDevice(id,batch.grant) || !allowed()) return denied();
      return {content};
    }
    if (op === 'invitation' && exact(args, [])) {
      const { inviteId, expiresAt } = await c.request('/v1/device/invitation');
      return { inviteId, expiresAt };
    }
    if (op === 'pair' && exact(args, ['inviteId','code','name','platform','publicKey','signature'])) {
      const pair = args as unknown as PairDevice;
      const { fingerprint, expiresAt } = await c.request('/v1/device/pair','POST',pair);
      pending = { inviteId: pair.inviteId, fingerprint, peer };
      return { fingerprint, expiresAt };
    }
    if (op === 'part') return speech.has(args.token) ? speech.part(args,peer,live) : chunks.part(args,peer,live);
    if (op === 'heard') return speech.heard(args,peer,live);
    if (op === 'screen') return screen.step(args,peer,live);
    if (op === 'pad') return screen.pad(args,peer,live);
    if (op === 'sectionChallenge' || op === 'challenge' || op === 'writeChallenge' || op === 'fileChallenge' || op === 'transferChallenge') {
      const direction = (args.transfer as {direction?:unknown} | null)?.direction;
      const transfer = op !== 'transferChallenge' ? undefined :
        direction === 'voice' ? parseVoice(args.transfer) : direction === 'screen' ? parseScreen(args.transfer) :
        direction === 'drafts' ? parseDrafts(args.transfer) : parseTransfer(args.transfer);
      const panelKeys = ['fingerprint','room','section'];
      if (op === 'sectionChallenge') {
        if (!validRoom(args.room) || !isPhoneSection(args.section)) return denied();
        if (validPage(args.cursor)) panelKeys.push('cursor');
      }
      if (!exact(args, op === 'sectionChallenge' ? panelKeys : transfer ? ['fingerprint','transfer'] : op === 'fileChallenge' ? ['fingerprint','room','ref'] : ['fingerprint'])) return denied();
      const file = op !== 'fileChallenge' ? undefined :
        validRoom(args.room) && validFileRef(args.ref) ? {room:args.room,ref:args.ref} : denied();
      // A failed or pending grant write must not turn into a usable challenge.
      await writes;
      if (!live()) return denied();
      const entry = [...grants].find(([,g]) => g.self === self.id && g.peer === peer && g.fingerprint === args.fingerprint);
      if (!entry) return denied();
      const [id, grant] = entry;
      let panel: Ticket['panel'];
      if (op === 'sectionChallenge' && validRoom(args.room) && isPhoneSection(args.section)) {
        const allowed = getPermit(id,args.room,args.section);
        if (!allowed || allowed.generation !== grant.generation) return denied();
        panel = {grant:allowed,section:args.section,...(validPage(args.cursor)?{cursor:args.cursor}:{})};
      }
      const write = op === 'writeChallenge';
      if (write && writer(id) !== grant) return denied();
      tickets.delete(id);
      const challenge = await c.request('/v1/device/challenge','POST',{ fingerprint: grant.fingerprint });
      if (!live() || challenge.deviceId !== id || challenge.generation !== grant.generation || grants.get(id) !== grant) return denied();
      if (write && writer(id) !== grant) return denied();
      tickets.set(id, { challenge, grant, write, file, transfer, panel, used: false });
      return op === 'challenge' ? {...challenge,view:1,...(store.nextPin ? {nextPin:store.nextPin} : {})} : challenge;
    }
    const fields = ['deviceId','nonce','signature','generation'];
    if (op === 'write') {
      fields.push('expiresAt','channelId','partnerId','requestId','version','action','text','runId');
      if (args.action === 'allow' || args.action === 'deny') fields.push('approval');
      if (isInboxAction(args.action)) {
        if (!args.card || typeof args.card!=='object' || Array.isArray(args.card) ||
            !exact(args.card as Record<string, unknown>,['room','id'])) return denied();
        fields.push('card');
      }
      if (args.action === 'chat' || args.action === 'create') fields.push('recipientIds','dispatch');
      if (args.action === 'chat' && Object.hasOwn(args,'upload')) fields.push('upload');
    } else if (op === 'file') {
      if (!validRoom(args.room) || !validFileRef(args.ref)) return denied();
      fields.push('room','ref');
    } else if (op === 'progress') {
      if (validRoom(args.room)) fields.push('room');
      if (args.view === 1) {
        fields.push('view');
        if (validRoom(args.room) && validPage(args.cursor)) fields.push('cursor');
      }
    } else if (op !== 'transfer' && op !== 'section') return denied();
    if (!exact(args, fields)) return denied();
    const { room, ref, view, cursor, ...signed } = args;
    const proof = signed as unknown as DeviceProof;
    const id = proof.deviceId;
    const ticket = tickets.get(id);
    if (!ticket || ticket.used || ticket.write !== (op === 'write') || ticket.grant.peer !== peer || ticket.challenge.nonce !== proof.nonce
        || proof.generation !== ticket.grant.generation) return denied();
    if (!!ticket.panel !== (op === 'section')) return denied();
    if (!!ticket.transfer !== (op === 'transfer')) return denied();
    ticket.used = true;
    // Bind the single-use proof to the exact operation and file requested at challenge time.
    if (!!ticket.file !== (op === 'file') || (ticket.file && (ticket.file.room !== room || ticket.file.ref !== ref))) return denied();
    const active = () => live() && ticket === tickets.get(id) && ticket.grant === grants.get(id)
      && ticket.challenge.expiresAt > Date.now();
    if (!active()) return denied();
    if (op === 'write') {
      if (writer(id) !== ticket.grant || ticket.challenge.expiresAt !== args.expiresAt) return denied();
      const cmd = args as unknown as PhoneCommand;
      const posting = cmd.action === 'chat' || cmd.action === 'create';
      // Never silently upgrade a saved-only message to a paid run. Reject stale intents in both directions.
      const handling=isInboxAction(cmd.action);
      const permittedNow=()=>handling ? cards.allowed(cmd) && (cmd.action!=='answer' || canDispatch())
        : posting ? cmd.dispatch===canDispatch() : canDispatch();
      if (!permittedNow()) return {requestId:cmd.requestId,rejected:true};
      const decision = cmd.action === 'allow' || cmd.action === 'deny';
      const settle = decision && cmd.approval ? capture?.(cmd.runId,cmd.approval) : undefined;
      if (decision && !settle) return { requestId: cmd.requestId, rejected: true };
      let release: ((committed:boolean)=>void) | undefined;
      let committed=false;
      if (Object.hasOwn(cmd,'upload')) {
        try { release=await chunks.claim(cmd,peer); }
        catch { return { requestId:cmd.requestId, rejected:true }; }
      }
      try {
        if (!active() || writer(id)!==ticket.grant || !permittedNow()) return denied();
        const reply = await c.request('/v1/device/write','POST',cmd);
        committed=reply.requestId===cmd.requestId;
        if (settle && !reply.duplicate) {
          // Do not resume a command if the writer disconnected, timed out or
          // lost its grant before the database receipt arrived.
          const ok = active() && writer(id) === ticket.grant && reply.requestId === cmd.requestId;
          if (!settle(ok ? cmd.action === 'allow' : null)) return { requestId:cmd.requestId, rejected:true };
        }
        return { requestId: reply.requestId, duplicate: reply.duplicate };
      } catch (error) {
        // Only an explicit rejection is conclusive. A transport failure may follow a commit.
        if ([400,401,403,404,409,410].includes((error as {status?:number})?.status ?? 0)) {
          return { requestId: args.requestId, rejected: true };
        }
        return denied();
      } finally { release?.(committed); }
    }
    const verified = await c.request('/v1/device/prove', 'POST', proof);
    if (!active() || verified.deviceId !== id || verified.generation !== proof.generation) return denied();
    if (ticket.panel) {
      const {grant,section,cursor} = ticket.panel;
      const allowed = () => active() && getPermit(id,grant.room,section) === grant;
      if (!allowed()) return denied();
      const team = await teamFor(grant.room);
      if (!allowed()) return denied();
      const page = await sectionPage(c,team.id,grant,section,cursor);
      if (!allowed() || !(await currentDevice(id,ticket.grant)) ||
          (await teamFor(grant.room)).id !== team.id || !allowed()) return denied();
      return page;
    }
    if (ticket.transfer) {
      const spec = ticket.transfer;
      const grant = ticket.grant;
      if (spec.direction==='voice') {
        // Same authority as sending a message, for as long as it lasts. The text goes back to this phone only.
        const check = async () => open && writer(id)===grant && !!await currentDevice(id,grant) && writer(id)===grant;
        const handle = await speech.begin({device:id,peer,check},spec);
        if (!active()) return denied();
        return handle;
      }
      if (spec.direction==='screen') {
        // Any paired phone may ask. Someone at the computer has to allow it, every time.
        const check = async () => open && grants.get(id)===grant && !!await currentDevice(id,grant) && grants.get(id)===grant;
        const handle = await screen.begin({device:id,generation:grant.generation,peer,check});
        if (!active()) { void screen.clear(id); return denied(); }
        return handle;
      }
      if (spec.direction==='drafts') {
        // Same authority as sending a message, plus reading this team: the box shows what the owner wrote.
        const {room,act} = spec;
        const allowed = () => active() && writer(id)===grant && sharedRoom(id,room) && canDispatch();
        if (!options?.drafting || !allowed()) return denied();
        const team = await teamFor(room);
        const chat = act.act==='hold' ? (await c.request('/v1/device/compose')).teams.find(t=>t.channelId===team.id && t.version===act.version) : undefined;
        if (act.act==='hold' && (!chat || !act.to.every(p=>chat.members.some(m=>m.id===p)))) return denied();
        const names = act.act==='hold' && act.to.length<chat!.members.length
          ? chat!.members.filter(m=>act.to.includes(m.id)).map(m=>'@'+m.name) : [];
        if (!allowed() || !await currentDevice(id,grant) || !allowed()) return denied();
        return {ok:await options.drafting.run(team.id,act,names)};
      }
      const {room} = spec;
      const team = await teamFor(room);
      const selection = files.get(id)?.get(room);
      const permit = getPermit(id,room,'upload');
      if (!active()) return denied();
      const check = async () => {
        if (!open || grants.get(id)!==grant) return false;
        const [device,current] = await Promise.all([currentDevice(id,grant),teamFor(room)]);
        if (!device || !open || grants.get(id)!==grant || current.id!==team.id) return false;
        if (spec.direction==='down') return !!selection && files.get(id)?.get(room)===selection && sameWorkspace(selection,current);
        return !!permit && writer(id)===grant && getPermit(id,room,'upload')===permit;
      };
      if (spec.direction==='up' && (!permit || writer(id)!==grant ||
          !(await c.request('/v1/device/compose')).teams.some(t=>t.channelId===team.id && t.version===spec.version))) return denied();
      if (!active()) return denied();
      const handle=await chunks.begin({device:id,generation:grant.generation,channel:team.id,room,peer,check}, spec,selection);
      if (!active()) return denied();
      return handle;
    }
    if (ticket.file) {
      const {room,ref} = ticket.file;
      const selection = files.get(id)?.get(room);
      if (!selection) return denied();
      const valid = async () => {
        const team = await teamFor(room);
        if (!active() || files.get(id)?.get(room) !== selection) return false;
        if (sameWorkspace(selection,team)) return true;
        files.get(id)?.delete(room);
        return false;
      };
      if (!await valid()) return denied();
      const entry = selection.entries.find(e=>e.public.ref === ref);
      if (!entry?.digest) return denied();
      const result = await readSelected(selection,ref).catch(() => {
        // A changed or missing file must be selected again. Keep other grants intact.
        const rooms = files.get(id);
        if (rooms?.get(room) === selection) {
          selection.entries = selection.entries.filter(e=>e !== entry);
          if (!selection.entries.length) rooms.delete(room);
        }
        return denied();
      });
      if (!active() || !await valid() || !await currentDevice(id,ticket.grant) || !active()) return denied();
      return {room,...result};
    }
    const writable = writer(id) === ticket.grant;
    const dispatchEnabled = canDispatch();
    const requested = validRoom(room) ? room : undefined;
    const [directory,quota,lanes,partners] = await Promise.all([
      c.request('/v1/device/compose'), c.request('/v1/quota').catch(() => null),
      dispatchEnabled && writable ? c.request('/v1/device/lanes') : undefined,
      c.request('/v1/partners').catch(() => null),
    ]);
    const avatars = new Map<string,string>(), images = new Map<string,string>();
    const faces = await options?.faces?.().catch(()=>undefined);
    for (const {id:partner} of directory.partners) {
      const url = faces?.[partner];
      if (typeof url!=='string' || !url.startsWith('data:image/png;base64,') || url.length>22+AVATAR_BYTES*4/3) continue;
      const data=Buffer.from(url.slice(22),'base64');
      if (!validFacePng(data)) continue;
      const hash=createHash('sha256').update(data).digest('hex');
      avatars.set(partner,hash);
      images.set(hash,data.toString('base64'));
    }
    const snapshot = await progress(c, active, lanes, capture, {avatars,requested,shared:{has:room=>sharedRoom(id,room)},files:files.get(id),directory:writable ? directory : undefined,
      compact:view===1,drafts:dispatchEnabled ? options?.drafting?.list : undefined,cursor:validPage(cursor)?cursor:undefined,members:directory.teams,history:ref=>historyReader(id,ref),
      permitted:(room,scope)=>permitted(id,room,scope)});
    if (writable) snapshot.compose = {createVersion:directory.createVersion,dispatchEnabled,...(speech.ready() ? {voice:true as const} : {})};
    if (screen.ready()) snapshot.screen = true;
    if (!active()) return denied();
    if (!await currentDevice(id,ticket.grant) || !active()) return denied();
    const providers = new Map(partners?.items.map(p=>[p.id,p.provider]));
    snapshot.partners = phonePartners(directory.partners,quota?.items ?? [],Date.now(),writable ? options?.balance?.() : undefined,providers);
    const selected = writable && requested && snapshot.teams.find(t=>t.room?.ref===requested);
    if (selected && selected.room?.inbox && selected.chat) {
      cards.present(id,selected.room.ref,selected.chat.channelId,selected.room.inbox,dispatchEnabled);
    }
    for (const partner of snapshot.partners) {
      const hash=avatars.get(partner.id);
      if (hash) partner.avatar=hash;
    }
    if (!images.size) pictures.delete(id);
    else {
      const old=pictures.get(id);
      const recent=old?.grant===ticket.grant && old.until>Date.now()+5000 ? old : null;
      const key=recent?.key ?? randomBytes(32).toString('hex');
      pictures.set(id,{key,grant:ticket.grant,until:recent?.until ?? Date.now()+60000,images});
      return {...boundSnapshot(snapshot,requested),avatarKey:key};
    }
    return boundSnapshot(snapshot,requested);
  }

  let inFlight = 0;
  async function handle(req: IncomingMessage, res: ServerResponse) {
    const socket = req.socket;
    const live = () => open && store.valid() && !socket.destroyed && !res.destroyed;
    res.setHeader('Connection', 'close');
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Content-Type', 'application/json');
    const { remoteAddress, remotePort, localAddress, localPort } = socket;
    if (!live() || !remoteAddress || !remotePort || localAddress !== self.address ||
      req.method !== 'POST' || req.url !== PHONE_PATH || req.headers.host !== self.address + ':' + localPort ||
      req.headers['content-type'] !== 'application/json' || req.headers.origin !== undefined ||
      Object.keys(req.headers).some(h => h === 'forwarded' || h.startsWith('x-forwarded-')) ||
      Number(req.headers['content-length']) > PHONE_PART_BODY || inFlight >= 6) return denied();
    inFlight++;
    const timer = setTimeout(() => socket.destroy(), 12_000);
    try {
      const input = await body(req);
      const peer = await network.verify(remoteAddress, remotePort);
      if (!live() || !peer) return denied();
      const reply = await route(input,peer,live);
      if (live()) res.end(JSON.stringify(reply));
    } finally {
      clearTimeout(timer);
      inFlight--;
    }
  }

  const server = createServer({ pfx: store.pfx, passphrase: '', minVersion: 'TLSv1.2', handshakeTimeout: 5000,
    maxHeaderSize: 4096, headersTimeout: 5000, requestTimeout: 8000 }, (req,res) => {
    void handle(req,res).catch(() => { if (!res.headersSent && !res.destroyed) res.writeHead(403).end('{}'); });
  });
  server.maxConnections = 12;
  server.maxRequestsPerSocket = 1;
  server.setTimeout(12000, socket => socket.destroy());
  try {
    server.listen({ host: self.address, port, exclusive: true });
    await once(server, 'listening');
  } catch (error) { speech.close(); await screen.close(); await chunks.close(); throw error; }
  const bound = server.address();
  if (!bound || typeof bound === 'string' || bound.address !== self.address) { server.close(); speech.close(); await screen.close(); await chunks.close(); return denied(); }
  return {
    port: bound.port,
    get state() {
      const shared = [...readers].flatMap(([deviceId, rooms]) =>
        [...rooms].map(room => ({ deviceId, generation: grants.get(deviceId)!.generation, room })));
      const fileShares = [...files].flatMap(([deviceId, rooms]) =>
        [...rooms].map(([room,selection]) => ({deviceId, generation:grants.get(deviceId)!.generation, room,
          names:selection.entries.map(e=>e.public.name)})));
      return { enabled: true as const, address: self.address, pin: store.pin, full:[...full.keys()], writers: [...writers.keys()], shared, fileShares, permissions:[...permits.values()] };
    },
    async offerFiles(access: FileAccess, pick: (team:Channel, device:Device) => Promise<Selection | null>) {
      const {deviceId:id, generation, room} = access;
      const grant = grants.get(id);
      if (!open || !access.allow || !validRoom(room) || !grant || grant.generation !== generation || grant.self !== self.id) return denied();
      pickingRoom = room;
      const mine = ++picking;
      const active = () => open && mine === picking && grants.get(id) === grant;
      const device = await currentDevice(id,grant);
      const team = await teamFor(room);
      if (!device || !active()) return denied();
      const selection = await pick(team,device);
      if (!selection) return;
      if (!active() || !sameWorkspace(selection,team) || !sameWorkspace(selection,await teamFor(room)) ||
          !await currentDevice(id,grant) || !active()) return denied();
      const rooms = files.get(id) ?? new Map<string,Selection>();
      void chunks.clear(id,room,'down');
      rooms.set(room,selection);
      files.set(id,rooms);
      tickets.delete(id);
    },
    forgetRoom(room: string) {
      // Cancel in-flight reads and selections for this incarnation only.
      drop(undefined,room);
      for (const [id,cache] of full) {
        tickets.delete(id);
        for (const [k,p] of cache) if (p.room===room) cache.delete(k);
      }
      void chunks.clear(undefined,room);
      if (pickingRoom === room) picking++;
      for (const shares of [readers, files]) {
        for (const [id, rooms] of shares) {
          if (!rooms.delete(room)) continue;
          if (rooms.size === 0) shares.delete(id);
          tickets.delete(id);
        }
      }
    },
    setAccess(access: PhoneAccess) {
      const { deviceId, generation, allow } = access;
      const grant = grants.get(deviceId);
      if (!open || !grant || grant.generation !== generation || grant.self !== self.id) return denied();
      tickets.delete(deviceId);
      if ('all' in access) {
        if (access.all !== true) return denied();
        full.delete(deviceId);
        delete grant.full;
        void chunks.clear(deviceId,undefined,'up');
        speech.clear(deviceId);
        if (allow) grant.full = true;
        return save().then(() => {
          if (open && allow && grants.get(deviceId) === grant && grant.full) {
            tickets.delete(deviceId);
            full.set(deviceId,new Map());
          }
        }, () => {
          delete grant.full;
          throw Error('STORE_OFFLINE');
        });
      }
      if ('files' in access) {
        if (allow || !validRoom(access.room)) return denied();
        picking++;
        void chunks.clear(deviceId,access.room,'down');
        const rooms = files.get(deviceId);
        rooms?.delete(access.room);
        if (!rooms?.size) files.delete(deviceId);
      } else if ('scope' in access) {
        const {room,scope}=access;
        if (!validRoom(room) || !scope || !phoneScopes.includes(scope)) return denied();
        if (allow) {
          if (scope==='upload' && (writers.get(deviceId)!==grant || !options?.local)) return denied();
          if (isInboxAction(scope) && (writers.get(deviceId)!==grant || !permitted(deviceId,room,'inbox'))) return denied();
          if (scope==='history' && !readers.get(deviceId)?.has(room)) return denied();
          permits.set(permission(deviceId,room,scope),{deviceId,generation,room,scope});
        } else {
          drop(deviceId,room,scope);
          if (scope==='inbox') for (const action of inboxActions) drop(deviceId,room,action);
          if (scope==='upload') void chunks.clear(deviceId,room,'up');
        }
      } else if ('room' in access) {
        if (!validRoom(access.room)) return denied();
        const rooms = readers.get(deviceId) ?? new Set<string>();
        if (allow) rooms.add(access.room);
        else { rooms.delete(access.room); drop(deviceId,access.room,'history'); }
        if (rooms.size) readers.set(deviceId,rooms);
        else readers.delete(deviceId);
      } else if (allow) writers.set(deviceId,grant);
      else {
        writers.delete(deviceId);
        drop(deviceId,undefined,'upload');
        for (const action of inboxActions) drop(deviceId,undefined,action);
        void chunks.clear(deviceId,undefined,'up');
        speech.clear(deviceId);
      }
    },
    async decided(inviteId: string, device: Device | null, allowWrite = false) {
      if (!pending || pending.inviteId !== inviteId) return;
      const candidate = pending;
      pending = undefined;
      if (!open || !device || candidate.fingerprint !== device.fingerprint) return;
      pictures.delete(device.id);
      full.delete(device.id);
      drop(device.id);
      void chunks.clear(device.id);
      speech.clear(device.id);
      void screen.clear(device.id);
      writers.delete(device.id);
      readers.delete(device.id);
      files.delete(device.id);
      tickets.delete(device.id);
      const grant = { peer: candidate.peer, self: self.id, fingerprint: device.fingerprint, generation: device.generation };
      grants.set(device.id, grant);
      try { await save(); } catch {
        if (grants.get(device.id) === grant) grants.delete(device.id);
        throw Error('STORE_OFFLINE');
      }
      // Session authority never enters the persisted device grant.
      if (allowWrite && open && grants.get(device.id) === grant) writers.set(device.id, grant);
    },
    async revoked(id: string) {
      pictures.delete(id);
      full.delete(id);
      drop(id);
      void chunks.clear(id);
      speech.clear(id);
      void screen.clear(id);
      writers.delete(id);
      readers.delete(id);
      files.delete(id);
      tickets.delete(id);
      if (grants.delete(id)) await save();
    },
    async close() {
      open = false;
      pictures.clear();
      full.clear();
      permits.clear();
      writers.clear();
      readers.clear();
      files.clear();
      tickets.clear();
      server.close();
      server.closeAllConnections();
      speech.close();
      await screen.close();
      await chunks.close();
      await writes.catch(() => {});
    },
  };
}
