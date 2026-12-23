// @vitest-environment node
import { remoteInputs } from '../src/main/remoteInput';
import { speechToText } from '@/mobile/speechLink';
import { screenLink } from '@/mobile/screenLink';
import { expect, it, vi } from 'vitest';
import { request } from 'node:https';
import { existsSync } from 'node:fs';
import { mkdir, open, readFile, realpath, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve, join } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { startLocal } from '../../protocol/local.mjs';
import { createReadStream } from 'node:fs';
import { saveAttachmentCopy } from '../src/main/attachments/saveCopy';
import { downloadParts, uploadParts, type DownloadDraft, type UploadDraft } from '@/mobile/phoneTransfer';
import { PHONE_CHUNK, PHONE_TRANSFER_BYTES } from '../src/shared/phone/files';
import { listenPhone, phonePartners, progress, roomRef } from '../src/main/phone/gateway';
import { prepareSelection } from '../src/main/phone/files';
import { createCliApprovals } from '../src/main/cliApprovals';
import { identity, phoneIdentityStatus, rebuildPhoneIdentity } from '../src/main/phone/identity';
import { resolveSelf, verifyNode } from '../src/main/phone/tailscale';
import { exportPublicKeyHex, fingerprint, generateDeviceKey, sign } from '../src/shared/pairing/devicePairing';
import { changeDrafts } from '@/mobile/draftLink';
import type { DraftAct } from '../src/shared/phone/drafts';
import { inboxIntent, pair, readProgress, readAvatar, readSection, readPhoneFile, postIntent, intentFor, writeOnce, NotSubmitted, type PhoneBridge } from '@/mobile/link';
import { PHONE_PATH, tailAddress } from '../src/shared/phone/wire';

it('requires a local Tailscale adapter and a same-user verified peer on that exact address', () => {
  for (const ip of ['0.0.0.0','127.0.0.1','10.0.1.6','100.128.1.1','100.64.2.256','100.100.100.100','100.64.02.1']) {
    expect(tailAddress(ip)).toBe(false);
  }
  const self = { ID: 'pc', UserID: 23, Online: true, TailscaleIPs: ['100.70.1.1'] };
  const status = { BackendState:'Running', Self:self, Peer:{ a:{...self,ID:'phone',TailscaleIPs:['100.70.1.2']} } };
  const adapter = [{ family:'IPv4',address:'100.70.1.1',internal:false }] as any;
  const owner = resolveSelf(status,{Tailscale:adapter},'win32');
  expect(resolveSelf(status,{utun4:adapter},'darwin')).toEqual(owner);
  expect(() => resolveSelf(status,{utun4:adapter},'win32')).toThrow();
  expect(() => resolveSelf(status,{en0:adapter},'darwin')).toThrow();
  expect(() => resolveSelf(status,{utun0:[{...adapter[0], address:'100.70.1.2'}]},'darwin')).toThrow();
  expect(() => resolveSelf(status,{Ethernet:adapter})).toThrow();
  expect(() => resolveSelf({...status,BackendState:'Stopped'},{Tailscale:adapter})).toThrow();
  const node = {StableID:'phone', User:23, Addresses:['100.70.1.2/32']};
  expect(verifyNode(owner,'100.70.1.2',status.Peer,{Node:node})).toBe('phone');
  for (const bad of [{StableID:'other'},{User:24},{Addresses:['100.70.1.3/32']},{Tags:['tag:test']}]) {
    expect(() => verifyNode(owner,'100.70.1.2',status.Peer,{Node:{...node,...bad}})).toThrow();
  }
});

it('filters out direct channels and limits a paged board to 500 task titles and statuses', async()=>{
  const called: string[] = [];
  const request = async (path: string) => {
    called.push(path);
    if (path === '/v1/channels') return {items:[{kind:'direct',id:'hidden'},{kind:'team',id:'team',name:'组',workspaceDir:'private'}]};
    const board = Array.from({length:251},()=>({title:'标题',status:'pending',description:'private',ownerId:'hidden'}));
    return {board,nextTask:called.length===2?'page/2':null};
  };
  const result = await progress({request} as unknown as Parameters<typeof progress>[0],()=>true);
  expect(called).toEqual(['/v1/channels','/v1/channels/team/collaboration','/v1/channels/team/collaboration?afterTask=page%2F2']);
  expect(result.truncated).toBe(true);
  expect(result.teams).toHaveLength(1);
  expect(result.teams[0].tasks).toHaveLength(500);
  expect(JSON.stringify(result)).not.toMatch(/private|hidden/);
});

it('only projects short plain text from the opened, shared team, never another team or a private channel', async()=>{
  const reads: string[] = [];
  const request = async (path:string) => {
    if (path === '/v1/channels') return {items:[
      {kind:'direct',id:'private'}, {kind:'team',id:'a',name:'同名'}, {kind:'team',id:'b',name:'同名'},
    ]};
    if (path.endsWith('collaboration')) return {board:[]};
    reads.push(path);
    const m = {channelId:'b', authorName:'作者',authorId:'owner',text:'正常消息',createdAt:123,replyTo:{text:'hidden quote'},deviceId:'private'};
    return {items:[m, {...m,text:'hidden attachment',attachments:[{name:'hidden'}]}, {...m,channelId:'a',text:'hidden'},
      {...m,kind:'note',text:'hidden note'}, {...m,peer:{},text:'hidden peer'}, {...m,crossTeam:{},text:'hidden cross'},
      {...m,text:'D:\\Users\\hidden\\secret.docx\n/home/hidden/token\nfile:///secret\n\\\\host\\secret\nAPI_KEY=hidden\n仍可见'},
      {...m,text:'字'.repeat(1000),authorName:'C:\\hidden'}]};
  };
  const a=roomRef('a'), b=roomRef('b');
  const project = (requested:string|undefined, shared:string[])=>progress({request} as unknown as Parameters<typeof progress>[0],
    ()=>true, undefined, undefined, { requested, shared:new Set(shared) });
  const closed=await project(undefined,[a,b]);
  expect(closed.teams.map(t=>t.room?.ref)).toEqual([a,b]);
  await project(a,[b]);
  await project(roomRef('private'),[roomRef('private')]);
  expect(reads).toEqual([]);
  const only=await project(b,[b]);
  expect(reads).toEqual(['/v1/channels/b/messages?limit=12']);
  expect(only.teams[0].room).toEqual({ref:a,shared:false});
  const lines=only.teams[1].room!.recent!;
  expect(lines).toHaveLength(3);
  expect(lines[0]).toEqual({text:'正常消息',time:123,author:'作者',own:true});
  expect(lines[1].text).toContain('仍可见');
  expect(lines[2].text).toHaveLength(600);
  expect(JSON.stringify(only)).not.toMatch(/hidden|private|secret|API_KEY|Users/);
});

it('S325b refuses stale room reads even when stable ids reappear during the request', async()=>{
  const old = roomRef('same');
  const current = roomRef('same', 9);
  expect(old).not.toBe(current);
  let incarnation: number | undefined;
  let reads = 0;
  const request = async (path: string) => {
    if (path === '/v1/channels') return {items:[{id:'same',kind:'team',name:'same',incarnation}]};
    if (path.endsWith('/collaboration')) return {board:[]};
    incarnation = 9;
    reads++;
    return {items:[]};
  };
  const read = (room:string, shared:string) => progress({request} as unknown as Parameters<typeof progress>[0],
    ()=>true, undefined, undefined, {requested:room,shared:new Set([shared])});
  await expect(read(old,old)).rejects.toThrow('DENIED');
  expect((await read(current,old)).teams[0].room).toEqual({ref:current,shared:false});
  expect(reads).toBe(1);
  expect((await read(current,current)).teams[0].room).toEqual({ref:current,shared:true,recent:[]});
});

it('offers only recognized partner marks, even outside the team roster',()=>{
  const list=[{id:'api',name:'API'},{id:'private',name:'Personal'}];
  const providers=new Map([['api','moonshot'],['private','https://private.invalid']]);
  expect(phonePartners(list,[],Date.now(),undefined,providers)).toEqual([
    {...list[0],mark:'moonshot',windows:[]},{...list[1],windows:[]},
  ]);
});

it('shows current quota windows only, marking an old reading and withholding unsubscribed data',()=>{
  const now=1_900_000_000_000;
  const row={partnerId:'aa',limitId:'aa',windowMinutes:300,usedPercent:34,observedAt:now,resetsAt:now+1000};
  const list=[{id:'aa',name:'AA'},{id:'deepseek',name:'API'}];
  const result=phonePartners(list,[
    row,{...row,observedAt:now-60000,usedPercent:100},
    {...row,windowMinutes:10080,observedAt:now-17*60000,resetsAt:null},
    {...row,limitId:'other',windowMinutes:2},{...row,windowMinutes:3,observedAt:now-3600000},
    {...row,windowMinutes:4,resetsAt:now},{...row,windowMinutes:5,observedAt:now+3600000},
  ],now,{text:'¥2.50',checkedAt:now-100});
  expect(result).toEqual([
    {...list[0],windows:[{windowMinutes:300,usedPercent:34,resetsAt:now+1000,fresh:true},
      {windowMinutes:10080,usedPercent:34,resetsAt:null,fresh:false}]},
    {...list[1],windows:[],balance:{text:'¥2.50',checkedAt:now-100}}]);
});

it('keeps team names after the task budget has been used up',async()=>{
  const request=async(path:string)=>path==='/v1/channels' ?
    {items:Array.from({length:90},(_,i)=>({kind:'team',id:'ch'+i,name:'团队'+i}))} :
    {board:Array.from({length:500},()=>({title:'测试',status:'pending'}))};
  const result=await progress({request} as unknown as Parameters<typeof progress>[0],()=>true);
  expect(result.truncated).toBe(true);
  expect(result.teams).toHaveLength(90);
  expect(result.teams.at(-1)?.name).toBe('团队89');
});

// The opt-in run exercises both directions at the real limit with fixed-size buffers.
const fullSize = process.env.TEST_PHONE_LARGE === '1';

function loopbackSender(port:()=>number,sent:string[]) {
  return function send(body: string, pin: string, path = PHONE_PATH) {
    return new Promise<{body:string}>((resolve,reject)=>{
      const req = request({host:'127.0.0.1',port:port(),path,method:'POST',agent:false,
        rejectUnauthorized:false, headers:{'Content-Type':'application/json'}},res=>{
        let text = '';
        res.on('data',chunk=>text+=chunk);
        res.on('end',()=>res.statusCode===200 ? resolve({body:text}) : reject(Error('DENIED')));
      });
      req.on('error',reject);
      req.on('socket',sock=>sock.once('secureConnect',()=>{
        const cert = (sock as import('node:tls').TLSSocket).getPeerCertificate();
        if (cert.fingerprint256.replaceAll(':','').toLowerCase().slice(0,32)!==pin) return req.destroy(Error('PIN'));
        if (body.length < 16384) sent.push(body);
        req.end(body);
      }));
    });
  }
}

const exe = process.env.TELLURION_EXE || resolve('../service/target/debug/tellurion-service' + (process.platform === 'win32' ? '.exe' : ''));
it.skipIf(!['win32', 'darwin'].includes(process.platform) || !existsSync(exe))('TLS on loopback + real local service: explicit approval, single proof, catch-up and revocation', async () => {
  // macOS temp folders sit behind a symlink, which upload staging refuses on purpose.
  const dir = await realpath(await mkdtemp(join(tmpdir(),'tellurion-phone-')));
  let c = await startLocal(exe,dir,{demo:true});
  const vault = { isEncryptionAvailable:()=>true, encryptString:(value:string)=>Buffer.from(value), decryptString:(data:Buffer)=>data.toString() };
  let listener: Awaited<ReturnType<typeof listenPhone>> | undefined;
  try {
    const store = await identity(dir,vault);
    let peer = 'phone';
    const network = {self:{address:'127.0.0.1',id:'pc',user:23},verify:async()=>peer};
    await expect(listenPhone(c,{...network,self:{...network.self,address:'0.0.0.0'}},store,0)).rejects.toThrow('DENIED');
    listener = await listenPhone(c,network,store,0);
    const pc = {address:'100.70.1.1',pin:store.pin};
    const keys = await generateDeviceKey();
    const publicKey = await exportPublicKeyHex(keys.publicKey);
    const fp = await fingerprint(publicKey);
    const sent: string[] = [];
    const send=loopbackSender(()=>listener!.port,sent);
    const bridge: PhoneBridge = {key:async()=>({publicKey,platform:'android',fingerprint:fp}),
      sign:async({message})=>({signature:await sign(keys.privateKey,message)}),exchange:({body,pin})=>send(body,pin)};
    const active = () => true;
    await expect(pair(bridge,{...pc,pin:'f'.repeat(32)},'00000000',active)).rejects.toThrow('PIN');
    expect(sent).toEqual([]);
    await expect(send('{}',pc.pin,'/v1/channels')).rejects.toThrow('DENIED');
    await expect(send('{"op":"stop"}',pc.pin)).rejects.toThrow('DENIED');
    const canceled = await c.request('/v1/pairings','POST',{});
    await c.request(`/v1/pairings/${canceled.inviteId}/decision`,'POST',{allow:false,fingerprint:null});
    await expect(pair(bridge,pc,canceled.code,active)).rejects.toThrow('DENIED');
    const invite = await c.request('/v1/pairings','POST',{});
    const target = await pair(bridge,pc,invite.code,active);
    await expect(readProgress(bridge,target,active)).rejects.toThrow();
    const {device} = await c.request(`/v1/pairings/${invite.inviteId}/decision`,'POST',{allow:true,fingerprint:fp});
    await listener.decided(invite.inviteId,device);
    let stale = '';
    const capture: PhoneBridge = {...bridge, async exchange(input) {
      if (JSON.parse(input.body).op==='progress') { stale=input.body; throw Error('LOST'); }
      return bridge.exchange(input);
    }};
    await expect(readProgress(capture,target,active)).rejects.toThrow('LOST');
    const first = await readProgress(bridge,target,active);
    await expect(send(stale,pc.pin)).rejects.toThrow('DENIED');
    const oldProof = sent.at(-1)!;
    await expect(send(oldProof,pc.pin)).rejects.toThrow();
    peer='wrong-node';
    await expect(readProgress(bridge,first.binding,active)).rejects.toThrow();
    peer='phone';
    expect(first.data.teams.every(t=>!t.lanes)).toBe(true);
    const access = {deviceId:device!.id, generation:device!.generation, allow:true};
    const challengeBody = JSON.stringify({op:'writeChallenge',fingerprint:fp});
    await expect(send(challengeBody,pc.pin)).rejects.toThrow();
    expect(()=>listener!.setAccess({...access,generation:2})).toThrow();
    const chat = { ...access, room:roomRef('general') };
    const openRoom = async () => (await readProgress(bridge, first.binding, active, chat.room)).data.teams
      .find(team => team.room?.ref === chat.room)!.room!;
    expect(await openRoom()).toEqual({ref:chat.room, shared:false});
    listener.setAccess(chat);
    expect((await openRoom()).recent).toBeDefined();
    expect((await readProgress(bridge,first.binding,active)).data.teams.every(t => !t.room?.recent)).toBe(true);
    await expect(send(challengeBody,pc.pin)).rejects.toThrow();
    const withdraw = { ...bridge, async sign(args: { message: string }) {
      listener!.setAccess({...chat,allow:false});
      return bridge.sign(args);
    }};
    await expect(readProgress(withdraw,first.binding,active,chat.room)).rejects.toThrow();
    expect((await openRoom()).recent).toBeUndefined();
    listener.setAccess(chat);
    listener.setAccess(access);
    const lanes=(await readProgress(bridge,first.binding,active)).data.teams.flatMap(t=>t.lanes??[]);
    const lane=lanes.find(l=>l.channelId==='general' && l.partnerId==='codex')!;
    const intent=intentFor(lane,'send','本机测试：第一行\n第二行 💡');
    let lost='';
    const drop:PhoneBridge={...bridge, async exchange(args) {
      const result=await bridge.exchange(args);
      if (JSON.parse(args.body).op==='write') { lost=args.body; throw Error('ACK_LOST'); }
      return result;
    }};
    await expect(writeOnce(drop,first.binding,intent,active)).rejects.toThrow('ACK_LOST');
    await expect(send(lost,pc.pin)).rejects.toThrow();
    expect((await writeOnce(bridge,first.binding,intent,active)).duplicate).toBe(true);
    await expect(writeOnce(bridge,first.binding,{...intent,requestId:randomUUID()},active)).rejects.toThrow(NotSubmitted);
    const during:PhoneBridge={...bridge, async sign(args) {
      listener!.setAccess({...access,allow:false});
      return bridge.sign(args);
    }};
    await expect(writeOnce(during,first.binding,intent,active)).rejects.toThrow();
    await expect(send(challengeBody,pc.pin)).rejects.toThrow();
    listener.setAccess(access);
    await listener.close();
    const channel = (await c.request('/v1/channels')).items.find(ch=>ch.kind==='team')!;
    await c.request(`/v1/channels/${channel.id}/tasks`,'POST',{requestId:randomUUID(),title:'Catch up',description:'never expose'});
    let models=true;
    const boxed: unknown[] = [];
    const drafting = { list:(channel:string)=>channel==='general' ? [{id:randomUUID(),text:'等着',to:['codex']}] : [],
      run:async(...args:unknown[])=>{ boxed.push(args); return true; } };
    listener=await listenPhone(c,network,await identity(dir,vault),0,undefined,{
      local:dir, drafting, dispatchEnabled:()=>models, balance:()=>({text:'¥12.30',checkedAt:Date.now()-200}),
    });
    await expect(send(oldProof,pc.pin)).rejects.toThrow();
    await expect(send(challengeBody,pc.pin)).rejects.toThrow();
    expect(await openRoom()).toEqual({ref:chat.room, shared:false});
    const after = await readProgress(bridge,first.binding,active);
    expect(after.data.compose).toBeUndefined();
    expect(JSON.stringify(after.data)).not.toMatch(/12\.30|recipientIds|channelId/);
    expect(after.data.teams.flatMap(t=>t.tasks)).toContainEqual({title:'Catch up',status:'pending'});
    expect(JSON.stringify(after.data)).not.toContain('never expose');
    await expect(readProgress(capture,first.binding,active)).rejects.toThrow('LOST');
    await c.request(`/v1/devices/${device!.id}/revoke`,'POST',{expectedGeneration:device!.generation});
    await expect(send(stale,pc.pin)).rejects.toThrow('DENIED');
    await expect(readProgress(bridge,first.binding,active)).rejects.toThrow();
    await listener.revoked(device!.id);
    const next = await c.request('/v1/pairings','POST',{});
    const rejoined = await pair(bridge,pc,next.code,active);
    const again = await c.request(`/v1/pairings/${next.inviteId}/decision`,'POST',{allow:true,fingerprint:fp});
    await listener.decided(next.inviteId,again.device,true);
    expect(listener.state.writers).toEqual([again.device!.id]);
    await expect(readProgress(bridge,first.binding,active)).rejects.toThrow('MISMATCH');
    const binding=(await readProgress(bridge,rejoined,active)).binding;
    expect(binding.generation).toBeGreaterThan(first.binding.generation);
    expect((await readProgress(bridge,binding,active)).data.teams.some(t=>t.lanes?.length)).toBe(true);
    models = false;
    const saved = (await readProgress(bridge,binding,active)).data;
    expect(saved.compose?.dispatchEnabled).toBe(false);
    expect(saved.teams.some(t=>t.lanes)).toBe(false);
    expect(saved.partners?.find(p=>p.id==='deepseek')?.balance?.text).toBe('¥12.30');
    expect(saved.partners?.map(p=>p.id)).toContain('claude');
    const create = postIntent({channelId:null,version:saved.compose!.createVersion,recipientIds:['claude','codex'],text:'手机第一条。只保存'},false);
    const count = async()=>(await c.request('/v1/channels')).items.filter(t=>t.kind==='team').length;
    const before=await count();
    // Same device, same signed intent with a fresh nonce, after deletion.
    // A final refusal must not be treated as a lost ACK or recreate the room.
    const retired = postIntent({channelId:null,version:saved.compose!.createVersion,recipientIds:['codex'],text:'试删'},false);
    expect((await writeOnce(bridge,binding,retired,active)).duplicate).toBe(false);
    const toRemove = (await c.request('/v1/channels')).items.find(t=>t.kind==='team' && t.name==='试删')!;
    await c.request(`/v1/teams/${toRemove.teamId}`,'DELETE',{requestId:randomUUID(),expectedRevision:toRemove.revision!});
    await expect(writeOnce(bridge,binding,retired,active)).rejects.toThrow(NotSubmitted);
    expect(await count()).toBe(before);
    await expect(writeOnce(bridge,binding,{...create,dispatch:true},active)).rejects.toThrow(NotSubmitted);
    await expect(writeOnce(bridge,binding,{...create,recipientIds:['unknown']},active)).rejects.toThrow(NotSubmitted);
    await expect(writeOnce(bridge,binding,{...create,recipientIds:['claude','claude']},active)).rejects.toThrow(NotSubmitted);
    await expect(writeOnce(bridge,binding,intent,active)).rejects.toThrow(NotSubmitted);
    expect(await count()).toBe(before);
    const changed:PhoneBridge={...bridge, async exchange(args) {
      const payload=JSON.parse(args.body);
      if(payload.op==='write') payload.recipientIds=['codex'];
      return bridge.exchange({...args,body:JSON.stringify(payload)});
    }};
    await expect(writeOnce(changed,binding,create,active)).rejects.toThrow();
    expect(await count()).toBe(before);
    await expect(writeOnce(drop,binding,create,active)).rejects.toThrow('ACK_LOST');
    expect((await writeOnce(bridge,binding,create,active)).duplicate).toBe(true);
    await expect(writeOnce(bridge,binding,{...create,text:'不同内容'},active)).rejects.toThrow(NotSubmitted);
    expect(await count()).toBe(before+1);
    const created = (await readProgress(bridge,binding,active)).data.teams.find(t=>t.name==='手机第一条')!;
    expect(created.room?.shared).toBe(false);
    const chatRoom=created.chat!;
    expect(chatRoom.members.map(m=>m.id)).toEqual(['claude','codex']);
    const channelId=chatRoom.channelId;
    const chatPost=postIntent({channelId,version:chatRoom.version,recipientIds:['claude'],text:'第二条。仍不派工'},false);
    await expect(writeOnce(bridge,binding,{...chatPost,recipientIds:['gemini']},active)).rejects.toThrow(NotSubmitted);
    expect((await writeOnce(bridge,binding,chatPost,active)).duplicate).toBe(false);
    const messages=(await c.request(`/v1/channels/${channelId}/messages?limit=12`)).items;
    expect(messages.map(m=>m.text)).toEqual([create.text,chatPost.text]);
    expect(messages.every(m=>m.deviceId===binding.deviceId)).toBe(true);
    expect((await c.request(`/v1/channels/${channelId}/activities`)).every(r=>!r.runId && r.queued===0)).toBe(true);
    // Stream an attachment without creating a file in the workspace, lose a part ACK,
    // verify the PC accepts the identical retry, then lose the signed message ACK.
    const room = created.room!.ref;
    const permit = {deviceId:binding.deviceId,generation:binding.generation,scope:'upload' as const,room,allow:true};
    const size = fullSize ? PHONE_TRANSFER_BYTES : 3*PHONE_CHUNK+13;
    const source = (start:number,end:number) => new Uint8Array(end-start).fill((start / PHONE_CHUNK) % 251);
    const file = { name:'离线.pdf', size, slice:(a:number,b:number)=>new Blob([source(a,b)]) } as File;
    const draft:UploadDraft={room,version:chatRoom.version,file,offset:0};
    const transfer={target:binding,bridge,active,progress:()=>{}};
    await expect(uploadParts(transfer,draft)).rejects.toThrow();
    listener.setAccess(permit);
    expect((await readProgress(bridge,binding,active,room)).data.teams.find(t=>t.room?.ref===room)?.room?.upload).toBe(true);
    await expect(uploadParts(transfer,{...draft,room:roomRef('general')})).rejects.toThrow();
    const lostPart:PhoneBridge={...bridge,exchange:async input=>{
      const result=await bridge.exchange(input);
      if(JSON.parse(input.body).offset===PHONE_CHUNK) throw Error('ACK_LOST');
      return result;
    }};
    await expect(uploadParts({...transfer,bridge:lostPart},draft)).rejects.toThrow('ACK_LOST');
    expect(draft.offset).toBe(PHONE_CHUNK);
    const upload=await uploadParts(transfer,draft);
    expect(upload.bytes).toBe(size);
    const digest=createHash('sha256');
    for(let at=0; at<size; at+=PHONE_CHUNK) digest.update(source(at,Math.min(at+PHONE_CHUNK,size)));
    expect(upload.sha256).toBe(digest.digest('hex'));
    const attached=postIntent({channelId,version:chatRoom.version,recipientIds:['claude'],text:'',upload},false);
    await expect(writeOnce(bridge,binding,{...attached,channelId:'general'},active)).rejects.toThrow(NotSubmitted);
    await expect(writeOnce(bridge,binding,{...attached,upload:{...upload,name:'wrong.pdf'}},active)).rejects.toThrow(NotSubmitted);
    await expect(writeOnce(drop,binding,attached,active)).rejects.toThrow('ACK_LOST');
    expect((await writeOnce(bridge,binding,attached,active)).duplicate).toBe(true);
    await expect(writeOnce(bridge,binding,{...attached,requestId:randomUUID()},active)).rejects.toThrow(NotSubmitted);
    const posted=(await c.request(`/v1/channels/${channelId}/messages?limit=12`)).items;
    expect(posted).toHaveLength(3);
    expect(posted[2].attachments?.[0]).toMatchObject({name:upload.name,bytes:upload.bytes});
    const id=posted[2].attachments![0].id;
    if (fullSize) await expect(c.attachmentContent(id)).rejects.toThrow();
    else expect(createHash('sha256').update(await c.attachmentContent(id)).digest('hex')).toBe(upload.sha256);
    await expect(c.attachmentContent(id,1)).rejects.toThrow();
    const copy=join(dir,'saved.pdf');
    expect(await saveAttachmentCopy(c,id,async()=>copy)).toBe(true);
    const savedContent=createHash('sha256');
    for await (const block of createReadStream(copy)) savedContent.update(block);
    expect(savedContent.digest('hex')).toBe(upload.sha256);
    const nextDraft={room,version:chatRoom.version,file:new File(['test'],'test.txt'),offset:0};
    const revoking=await uploadParts(transfer,nextDraft);
    listener.setAccess({...permit,allow:false});
    await expect(writeOnce(bridge,binding,{...attached,requestId:randomUUID(),upload:revoking},active)).rejects.toThrow(NotSubmitted);
    expect((await c.request(`/v1/channels/${channelId}/messages?limit=12`)).items).toHaveLength(3);
    const createdTeam=(await c.request('/v1/channels')).items.find(t=>t.id===channelId)!;
    await c.request(`/v1/teams/${createdTeam.teamId}`,'PATCH',{requestId:randomUUID(),memberIds:['claude']});
    await expect(writeOnce(bridge,binding,{...chatPost,requestId:randomUUID()},active)).rejects.toThrow(NotSubmitted);
    models=true;
    await expect(writeOnce(bridge,binding,{...chatPost,requestId:randomUUID()},active)).rejects.toThrow(NotSubmitted);
    const roomNow = (await readProgress(bridge,binding,active)).data.teams.find(t=>t.chat?.channelId===channelId)!;
    const generalNow = (await readProgress(bridge,binding,active)).data.teams.find(t=>t.chat?.channelId==='general')!;
    const named = postIntent({channelId:'general',version:generalNow.chat!.version,recipientIds:['codex'],text:'发送给一位'},true);
    expect((await writeOnce(bridge,binding,named,active)).duplicate).toBe(false);
    expect((await writeOnce(bridge,binding,named,active)).duplicate).toBe(true);
    // S485: the draft box needs write access and a shared room, checks the roster and never upgrades a stale one.
    const hold:DraftAct={act:'hold',id:randomUUID(),text:'忙完再看',to:['codex'],version:generalNow.chat!.version};
    const general=roomRef('general');
    const reading={deviceId:binding.deviceId,generation:binding.generation,room:general,allow:true};
    const roomDrafts=async()=>(await readProgress(bridge,binding,active,general,{})).data.teams.find(t=>t.room?.ref===general)!.room!.drafts;
    expect(await roomDrafts()).toBeUndefined();
    await expect(changeDrafts(bridge,binding,general,hold,active)).rejects.toThrow('DENIED');
    listener.setAccess(reading);
    expect((await roomDrafts())?.[0]?.text).toBe('等着');
    expect(await changeDrafts(bridge,binding,general,hold,active)).toBe(true);
    const codexName=generalNow.chat!.members.find(m=>m.id==='codex')!.name;
    expect(boxed).toEqual([['general',hold,['@'+codexName]]]);
    await expect(changeDrafts(bridge,binding,general,{...hold,version:'0'.repeat(64)},active)).rejects.toThrow('DENIED');
    await expect(changeDrafts(bridge,binding,general,{...hold,to:['unknown']},active)).rejects.toThrow('DENIED');
    models=false;
    expect(await roomDrafts()).toBeUndefined();
    await expect(changeDrafts(bridge,binding,general,hold,active)).rejects.toThrow('DENIED');
    models=true;
    listener.setAccess({...reading,allow:false});
    expect(boxed).toHaveLength(1);
    expect(roomNow.chat!.members.map(m=>m.id)).toEqual(['claude']);
    expect((await c.request(`/v1/channels/${channelId}/activities`)).every(r=>!r.runId && r.queued===0)).toBe(true);

    listener.setAccess({deviceId:binding.deviceId,generation:binding.generation,allow:false});
    await expect(send(challengeBody,pc.pin)).rejects.toThrow();

    // Restart with an inert provider fixture so a real run waits for a CLI approval.
    await listener.close();
    await c.stop();
    const path=join(dir,'wait.mjs');
    await writeFile(path,'process.stdin.resume();setTimeout(()=>process.exit(1),30000);');
    c=await startLocal(exe,dir,{demo:true,providers:{claude:{path,model:'test'}}});
    expect((await c.request(`/v1/channels/${channelId}/activities`)).every(r=>!r.runId && r.queued===0)).toBe(true);
    const api=c.request as (path:string,method?:string,body?:unknown)=>Promise<any>;
    let registered!: Promise<unknown>;
    const waiter=createCliApprovals({send:(...args)=>registered=api(...args)});
    try {
      let withdraw=false;
      const service={request:(async (route:string,method?:string,body?:unknown)=>{
        const reply=await api(route,method,body);
        if (withdraw && route==='/v1/device/write') {
          // The local transaction committed, but the desktop revoked access before delivery.
          listener!.setAccess({deviceId:binding.deviceId,generation:binding.generation,allow:false});
        }
        return reply;
      }) as typeof c.request};
      listener=await listenPhone(service,network,await identity(dir,vault),0,waiter.forPhone);
      await api('/v1/channels/general/messages','POST',{requestId:randomUUID(),recipientIds:['claude'],text:'fixture'});
      let runId='';
      for(let i=0;i<150 && !runId;i++){
        const rows=await api('/v1/channels/general/activities');
        runId=rows.find((a:{partnerId:string;phase:string})=>a.partnerId==='claude' && a.phase==='running')?.runId;
        if(!runId) await new Promise(r=>setTimeout(r,20));
      }
      expect(runId).toBeTruthy();
      for(const action of ['allow','deny'] as const){
        const pending=waiter.ask({runId,operation:'command',summary:'执行命令\nprivate-argument\n\n工作目录：D:/private-path'});
        await registered;
        const grant={deviceId:binding.deviceId,generation:binding.generation};
        listener.setAccess({...grant,allow:false});
        expect(JSON.stringify((await readProgress(bridge,binding,active)).data)).not.toMatch(/approvals|private-/);
        listener.setAccess({...grant,allow:true});
        const snapshot=(await readProgress(bridge,binding,active)).data;
        expect(JSON.stringify(snapshot)).not.toContain('private-');
        const row=snapshot.teams.flatMap(t=>t.lanes??[]).find(l=>l.runId===runId)!;
        expect(row.approvals).toHaveLength(1);
        const card=row.approvals![0];
        expect(card.hint).toBe('command');
        const choice=intentFor(row,action,'',card);
        await expect(writeOnce(bridge,binding,{...choice,approval:{...card,hint:'test'}},active)).rejects.toThrow(NotSubmitted);
        expect((await writeOnce(bridge,binding,choice,active)).duplicate).toBe(false);
        expect(await pending).toBe(action==='allow'?'allowed':'denied');
        await expect(writeOnce(bridge,binding,choice,active)).rejects.toThrow(NotSubmitted);
        expect(JSON.stringify((await readProgress(bridge,binding,active)).data)).not.toContain(card.id);
      }
      const last=waiter.ask({runId,operation:'command',summary:'执行命令\ngit status\n\n工作目录：D:/private-path'});
      await registered;
      const rows=(await readProgress(bridge,binding,active)).data.teams.flatMap(t=>t.lanes??[]);
      const current=rows.find(row=>row.runId===runId)!;
      expect(current.approvals![0].hint).toBe('git-status');
      withdraw=true;
      const choice=intentFor(current,'allow','',current.approvals![0]);
      await expect(writeOnce(bridge,binding,choice,active)).rejects.toThrow(NotSubmitted);
      expect(await last).toBe('cancelled');
    } finally { waiter.dispose(); }
  } finally {
    await listener?.close();
    await c.stop();
    await rm(dir,{recursive:true,force:true,maxRetries:5});
  }
},fullSize ? 240000 : 30000);

it.skipIf(process.platform !== 'win32' || !existsSync(exe))('keeps file grants per device and team even across lost, replaced and revoked proofs',async()=>{
  const dir=await mkdtemp(join(tmpdir(),'tellurion-files-'));
  const serviceDir=join(dir,'service');
  await mkdir(serviceDir);
  const c=await startLocal(exe,serviceDir,{demo:true});
  let listener: Awaited<ReturnType<typeof listenPhone>> | undefined;
  try {
    const root=await realpath(await mkdir(join(dir,'project'),{recursive:true}) as string);
    const path=join(root,'报告.md');
    await writeFile(path,'报告🌲');
    const ctx={validate:()=>({ok:true as const,path:root}),userData:serviceDir};
    const vault={isEncryptionAvailable:()=>true,encryptString:(v:string)=>Buffer.from(v),decryptString:(b:Buffer)=>b.toString()};
    const store=await identity(serviceDir,vault);
    let peer='unit-one';
    const net={self:{address:'127.0.0.1',id:'pc',user:123},verify:async()=>peer};
    let canRun=false;
    listener=await listenPhone(c,net,store,0,undefined,{dispatchEnabled:()=>canRun});
    const pc={address:'100.70.10.1',pin:store.pin};
    const sent:string[]=[];
    const send=loopbackSender(()=>listener!.port,sent);
    const active=()=>true;
    async function device(name:string) {
      const keys=await generateDeviceKey();
      const publicKey=await exportPublicKeyHex(keys.publicKey);
      const fp=await fingerprint(publicKey);
      const bridge:PhoneBridge={key:async()=>({publicKey,platform:'android',fingerprint:fp}),
        sign:async({message})=>({signature:await sign(keys.privateKey,message)}),exchange:({body,pin})=>send(body,pin)};
      peer=name;
      const invite=await c.request('/v1/pairings','POST',{});
      const wait=await pair(bridge,pc,invite.code,active);
      const {device:d}=await c.request(`/v1/pairings/${invite.inviteId}/decision`,'POST',{allow:true,fingerprint:fp});
      await listener!.decided(invite.inviteId,d);
      const {binding}=await readProgress(bridge,wait,active);
      return {bridge,binding,access:{deviceId:d!.id,generation:d!.generation,allow:true},name};
    }
    const other=await device('unit-two');
    const one=await device('unit-one');
    const all={...one.access,all:true as const};
    expect(()=>listener!.setAccess({...all,generation:all.generation+1})).toThrow();
    await listener.setAccess(all);
    await listener.close();
    const face='data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/a9sAAAAASUVORK5CYII=';
    listener=await listenPhone(c,net,await identity(serviceDir,vault),0,undefined,{
      local:serviceDir,dispatchEnabled:()=>canRun,faces:async()=>({codex:face,claude:'https://private.invalid/image'}),
    });
    expect(listener.state.full).toEqual([one.access.deviceId]);
    const {team}=await c.request('/v1/teams','POST',{requestId:randomUUID(),name:'同名',memberIds:['codex'],firstMessage:null,nicknames:null});
    const folder=(dir:string)=>c.request(`/v1/teams/${team.teamId}/workspace`,'PUT',{requestId:randomUUID(),dir,mode:'ask'});
    await folder(root);
    const room=roomRef(team.id), refOther=roomRef('general');
    const access={...one.access,room,files:true as const};
    const list=async (who=one)=>{
      peer=who.name;
      const result=await readProgress(who.bridge,who.binding,active,room);
      return result.data.teams.find(t=>t.room?.ref===room)!.room!;
    };
    const snapshot=(await readProgress(one.bridge,one.binding,active,room,{})).data;
    const teamView=snapshot.teams.find(t=>t.room?.ref===room)!;
    const broad=teamView.room!;
    const faceHash=snapshot.partners!.find(p=>p.id==='codex')!.avatar!;
    expect(snapshot.partners!.find(p=>p.id==='claude')).toMatchObject({mark:'anthropic'});
    expect(snapshot.partners!.find(p=>p.id==='codex')).toMatchObject({mark:'openai',avatar:faceHash});
    expect(faceHash).toMatch(/^[a-f0-9]{64}$/);
    expect(JSON.stringify(snapshot)).not.toMatch(/avatarKey|base64|private.invalid/);
    expect(teamView.faces).toMatchObject([{id:'codex',avatar:faceHash}]);
    expect(broad.members).toMatchObject([{id:'codex',avatar:faceHash}]);
    await expect(readAvatar(one.bridge,other.binding,active,faceHash)).rejects.toThrow();
    expect(await readAvatar(one.bridge,one.binding,active,faceHash)).toBe(face);
    const count=sent.length;
    expect(await readAvatar(one.bridge,one.binding,active,faceHash)).toBe(face);
    expect(sent.length).toBe(count);
    peer=other.name;
    await expect(send(sent.at(-1)!,pc.pin)).rejects.toThrow();
    expect((await readProgress(other.bridge,other.binding,active)).data.teams.find(t=>t.room?.ref===room)?.faces).toBeUndefined();
    peer=one.name;
    expect(broad).toMatchObject({shared:true,upload:true,sections:['tasks','submissions','memory','usage']});
    expect(broad.members).toBeDefined();
    expect(broad.history).toBeDefined();
    expect(broad.files).toBeUndefined();
    expect(listener.state.fileShares).toEqual([]);
    expect((await list(other)).sections).toBeUndefined();
    peer=one.name;
    await readSection(one.bridge,one.binding,active,room,'tasks');
    await listener.setAccess({...all,allow:false});
    await expect(readSection(one.bridge,one.binding,active,room,'tasks')).rejects.toThrow();
    expect((await list()).shared).toBe(false);
    await listener.close();
    listener=await listenPhone(c,net,await identity(serviceDir,vault),0,undefined,{dispatchEnabled:()=>canRun});
    expect(listener.state.full).toEqual([]);
    expect((await readProgress(one.bridge,one.binding,active)).data.compose).toBeUndefined();
    const choose=()=>listener!.offerFiles(access, ch=>prepareSelection(ch,ctx,[path]));
    expect((await list()).files).toBeUndefined();
    // Download a synthetic file including an interrupted chunk. The device only
    // acknowledges verified chunks. Another device and a revoked ticket fail.
    const big=join(root,'长视频.mp4');
    const size = fullSize ? PHONE_TRANSFER_BYTES : 4*1024*1024+17;
    const handle=await open(big,'wx');
    try { await handle.truncate(size); await handle.write(Buffer.from([127]),0,1,size-1); }
    finally { await handle.close(); }
    await listener.offerFiles(access, ch=>prepareSelection(ch,ctx,[big]));
    const grant=await list();
    expect(grant.chunked).toBe(true);
    const large=grant.files![0];
    const partial:DownloadDraft={room,file:large,offset:0};
    const hash=createHash('sha256');
    let received=0;
    let lose=true;
    const interrupted:PhoneBridge={...one.bridge,exchange:async input=>{
      const result=await one.bridge.exchange(input);
      if(lose && JSON.parse(input.body).offset===PHONE_CHUNK){lose=false;throw Error('LOST');}
      return result;
    }, savePart:async x=>{
      if (x.offset!==received) throw Error('DUPLICATE');
      const piece=Buffer.from(x.content,'base64');
      hash.update(piece);
      received+=piece.length;
      if (received!==size) return {received};
      expect(piece.at(-1)).toBe(127);
      expect(hash.digest('hex')).toBe(x.sha256);
      return {received,saved:true};
    }};
    const stream={target:one.binding,bridge:interrupted,active,progress:()=>{}};
    await expect(downloadParts(stream,partial)).rejects.toThrow('LOST');
    expect(partial.offset).toBe(PHONE_CHUNK);
    peer=other.name;
    await expect(downloadParts(stream,partial)).rejects.toThrow();
    peer=one.name;
    expect(await downloadParts(stream,partial)).toBe(true);
    expect(received).toBe(size);
    listener.setAccess({...access,allow:false});
    await expect(send(JSON.stringify({op:'part',token:partial.handle!.token,offset:size-(size%PHONE_CHUNK)}),pc.pin)).rejects.toThrow();
    await expect(listener.offerFiles({...access,generation:2},async()=>null)).rejects.toThrow();
    expect(()=>listener!.setAccess(access)).toThrow();
    await choose();
    const info=await list();
    expect(info.shared).toBe(false);
    expect(info.fileCount).toBe(1);
    const file=info.files![0]!;
    expect(Object.keys(file).sort()).toEqual(['bytes','name','ref']);
    expect(file.name).toBe('报告.md');
    const collapsed=await readProgress(one.bridge,one.binding,active);
    expect(JSON.stringify(collapsed.data)).not.toContain('报告.md');
    expect(JSON.stringify(info)).not.toMatch(/project|[🌲]/u);
    const download=(who=one,dest=room,f=file)=>{
      peer=who.name;
      return readPhoneFile(who.bridge,who.binding,dest,f,active);
    };
    expect(Buffer.from((await download()).data).toString()).toBe('报告🌲');
    const oldFile=sent.at(-1)!;
    await expect(send(oldFile,pc.pin)).rejects.toThrow();
    await expect(send(JSON.stringify({...JSON.parse(oldFile),path}),pc.pin)).rejects.toThrow();
    await expect(download(one,refOther)).rejects.toThrow();
    listener.setAccess(other.access);
    listener.setAccess({...other.access,room});
    expect((await list(other)).files).toBeUndefined();

    // Profiles and history are independent grants. Neither the global write
    // switch nor a previously shared 12-line excerpt upgrades to a full history.
    const shared={...one.access,room};
    const scope={...shared,scope:'history' as const};
    expect(()=>listener!.setAccess(scope)).toThrow();
    listener.setAccess(shared);
    const compact=async (who=one,cursor?:string,destination=room) => {
      peer=who.name;
      const result=await readProgress(who.bridge,who.binding,active,destination,{cursor});
      return result.data.teams.find(t=>t.room?.ref===destination)!.room!;
    };
    // S453: signed, per-device, per-room lazy reads. No dispatch or history grant needed.
    const fixture453 = new (await import('node:sqlite')).DatabaseSync(join(serviceDir,'tellurion.sqlite'));
    try {
      const add=fixture453.prepare('INSERT INTO team_memory(id,team_id,text,created_at,updated_at) VALUES(?,?,?,?,?)');
      for (let i=0;i<31;i++) add.run('note'+i,team.teamId,i===30?'password: hidden':'note '+i,i,i);
    } finally { fixture453.close(); }
    const memory={...shared,scope:'memory' as const};
    const read=(cursor?:string)=>readSection(one.bridge,one.binding,active,room,'memory',cursor);
    expect((await compact()).sections).toBeUndefined();
    await expect(read()).rejects.toThrow();
    listener.setAccess(memory);
    const advertised=await compact();
    expect(advertised.sections).toEqual(['memory']);
    expect(JSON.stringify(advertised)).not.toContain('note 12');
    const notesPage=await read();
    expect(notesPage.items).toHaveLength(30);
    expect(notesPage.items[0]).toMatchObject({text:'\u2026',clipped:true});
    expect(notesPage.next).toBeTruthy();
    expect((await read(notesPage.next)).items.map(m=>m.text)).toEqual(['note 0']);
    await expect(send(sent.at(-1)!,pc.pin)).rejects.toThrow();
    await expect(readSection(one.bridge,one.binding,active,refOther,'memory')).rejects.toThrow();
    await expect(readSection(one.bridge,one.binding,active,room,'tasks')).rejects.toThrow();
    peer=other.name;
    await expect(readSection(other.bridge,other.binding,active,room,'memory')).rejects.toThrow();
    peer=one.name;
    const revokeDuringProof:PhoneBridge={...one.bridge,sign:async input=>{
      listener!.setAccess({...memory,allow:false});
      listener!.setAccess(memory);
      return one.bridge.sign(input);
    }};
    await expect(readSection(revokeDuringProof,one.binding,active,room,'memory')).rejects.toThrow();
    await expect(read(notesPage.next)).rejects.toThrow();
    listener.setAccess({...memory,allow:false});
    await expect(read()).rejects.toThrow();
    for (const section of ['tasks','submissions','usage'] as const) {
      listener.setAccess({...shared,scope:section});
      expect(await readSection(one.bridge,one.binding,active,room,section)).toEqual({section,items:[]});
      listener.setAccess({...shared,scope:section,allow:false});
    }
    const beforeHistory=await compact();
    expect(beforeHistory.inbox).toEqual({status:'unshared',items:[]});
    const inboxGrant={...shared,scope:'inbox' as const};
    const dismiss={...shared,scope:'dismiss' as const};
    expect(()=>listener!.setAccess(dismiss)).toThrow();
    listener.setAccess(inboxGrant);
    expect(()=>listener!.setAccess(dismiss)).toThrow();
    expect((await compact()).inbox).toEqual({status:'ready',items:[]});
    expect((await compact(other)).inbox?.status).toBe('unshared');
    expect((await compact(one,undefined,refOther)).inbox?.status).toBe('unshared');

    // Only synthetic rows in the temporary profile. The test never launches a model.
    const {DatabaseSync}=await import('node:sqlite');
    const fixture=new DatabaseSync(join(serviceDir,'tellurion.sqlite'));
    try {
      const seed=fixture.prepare("INSERT INTO question(id,channel_id,partner_id,body,state) VALUES(?,?,'codex',?,'open')");
      seed.run('q',team.id,'留在这里？');
      seed.run('unsafe',team.id,'password: hidden');
    } finally { fixture.close(); }
    const initial=(await compact()).inbox!.items;
    expect(initial.map(c=>c.kind)).toEqual(['question','unsupported']);
    expect(initial.some(c=>c.actions)).toBe(false);
    listener.setAccess(one.access);
    listener.setAccess(dismiss);
    listener.setAccess({...shared,scope:'answer'});
    const available=(await compact()).inbox!.items;
    expect(available[0].actions).toEqual(['dismiss']);
    expect(available[1].actions).toBeUndefined();
    const input={room,id:available[0].id,version:available[0].version!,text:'',action:'dismiss' as const};
    const close=inboxIntent(team.id,input);
    const reply=inboxIntent(team.id,{...input,text:'答复',action:'answer'});
    const submit=(intent:typeof close,who=one)=>{peer=who.name;return writeOnce(who.bridge,who.binding,intent,active);};
    await expect(submit(reply)).rejects.toThrow(NotSubmitted);
    await expect(submit(close,other)).rejects.toThrow(NotSubmitted);
    await expect(submit(inboxIntent(team.id,{...input,id:available[1].id}))).rejects.toThrow(NotSubmitted);
    canRun=true;
    expect((await compact()).inbox!.items[0].actions).toEqual(['answer','dismiss']);
    canRun=false;
    await expect(submit(reply)).rejects.toThrow(NotSubmitted);
    listener.setAccess({...inboxGrant,allow:false});
    expect((await compact()).inbox?.status).toBe('unshared');
    listener.setAccess(inboxGrant);
    expect((await compact()).inbox!.items[0].actions).toBeUndefined();
    listener.setAccess(dismiss);
    // A replacement grant must see the card again, even if the id did not change.
    await expect(submit(close)).rejects.toThrow(NotSubmitted);
    await compact();
    listener.setAccess({...one.access,allow:false});
    listener.setAccess(one.access);
    await expect(submit(close)).rejects.toThrow(NotSubmitted);
    listener.setAccess(dismiss);
    await compact();
    const lost={...one,bridge:{...one.bridge,exchange:async(args:Parameters<PhoneBridge['exchange']>[0])=>{
      const value=await one.bridge.exchange(args);
      if (JSON.parse(args.body).op==='write') throw Error('LOST');
      return value;
    }}};
    await expect(submit(close,lost)).rejects.toThrow();
    expect((await submit(close)).duplicate).toBe(true);
    expect((await compact()).inbox?.items.map(i=>i.kind)).toEqual(['unsupported']);
    listener.setAccess({...inboxGrant,allow:false});
    listener.setAccess({...one.access,allow:false});
    expect(beforeHistory.history).toBeUndefined();
    expect(beforeHistory.members).toBeUndefined();
    expect(beforeHistory.recent).toEqual([]);
    listener.setAccess({...shared,scope:'members'});
    expect((await compact()).members?.[0]).toMatchObject({id:'codex',mark:'openai'});
    expect((await compact(other)).members).toBeUndefined();
    for (let i=1;i<=32;i++) await c.request(`/v1/channels/${team.id}/messages`,'POST',{
      text:'记录 '+i,requestId:randomUUID(),draftRevision:null,recipientIds:['codex'],note:true,
    });
    listener.setAccess(scope);
    const page=(await compact()).history!;
    expect(page.lines).toHaveLength(30);
    expect(page.lines[0].text).toBe('记录 32');
    expect((await compact(one,page.older)).history?.lines.map(m=>m.text)).toEqual(['记录 2','记录 1']);
    expect((await list()).recent).toHaveLength(12);
    listener.setAccess({...other.access,room,scope:'history'});
    await expect(compact(other,page.older)).rejects.toThrow();
    listener.setAccess({...one.access,room:refOther});
    listener.setAccess({...one.access,room:refOther,scope:'history'});
    await expect(compact(one,page.older,refOther)).rejects.toThrow();
    listener.setAccess({...one.access,room:refOther,allow:false});
    listener.setAccess({...shared,allow:false});
    expect((await compact()).history).toBeUndefined();
    listener.setAccess(shared);
    expect((await compact()).history).toBeUndefined();
    listener.setAccess(scope);
    await expect(compact(one,page.older)).rejects.toThrow();
    listener.setAccess({...shared,allow:false});
    listener.setAccess({...shared,scope:'members',allow:false});
    await expect(download(other)).rejects.toThrow();
    await listener.offerFiles({...access,...other.access},ch=>prepareSelection(ch,ctx,[path]));
    const second=(await list(other)).files![0];
    expect(second.ref).not.toBe(file.ref);
    await expect(download(other)).rejects.toThrow();
    expect((await download(other,room,second)).data.length).toBe(file.bytes);
    // A valid signed progress nonce cannot be repurposed for a file or another file.
    const wrongProof:PhoneBridge={...one.bridge,exchange:async input=>{
      const request=JSON.parse(input.body);
      return request.op==='fileChallenge'
        ? send(JSON.stringify({op:'challenge',fingerprint:request.fingerprint}),pc.pin) : one.bridge.exchange(input);
    }};
    peer=one.name;
    await expect(readPhoneFile(wrongProof,one.binding,room,file,active)).rejects.toThrow();
    const revoke=()=>listener!.setAccess({...access,allow:false});
    const withdraw:PhoneBridge={...one.bridge,sign:async input=>{revoke();return one.bridge.sign(input);}};
    await expect(readPhoneFile(withdraw,one.binding,room,file,active)).rejects.toThrow();
    expect((await list()).files).toBeUndefined();
    expect((await list(other)).files).toHaveLength(1);
    await expect(listener.offerFiles(access,async ch=>{
      const selection=await prepareSelection(ch,ctx,[path]); revoke();return selection;
    })).rejects.toThrow();
    expect((await list()).files).toBeUndefined();
    await choose();
    await expect(download()).rejects.toThrow();
    const current=(await list()).files![0];
    await writeFile(path,'报告🌻');
    await expect(download(one,room,current)).rejects.toThrow();
    expect((await list()).files).toBeUndefined();
    await choose();
    await folder(dir);
    expect((await list()).files).toBeUndefined();
    await expect(download(other,room,second)).rejects.toThrow();
    await folder(root);
    await choose();
    // Delete revokes chat + file grants on every device, including outstanding
    // selections. The other room and write grant remain available.
    listener.setAccess({...one.access,room});
    listener.setAccess({...other.access,room:refOther});
    await listener.offerFiles({...access,...other.access},ch=>prepareSelection(ch,ctx,[path]));
    expect(listener.state.fileShares.filter(x=>x.room===room)).toHaveLength(2);
    const currentTeam = (await c.request('/v1/channels')).items.find(ch=>ch.id===team.id)!;
    const removed = await c.request(`/v1/teams/${team.teamId}`,'DELETE',{
      requestId:randomUUID(),expectedRevision:currentTeam.revision!,
    });
    listener.forgetRoom(roomRef(removed.channelId!,removed.incarnation));
    expect(listener.state.shared).toEqual([{deviceId:other.access.deviceId,generation:other.access.generation,room:refOther}]);
    expect(listener.state.fileShares).toEqual([]);
    expect(listener.state.writers).toContain(other.access.deviceId);
    await expect(download(other,room,second)).rejects.toThrow();
    await listener.close();
    listener=await listenPhone(c,net,await identity(serviceDir,{isEncryptionAvailable:()=>true,
      encryptString:v=>Buffer.from(v),decryptString:b=>b.toString()}),0);
    expect(listener.state.shared).toEqual([]);
    expect(listener.state.fileShares).toEqual([]);
    expect(await readFile(path,'utf8')).toBe('报告🌻');
  } finally {
    await listener?.close();
    await c.stop();
    await rm(dir,{recursive:true,force:true,maxRetries:5});
  }
},fullSize ? 240000 : 30000);

it.skipIf(process.platform !== 'win32' || !existsSync(exe))('S406: turns a phone recording into text over the real link, only while the phone may write', async () => {
  const dir = await mkdtemp(join(tmpdir(),'tellurion-voice-'));
  const c = await startLocal(exe,dir,{demo:true});
  const vault = { isEncryptionAvailable:()=>true, encryptString:(value:string)=>Buffer.from(value), decryptString:(data:Buffer)=>data.toString() };
  let listener: Awaited<ReturnType<typeof listenPhone>> | undefined;
  try {
    const store = await identity(dir,vault);
    const heard: number[] = [];
    let ready = true;
    listener = await listenPhone(c,{self:{address:'127.0.0.1',id:'pc',user:23},verify:async()=>'phone'},store,0,undefined,{dispatchEnabled:()=>false,
      listening:{ready:()=>ready,transcribe:async audio=>{ heard.push(audio.length); return {ok:true,data:{text:'看一下测试'}}; }}});
    const keys = await generateDeviceKey();
    const publicKey = await exportPublicKeyHex(keys.publicKey);
    const fp = await fingerprint(publicKey);
    const send=loopbackSender(()=>listener!.port,[]);
    const bridge: PhoneBridge = {key:async()=>({publicKey,platform:'android',fingerprint:fp}),
      sign:async({message})=>({signature:await sign(keys.privateKey,message)}),exchange:({body,pin})=>send(body,pin)};
    const active=()=>true;
    const invite = await c.request('/v1/pairings','POST',{});
    const waiting = await pair(bridge,{address:'100.70.1.1',pin:store.pin},invite.code,active);
    const {device} = await c.request(`/v1/pairings/${invite.inviteId}/decision`,'POST',{allow:true,fingerprint:fp});
    await listener.decided(invite.inviteId,device);
    const {binding,data} = await readProgress(bridge,waiting,active);
    expect(data.compose).toBeUndefined();
    const clip={audio:new Uint8Array(400_000).fill(3),mime:'audio/mp4'};
    const speak=()=>speechToText(bridge,binding,clip,'zh-CN',active,async()=>{});
    await expect(speak()).rejects.toThrow();
    const access={deviceId:device!.id,generation:device!.generation,allow:true};
    listener.setAccess(access);
    expect((await readProgress(bridge,binding,active)).data.compose?.voice).toBe(true);
    const before=(await c.request('/v1/channels')).items.length;
    expect(await speak()).toBe('看一下测试');
    expect(heard).toEqual([400_000]);
    expect((await c.request('/v1/channels')).items).toHaveLength(before);
    ready=false;
    expect((await readProgress(bridge,binding,active)).data.compose?.voice).toBeUndefined();
    await expect(speak()).rejects.toThrow();
    ready=true;
    // Withdrawn between two parts: the rest is refused and nothing is transcribed.
    let parts=0;
    const cut:PhoneBridge={...bridge,async exchange(args){
      if (JSON.parse(args.body).op==='part' && parts++===1) listener!.setAccess({...access,allow:false});
      return bridge.exchange(args);
    }};
    await expect(speechToText(cut,binding,clip,'zh-CN',active,async()=>{})).rejects.toThrow();
    expect(heard).toHaveLength(1);
  } finally {
    await listener?.close();
    await c.stop();
    await rm(dir,{recursive:true,force:true,maxRetries:5});
  }
},30_000);

it.skipIf(process.platform !== 'win32' || !existsSync(exe))('S407: shows the screen only after it was allowed on the computer, and ends with the stop, the phone or the pairing', async () => {
  const dir = await mkdtemp(join(tmpdir(),'tellurion-screen-'));
  const stopped: (string | null)[] = [];
  const done=async()=>true;
  const c = await startLocal(exe,dir,{demo:true,remoteCleanup:{cancelPendingRequest:done,clearInputQueue:done,releasePointer:done,
    stopView:async(id:string|null)=>{ stopped.push(id); return true; }}});
  const vault = { isEncryptionAvailable:()=>true, encryptString:(value:string)=>Buffer.from(value), decryptString:(data:Buffer)=>data.toString() };
  let listener: Awaited<ReturnType<typeof listenPhone>> | undefined;
  let shown = 0;
  const shots: [string,number][] = [];
  try {
    const store = await identity(dir,vault);
    listener = await listenPhone(c,{self:{address:'127.0.0.1',id:'pc',user:23},verify:async()=>'phone'},store,0,undefined,{dispatchEnabled:()=>false,
      screening:{capture:async(session,width)=>{ shots.push([session,width]); return {data:Uint8Array.from([0xff,0xd8,0xff,0xe0,shown,1,2,3,4]),width:640,height:400}; }}});
    const keys = await generateDeviceKey();
    const publicKey = await exportPublicKeyHex(keys.publicKey);
    const fp = await fingerprint(publicKey);
    const send=loopbackSender(()=>listener!.port,[]);
    const bridge: PhoneBridge = {key:async()=>({publicKey,platform:'android',fingerprint:fp}),
      sign:async({message})=>({signature:await sign(keys.privateKey,message)}),exchange:({body,pin})=>send(body,pin)};
    const active=()=>true;
    const invite = await c.request('/v1/pairings','POST',{});
    const waiting = await pair(bridge,{address:'100.70.1.1',pin:store.pin},invite.code,active);
    const {device} = await c.request(`/v1/pairings/${invite.inviteId}/decision`,'POST',{allow:true,fingerprint:fp});
    await listener.decided(invite.inviteId,device);
    const {binding,data} = await readProgress(bridge,waiting,active);
    expect(data.screen).toBe(true);

    const card = async () => (await c.request('/v1/remote')).requests[0];
    const link = screenLink(bridge,binding,active,(ms)=>new Promise(r=>{ setTimeout(r,Math.min(ms,30)); }));
    const until = (ok:()=>boolean) => vi.waitFor(()=>{ if (!ok()) throw Error(JSON.stringify({...link.state(),picture:undefined})); },{timeout:6000,interval:20});

    link.want(900);
    link.start();
    await until(()=>link.state().phase==='asking');
    expect(shots).toEqual([]);
    expect(await card()).toMatchObject({deviceId:device!.id,kind:'view'});
    await c.request(`/v1/remote/requests/${(await card()).id}/decision`,'POST',{allow:false});
    await until(()=>link.state().phase==='ended');
    expect(link.state().end).toBe('denied');
    expect(shots).toEqual([]);

    link.start();
    await until(()=>link.state().phase==='asking');
    await c.request(`/v1/remote/requests/${(await card()).id}/decision`,'POST',{allow:true});
    await until(()=>link.state().picture?.seq===1);
    const session = (await c.request('/v1/remote')).session!;
    expect(session).toMatchObject({deviceId:device!.id,control:false});
    expect(shots.every(([id,width])=>id===session.id && width===900)).toBe(true);
    shown=1;
    await until(()=>link.state().picture?.seq===2);
    await c.request(`/v1/remote/sessions/${session.id}/stop`,'POST',{});
    await until(()=>link.state().phase==='ended');
    expect(link.state().end).toBe('stopped');
    expect(link.state().picture).toBeUndefined();
    await vi.waitFor(()=>expect(stopped).toContain(session.id));

    // Leaving on the phone ends it here too, and an immediate restart has to be allowed again.
    link.start();
    await until(()=>link.state().phase==='asking');
    await c.request(`/v1/remote/requests/${(await card()).id}/decision`,'POST',{allow:true});
    await until(()=>link.state().phase==='viewing');
    link.stop();
    await vi.waitFor(async()=>expect((await c.request('/v1/remote')).session).toBeNull());
    link.start();
    await until(()=>link.state().phase==='asking');
    await c.request(`/v1/remote/requests/${(await card()).id}/decision`,'POST',{allow:true});
    await until(()=>!!link.state().picture);
    await c.request(`/v1/devices/${device!.id}/revoke`,'POST',{expectedGeneration:device!.generation});
    await listener.revoked(device!.id);
    await until(()=>link.state().phase==='ended');
    const count=shots.length;
    await new Promise(r=>{ setTimeout(r,300); });
    expect(shots).toHaveLength(count);
    expect((await c.request('/v1/remote')).session).toBeNull();
  } finally {
    await listener?.close();
    await c.stop();
    await rm(dir,{recursive:true,force:true,maxRetries:5});
  }
},30_000);

it.skipIf(process.platform !== 'win32' || !existsSync(exe))('S408: moves the pointer only after a second approval, once per batch, until someone takes it back', async () => {
  const dir = await mkdtemp(join(tmpdir(),'tellurion-pad-'));
  const done=async()=>true;
  const did: string[] = [];
  let lost: (why:'taken'|'gone')=>void = () => {};
  const inputs = remoteInputs(id=>{ void c.request(`/v1/remote/sessions/${id}/take-back`,'POST',{}); }, async(l)=>{
    lost=l;
    let alive=true;
    const note=async(s:string)=>{ did.push(s); };
    return {alive:()=>alive,close:async()=>{ alive=false; did.push('closed'); },nudge:(x,y)=>note(`move ${x} ${y}`),
      wheel:(y)=>note(`wheel ${y}`),click:(button,n)=>note(`${button} ${n}`),button:(_b,down)=>note(down?'down':'up')};
  });
  const c = await startLocal(exe,dir,{demo:true,remoteCleanup:{cancelPendingRequest:done,clearInputQueue:id=>inputs.stop(id),releasePointer:id=>inputs.stop(id),stopView:done}});
  const vault = { isEncryptionAvailable:()=>true, encryptString:(value:string)=>Buffer.from(value), decryptString:(data:Buffer)=>data.toString() };
  let listener: Awaited<ReturnType<typeof listenPhone>> | undefined;
  let shown = 0;
  const shots: [string,number][] = [];
  try {
    const store = await identity(dir,vault);
    listener = await listenPhone(c,{self:{address:'127.0.0.1',id:'pc',user:23},verify:async()=>'phone'},store,0,undefined,{dispatchEnabled:()=>false,
      screening:{pointer:inputs,capture:async(session,width)=>{ shots.push([session,width]); return {data:Uint8Array.from([0xff,0xd8,0xff,0xe0,shown,1,2,3,4]),width:640,height:400}; }}});
    const keys = await generateDeviceKey();
    const publicKey = await exportPublicKeyHex(keys.publicKey);
    const fp = await fingerprint(publicKey);
    const send=loopbackSender(()=>listener!.port,[]);
    let drop=0;
    const bridge: PhoneBridge = {key:async()=>({publicKey,platform:'android',fingerprint:fp}),
      sign:async({message})=>({signature:await sign(keys.privateKey,message)}),exchange:async({body,pin})=>{ const r=await send(body,pin); if (drop && body.startsWith('{"op":"pad"')) { drop--; throw Error('LOST'); } return r; }};
    const active=()=>true;
    const invite = await c.request('/v1/pairings','POST',{});
    const waiting = await pair(bridge,{address:'100.70.1.1',pin:store.pin},invite.code,active);
    const {device} = await c.request(`/v1/pairings/${invite.inviteId}/decision`,'POST',{allow:true,fingerprint:fp});
    await listener.decided(invite.inviteId,device);
    const {binding,data} = await readProgress(bridge,waiting,active);
    expect(data.screen).toBe(true);

    const card = async () => (await c.request('/v1/remote')).requests[0];
    const link = screenLink(bridge,binding,active,(ms)=>new Promise(r=>{ setTimeout(r,Math.min(ms,30)); }));
    const until = (ok:()=>boolean) => vi.waitFor(()=>{ if (!ok()) throw Error(JSON.stringify({...link.state(),picture:undefined})); },{timeout:6000,interval:20});

    const allow = async (yes=true) => c.request(`/v1/remote/requests/${(await card()).id}/decision`,'POST',{allow:yes});
    const connect = async () => { link.start(); await until(()=>link.state().phase==='asking'); await allow(); await until(()=>!!link.state().picture); };

    await connect();
    expect(link.state()).toMatchObject({pointer:true,control:'none'});
    link.pad({t:'click',b:'left',n:1});
    expect(did).toEqual([]);
    link.control();
    await until(()=>link.state().control==='asking');
    expect(await card()).toMatchObject({kind:'control'});
    await allow();
    await until(()=>link.state().control==='on');
    link.pad({t:'move',dx:5,dy:1});
    link.pad({t:'move',dx:5,dy:1});
    await vi.waitFor(()=>expect(did).toEqual(['move 10 2']));
    // The computer acted but the phone never heard: the same batch must not click twice.
    drop=1;
    link.pad({t:'click',b:'left',n:1});
    link.pad({t:'down'});
    await vi.waitFor(()=>expect(did).toEqual(['move 10 2','left 1','down']));
    await new Promise(r=>{ setTimeout(r,200); });
    expect(did).toHaveLength(3);
    expect(link.state().control).toBe('on');

    // Someone moves the real mouse: held button up first, then the phone is told. Viewing stays.
    lost('taken');
    await vi.waitFor(()=>expect(did.slice(3)).toEqual(['up','closed']));
    await until(()=>link.state().control==='spent');
    expect(link.state()).toMatchObject({phase:'viewing',note:'takenBack'});
    link.pad({t:'click',b:'left',n:1});
    link.control();
    await new Promise(r=>{ setTimeout(r,200); });
    expect(did).toHaveLength(5);
    expect(await card()).toBeUndefined();

    // Handing it back, and declining, leave the picture running. Each needs a new connection.
    link.stop();
    did.length=0;
    await connect();
    link.control();
    await until(()=>link.state().control==='asking');
    await allow();
    await until(()=>link.state().control==='on');
    link.back();
    await until(()=>link.state().control==='spent');
    expect(link.state().note).toBeUndefined();
    expect(did).toEqual(['closed']);
    link.stop();
    await connect();
    link.control();
    await until(()=>link.state().control==='asking');
    await allow(false);
    await until(()=>link.state().control==='spent');
    expect(link.state()).toMatchObject({phase:'viewing',note:'denied'});

    // An AI partner holds the pointer: refused, but the question may be asked again later.
    link.stop();
    await connect();
    const real = c.request;
    const busy = vi.spyOn(c,'request').mockImplementation(((path:string,...rest:never[])=>
      path.endsWith('/ask') ? Promise.reject(Object.assign(Error('BUSY'),{status:503})) : (real as (...a:unknown[])=>unknown)(path,...rest)) as never);
    link.control();
    await until(()=>link.state().note==='busy');
    busy.mockRestore();
    link.control();
    await until(()=>link.state().control==='asking');
    await allow();
    await until(()=>link.state().control==='on');
    did.length=0;
    link.pad({t:'down'});
    await vi.waitFor(()=>expect(did).toEqual(['down']));
    link.stop();
    await vi.waitFor(()=>expect(did).toEqual(['down','up','closed']));
  } finally {
    await listener?.close();
    await c.stop();
    await rm(dir,{recursive:true,force:true,maxRetries:5});
  }
},30_000);


it.skipIf(!['win32', 'darwin'].includes(process.platform) || !existsSync(exe))('S437 upgrades v1 and rolls the pinned certificate over a signed phone session', async () => {
  const dir = await mkdtemp(join(tmpdir(),'s437-pins-'));
  const vault = { isEncryptionAvailable:()=>true, encryptString:(v:string)=>Buffer.from(v), decryptString:(v:Buffer)=>v.toString() };
  const c = await startLocal(exe,dir,{demo:true});
  const network = {self:{address:'127.0.0.1',id:'pc',user:23},verify:async()=>'phone'};
  let listener: Awaited<ReturnType<typeof listenPhone>> | undefined;
  const clock = vi.spyOn(Date,'now');
  const day = 86400000;
  const now = Date.now();
  try {
    expect((await phoneIdentityStatus(dir,vault)).state).toBe('missing');
    const old = await identity(dir,vault);
    const expiry = (await phoneIdentityStatus(dir,vault)).expiresAt!;
    expect(expiry - now).toBeGreaterThan(1094 * day);
    clock.mockReturnValue(expiry - 80 * day);
    const staged = await identity(dir,vault);
    expect(staged.pin).toBe(old.pin);
    expect(staged.nextPin).not.toBe(old.pin);
    expect(staged.nextPin).toMatch(/^[0-9a-f]{32}$/);
    clock.mockImplementation(() => new Date().getTime());
    listener = await listenPhone(c,network,staged,0);
    const keys = await generateDeviceKey();
    const publicKey = await exportPublicKeyHex(keys.publicKey);
    const fp = await fingerprint(publicKey);
    const send = loopbackSender(()=>listener!.port,[]);
    const bridge: PhoneBridge = {key:async()=>({publicKey,platform:'android',fingerprint:fp}),
      sign:async({message})=>({signature:await sign(keys.privateKey,message)}),exchange:({body,pin})=>send(body,pin)};
    const active = ()=>true;
    const invite = await c.request('/v1/pairings','POST',{});
    const waiting = await pair(bridge,{address:'100.70.1.1',pin:old.pin},invite.code,active);
    const {device} = await c.request(`/v1/pairings/${invite.inviteId}/decision`,'POST',{allow:true,fingerprint:fp});
    await listener.decided(invite.inviteId,device);
    const {binding} = await readProgress(bridge,waiting,active);
    expect(binding.nextPin).toBe(staged.nextPin);
    await listener.close();
    clock.mockReturnValue(expiry - 6 * day);
    const rotated = await identity(dir,vault);
    expect(rotated.pin).toBe(staged.nextPin);
    clock.mockImplementation(() => new Date().getTime());
    listener = await listenPhone(c,network,rotated,0);
    await expect(readProgress(bridge,{...binding,nextPin:undefined},active)).rejects.toThrow();
    const next = await readProgress(bridge,binding,active);
    expect(next.binding).toEqual({...binding,pin:rotated.pin,nextPin:undefined});
    await listener.close();
    listener = undefined;
    clock.mockReturnValue(now-day);
    await expect(identity(dir,vault)).rejects.toThrow('CLOCK_ERROR');
    expect((await phoneIdentityStatus(dir,vault)).state).toBe('clock_error');
    clock.mockImplementation(() => new Date().getTime());
    expect((await identity(dir,vault)).pin).toBe(rotated.pin);
    await expect(rebuildPhoneIdentity(dir,vault,old.pin)).rejects.toThrow('REVISION_CONFLICT');
    const rebuilt = await rebuildPhoneIdentity(dir,vault,rotated.pin);
    expect(rebuilt.rePairRequired).toBe(true);
    expect((await identity(dir,vault)).grants).toEqual({});
  } finally {
    clock.mockRestore();
    await listener?.close();
    await c.stop();
    await rm(dir,{recursive:true,force:true});
  }
},30000);

it.skipIf(process.platform !== 'win32')('S437 an expired legacy identity without a successor cannot retain grants', async () => {
  const dir = await mkdtemp(join(tmpdir(),'s437-expired-'));
  const vault = { isEncryptionAvailable:()=>true, encryptString:(v:string)=>Buffer.from(v), decryptString:(v:Buffer)=>v.toString() };
  const clock = vi.spyOn(Date,'now');
  try {
    const old = await identity(dir,vault);
    await old.save({phone:{peer:'peer',self:'pc',fingerprint:'a'.repeat(64),generation:1}});
    const expiry = (await phoneIdentityStatus(dir,vault)).expiresAt!;
    clock.mockReturnValue(expiry + 1);
    expect((await phoneIdentityStatus(dir,vault)).state).toBe('expired');
    const fresh = await identity(dir,vault);
    clock.mockRestore();
    expect(fresh.pin).not.toBe(old.pin);
    expect(fresh.grants).toEqual({});
    expect((await phoneIdentityStatus(dir,vault)).rePairRequired).toBe(true);
  } finally {
    clock.mockRestore();
    await rm(dir,{recursive:true,force:true});
  }
},20000);
