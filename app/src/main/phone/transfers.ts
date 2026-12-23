import { createHash, randomBytes, type Hash } from 'node:crypto';
import { lstat, mkdir, open, readdir, realpath, unlink, type FileHandle } from 'node:fs/promises';
import { join, relative } from 'node:path';
import type { PhoneCommand, PhoneUpload } from '../../../../protocol/index';
import { PHONE_CHUNK, PHONE_TRANSFER_BYTES, phoneFileName, validFileRef, validTransferId, validUpload, type TransferRequest } from '../../shared/phone/files';
import { validRoom } from '../../shared/phone/wire';
import { readSelectedPart, type Selection } from './files';

const IDLE = 20 * 60_000, MAX_LIFE = 2 * 60 * 60_000;
const no = (): never => { throw Error('TRANSFER_UNAVAILABLE'); };
const hex = (chunk: Buffer) => createHash('sha256').update(chunk).digest('hex');
export function parseTransfer(input: unknown): TransferRequest {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return no();
  const q = input as TransferRequest;
  const keys = Object.keys(q).sort().join(',');
  if (!validRoom(q.room)) return no();
  if (q.direction === 'down' && keys === 'direction,ref,room' && validFileRef(q.ref)) return q;
  if (q.direction === 'up' && keys === 'bytes,direction,name,room,version' &&
      phoneFileName(q.name) && Number.isSafeInteger(q.bytes) && q.bytes > 0 &&
      q.bytes <= PHONE_TRANSFER_BYTES && validTransferId(q.version)) return q;
  return no();
}

type Gate = { device: string; peer: string; room: string; channel: string; generation: number; check: () => Promise<boolean> };
type Source = { direction:'down'; selection:Selection; ref:string };
type Sink = { direction:'up'; name:string; version:string; path:string; handle?:FileHandle; hash:Hash;
  last?:{ offset:number; digest:string }; sealed?:PhoneUpload; spent?:string };
type Session = Gate & { token:string; created:number; expires:number; busy:boolean; bytes:number; offset:number; state:Source | Sink };

// Private, desktop-generated names only. No subdirectories or symlinks, no path from the peer.
async function staging(local: string) {
  const root = join(local,'phone-incoming');
  if (relative(local,await realpath(local))) return no();
  await mkdir(root,{ recursive:true, mode:0o700 });
  const stat = await lstat(root);
  if (!stat.isDirectory() || stat.isSymbolicLink() || relative(root,await realpath(root))) return no();
  return root;
}
async function remove(local: string, path: string) {
  const root = await staging(local);
  if (!/^[a-f0-9]{64}\.part$/.test(relative(root,path))) return;
  const stat = await lstat(path);
  if (stat.isFile() && !stat.isSymbolicLink() && stat.nlink === 1) await unlink(path);
}

export function transfers(local?: string) {
  const sessions = new Map<string, Session>();
  let closed = false;
  const valid = (s:Session) => !closed && sessions.get(s.token) === s && s.expires > Date.now();
  async function dispose(s: Session) {
    sessions.delete(s.token);
    if (s.state.direction === 'up') {
      await s.state.handle?.close().catch(()=>{});
      s.state.handle = undefined;
      if (local) await remove(local,s.state.path).catch(()=>{});
    }
  }
  async function clear(device?: string, room?: string, direction?: 'up'|'down') {
    const stale = [...sessions.values()].filter(s=>(!device || s.device===device) && (!room || s.room===room) &&
      (!direction || s.state.direction===direction));
    await Promise.all(stale.map(dispose));
  }
  async function sweep() {
    for (const s of sessions.values()) if (!valid(s)) await dispose(s);
    // A crash invalidates the capability. Sweep only our old staging names.
    if (!local || !await lstat(join(local,'phone-incoming')).catch(()=>null)) return;
    const root = await staging(local);
    for (const name of await readdir(root)) {
      if (!/^[a-f0-9]{64}\.part$/.test(name) || [...sessions.values()].some(s=>s.state.direction==='up' && s.state.path===join(root,name))) continue;
      const path = join(root,name);
      const info = await lstat(path).catch(()=>null);
      if (info && info.mtimeMs < Date.now()-IDLE) await remove(local,path).catch(()=>{});
    }
  }
  const timer = setInterval(()=>void sweep().catch(()=>{}),60_000);
  timer.unref();
  if (local) void sweep().catch(()=>{});

  async function begin(gate: Gate, spec: TransferRequest, selection?: Selection) {
    parseTransfer(spec);
    if (spec.room !== gate.room || !await gate.check() || closed) return no();
    const token = randomBytes(32).toString('hex');
    const created = Date.now();
    const prior = [...sessions.values()].filter(s=>s.device===gate.device && s.state.direction===spec.direction);
    if (prior.some(s=>s.busy)) return no();
    // A deliberate new transfer replaces an abandoned transfer of the same kind.
    for (const session of prior) void dispose(session);
    if (sessions.size >= 8) return no();
    let state: Source | Sink;
    let bytes: number;
    let digest: string | undefined;
    if (spec.direction === 'up') {
      if (!local) return no();
      bytes = spec.bytes;
      // Same tuple in pairing/phone.rs. The claim cannot be moved to another device, version, channel or name.
      const key=hex(Buffer.from(JSON.stringify([gate.device,gate.generation,gate.channel,spec.version,spec.name,bytes,token])));
      state = {direction:'up',name:spec.name,version:spec.version,path:join(local,'phone-incoming',key+'.part'),hash:createHash('sha256')};
    } else {
      const entry = selection?.entries.find(e=>e.public.ref===spec.ref);
      if (!selection || !entry?.digest || !entry.parts || !entry.public.bytes || entry.public.bytes > PHONE_TRANSFER_BYTES) return no();
      bytes = entry.public.bytes;
      digest = entry.digest;
      state = {direction:'down',selection,ref:spec.ref};
    }
    const s:Session = { ...gate, token, created, expires:created+IDLE, state, bytes, busy:true, offset:0 };
    sessions.set(token,s);
    try {
      if (state.direction === 'up') {
        await staging(local!);
        if (!valid(s)) return no();
        state.handle = await open(state.path,'wx+',0o600);
      }
      if (!await s.check() || !valid(s)) return no();
      return {token,bytes,chunk:PHONE_CHUNK,expiresAt:s.expires,...(digest ? {sha256:digest} : {})};
    } catch { await dispose(s); return no(); }
    finally { s.busy = false; }
  }

  async function part(input: Record<string,unknown>, peer:string, live:()=>boolean) {
    const { token,offset,content } = input;
    if (!validTransferId(token) || typeof offset !== 'number' || !Number.isSafeInteger(offset) || offset<0 || offset%PHONE_CHUNK) return no();
    const s = sessions.get(token);
    if (!s || !valid(s) || s.busy || s.peer!==peer || offset>=s.bytes || !live()) return no();
    const sink = s.state;
    const keys = Object.keys(input).sort().join(',');
    if (keys !== (sink.direction==='up' ? 'content,offset,token' : 'offset,token')) return no();
    const count = Math.min(PHONE_CHUNK,s.bytes-offset);
    const check = async () => {
      if (!valid(s) || !await s.check() || !valid(s)) { await dispose(s); return no(); }
      if (!live()) return no();
    };
    s.busy = true;
    try {
      await check();
      if (sink.direction==='down') {
        if (offset !== s.offset && offset !== s.offset-PHONE_CHUNK && !(s.offset===s.bytes && offset+count===s.bytes)) return no();
        const piece = await readSelectedPart(sink.selection,sink.ref,offset);
        await check();
        s.offset=offset+count;
        s.expires=Math.min(Date.now()+IDLE,s.created+MAX_LIFE);
        return {...piece,expiresAt:s.expires};
      }
      if (sink.spent || typeof content !== 'string' || content.length !== 4*Math.ceil(count/3)) return no();
      const data = Buffer.from(content,'base64');
      if (data.length!==count || data.toString('base64')!==content) return no();
      const digest = hex(data);
      if (sink.last?.offset===offset) {
        if (sink.last.digest!==digest) return no();
      } else {
        if (s.offset!==offset || !sink.handle || sink.sealed) return no();
        const {bytesWritten} = await sink.handle.write(data,0,data.length,offset);
        if (bytesWritten!==data.length || !valid(s)) { await dispose(s); return no(); }
        sink.last={offset,digest};
        sink.hash.update(data);
        s.offset+=count;
        s.expires=Math.min(Date.now()+IDLE,s.created+MAX_LIFE);
        if (s.offset===s.bytes) {
          try { await sink.handle.sync(); await sink.handle.close(); }
          catch { await dispose(s); return no(); }
          sink.handle=undefined;
          sink.sealed={token,name:sink.name,bytes:s.bytes,sha256:sink.hash.digest('hex'),expiresAt:s.expires};
        }
      }
      await check();
      return {offset,digest,next:s.offset,expiresAt:s.expires,...(sink.sealed ? {upload:sink.sealed} : {})};
    } finally { s.busy = false; }
  }

  async function claim(cmd:PhoneCommand, peer:string) {
    const u = cmd.upload;
    if (cmd.action!=='chat' || !u || !validUpload(u)) return no();
    const s=sessions.get(u.token);
    if (!s || s.busy || !valid(s) || s.device!==cmd.deviceId || s.generation!==cmd.generation ||
        s.peer!==peer || s.channel!==cmd.channelId || s.state.direction!=='up' || s.state.version!==cmd.version) return no();
    const sink=s.state, ticket=sink.sealed;
    if (!ticket || ticket.name!==u.name || ticket.bytes!==u.bytes || ticket.sha256!==u.sha256 ||
        ticket.expiresAt!==u.expiresAt || (sink.spent && sink.spent!==cmd.requestId)) return no();
    s.busy=true;
    try { if (!await s.check() || !valid(s)) return no(); }
    catch { s.busy=false; return no(); }
    return (committed:boolean) => {
      s.busy=false;
      if (committed) {
        sink.spent=cmd.requestId;
        if (local) void remove(local,sink.path).catch(()=>{});
      }
    };
  }

  return { begin,part,claim,clear,async close() { closed=true; clearInterval(timer); await clear(); } };
}
