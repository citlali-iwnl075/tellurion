import type { PhoneUpload } from '../../../../../protocol/index';
import { call, startTransfer, type Binding, type PhoneBridge } from './link';
import { validRoom } from '../../../shared/phone/wire';
import { PHONE_CHUNK, PHONE_TRANSFER_BYTES, phoneFileName, validPhoneFile, validTransferId, validUpload, type PhoneFile } from '../../../shared/phone/files';

type Link = { bridge: PhoneBridge; target: Binding; active: () => boolean; progress: (n:number) => void };
type Resume = { handle?: { token:string; expiresAt:number; sha256?:string }; offset:number };
export type UploadDraft = Resume & { room:string; version:string; file:File; ready?:PhoneUpload };
export type DownloadDraft = Resume & { room:string; file:PhoneFile };

function requireLive(active:()=>boolean) {
  if (!active()) throw Error('OFFLINE');
}
function checkHandle(h:Resume['handle'], now=Date.now()) {
  if (!h || !validTransferId(h.token) || !Number.isSafeInteger(h.expiresAt) || h.expiresAt<=now) throw Error('EXPIRED');
  return h;
}
function base64(bytes:Uint8Array) {
  let s='';
  for (let i=0;i<bytes.length;i+=8192) s+=String.fromCharCode(...bytes.subarray(i,i+8192));
  return btoa(s);
}
async function sha256(data: Uint8Array<ArrayBuffer>) {
  const digest = await crypto.subtle.digest('SHA-256',data);
  return Array.from(new Uint8Array(digest),b=>b.toString(16).padStart(2,'0')).join('');
}

// draft stays in memory on this screen. A retry starts at the last acknowledged
// offset of the same immutable File; the server accepts only an identical replay.
export async function uploadParts({bridge,target,active,progress}:Link, draft:UploadDraft) {
  const {room,version,file}=draft;
  if (!validRoom(room) || !validTransferId(version) || !phoneFileName(file.name) ||
      !Number.isSafeInteger(file.size) || file.size<1 || file.size>PHONE_TRANSFER_BYTES) throw Error('INVALID');
  if (!draft.handle || draft.handle.expiresAt<=Date.now()) {
    const h=await startTransfer(bridge,target,{direction:'up',room,version,name:file.name,bytes:file.size},active);
    if (h?.chunk!==PHONE_CHUNK || h?.bytes!==file.size) throw Error('INVALID');
    draft.handle=checkHandle(h);
    draft.offset=0;
    draft.ready=undefined;
  }
  const handle=checkHandle(draft.handle);
  while (draft.offset<file.size) {
    requireLive(active);
    const offset=draft.offset;
    const end=Math.min(file.size,offset+PHONE_CHUNK);
    const data=new Uint8Array(await file.slice(offset,end).arrayBuffer());
    if (data.length!==end-offset) throw Error('CHANGED');
    const checksum=await sha256(data);
    const result=await call(bridge,target,active,{op:'part',token:handle.token,offset,content:base64(data)});
    if (result?.offset!==offset || result?.next!==end || result?.digest!==checksum ||
        !Number.isSafeInteger(result.expiresAt) || result.expiresAt<=Date.now()) throw Error('MISMATCH');
    if (end===file.size) {
      const sealed = result.upload;
      if (!validUpload(sealed) || sealed.token!==handle.token || sealed.name!==file.name || sealed.bytes!==file.size ||
          sealed.expiresAt!==result.expiresAt) throw Error('MISMATCH');
      draft.ready=sealed;
    }
    handle.expiresAt=result.expiresAt;
    draft.offset=end;
    progress(end);
  }
  if (!draft.ready) throw Error('INVALID');
  return draft.ready;
}

export async function downloadParts({bridge,target,active,progress}:Link,draft:DownloadDraft) {
  const {room,file}=draft;
  if (!validRoom(room) || !validPhoneFile(file) || file.bytes<1 || file.bytes>PHONE_TRANSFER_BYTES || !bridge.savePart) throw Error('INVALID');
  if (!draft.handle || draft.handle.expiresAt<=Date.now()) {
    const h=await startTransfer(bridge,target,{direction:'down',room,ref:file.ref},active);
    if (h?.chunk!==PHONE_CHUNK || h?.bytes!==file.bytes || !validTransferId(h.sha256)) throw Error('INVALID');
    draft.handle=checkHandle(h);
    draft.offset=0;
  }
  const handle=checkHandle(draft.handle);
  while (draft.offset<file.bytes) {
    const offset=draft.offset;
    const count=Math.min(file.bytes-offset,PHONE_CHUNK);
    const result=await call(bridge,target,active,{op:'part',token:handle.token,offset});
    if (result?.offset!==offset || typeof result.content!=='string' || result.content.length!==4*Math.ceil(count/3) ||
        !Number.isSafeInteger(result.expiresAt) || result.expiresAt<=Date.now()) throw Error('INVALID');
    const data=Uint8Array.from(atob(result.content),s=>s.charCodeAt(0));
    if (data.length!==count || base64(data)!==result.content || await sha256(data)!==result.digest) throw Error('MISMATCH');
    requireLive(active);
    // The native picker opens only after the full digest was checked locally.
    const ack=await bridge.savePart({ref:file.ref,name:file.name,sha256:handle.sha256!,bytes:file.bytes,offset,content:result.content});
    requireLive(active);
    if (ack?.received!==offset+count) throw Error('SAVE_FAILED');
    handle.expiresAt=result.expiresAt;
    draft.offset=offset+count;
    progress(draft.offset);
    if (draft.offset===file.bytes && typeof ack.saved==='boolean') return ack.saved;
  }
  throw Error('SAVE_FAILED');
}
