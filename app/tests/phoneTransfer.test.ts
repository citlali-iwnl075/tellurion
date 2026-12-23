// @vitest-environment node
import { expect, it, vi } from 'vitest';
import { mkdtemp, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { saveAttachmentCopy } from '../src/main/attachments/saveCopy';
import { parseTransfer, transfers } from '../src/main/phone/transfers';
import { PHONE_CHUNK, PHONE_TRANSFER_BYTES } from '../src/shared/phone/files';

const room = 'a'.repeat(24);
const spec = { room, direction:'up' as const, version:'b'.repeat(64), name:'test.mp4', bytes:PHONE_CHUNK+1 };
const gate = { room, device:'device', peer:'peer', channel:'single', generation:1, check:async()=>true };
const live = () => true;

it('limits the upload before creating a ticket, forbids paths, unknown keys and cross-direction parameters', () => {
  expect(parseTransfer({...spec,bytes:PHONE_TRANSFER_BYTES})).toBeDefined();
  for(const bytes of [0,-1,0.1,PHONE_TRANSFER_BYTES+1,Infinity]) expect(()=>parseTransfer({...spec,bytes})).toThrow();
  for(const name of ['../logo.png','C:/tmp/x.pdf','safe.jpg.exe','密钥\u202e.exe.jpg','con.txt','auth.json']) {
    expect(()=>parseTransfer({...spec,name})).toThrow();
  }
  expect(()=>parseTransfer({...spec,path:'target'})).toThrow();
  expect(()=>parseTransfer({...spec,direction:'down'})).toThrow();
});

it('rejects changed, skipped, stale or revoked pieces and sweeps its own staging only', async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(),'phone-parts-')));
  const stream = transfers(root);
  try {
    let allowed = true;
    const {token} = await stream.begin({...gate,check:async()=>allowed},spec);
    const dir = join(root,'phone-incoming');
    await writeFile(join(dir,'keep.txt'),'keep');
    const piece = {token,offset:0,content:Buffer.alloc(PHONE_CHUNK).toString('base64')};
    const next = {token,offset:PHONE_CHUNK,content:'bQ=='};
    await expect(stream.part(next,'peer',live)).rejects.toThrow();
    await expect(stream.part(piece,'other',live)).rejects.toThrow();
    await expect(stream.part({...piece,offset:-1},'peer',live)).rejects.toThrow();
    await expect(stream.part({...piece,path:'test'},'peer',live)).rejects.toThrow();
    const ok = await stream.part(piece,'peer',live);
    expect(await stream.part(piece,'peer',live)).toEqual(ok);
    await expect(stream.part({...piece,content:Buffer.alloc(PHONE_CHUNK,1).toString('base64')},'peer',live)).rejects.toThrow();
    allowed=false;
    await expect(stream.part(next,'peer',live)).rejects.toThrow();
    expect(await readdir(dir)).toEqual(['keep.txt']);
    const renewed = await stream.begin(gate,spec);
    vi.spyOn(Date,'now').mockReturnValue(renewed.expiresAt);
    await expect(stream.part({...piece,token:renewed.token},'peer',live)).rejects.toThrow();
    await stream.close();
    expect(await readdir(dir)).toEqual(['keep.txt']);
  } finally {
    vi.restoreAllMocks();
    await stream.close();
    await rm(root,{recursive:true,force:true,maxRetries:5});
  }
});

it('saves a committed copy only at the native picker destination, never overwrites and cleans failed copies', async()=>{
  const root=await realpath(await mkdtemp(join(tmpdir(),'phone-copy-')));
  const name='saved.pdf', target=join(root,name);
  const content=vi.fn(async()=>Uint8Array.of(65));
  const c={attachmentMeta: async(id:string)=>({id,name,mime:'application/pdf',bytes:1}), attachmentContent:content};
  try {
    expect(await saveAttachmentCopy(c,'att-id',async()=>undefined)).toBe(false);
    await expect(saveAttachmentCopy(c,'att-id',async()=>join(root,'x.exe'))).rejects.toThrow();
    expect(content).not.toHaveBeenCalled();
    content.mockResolvedValueOnce(new Uint8Array());
    await expect(saveAttachmentCopy(c,'att-id',async()=>target)).rejects.toThrow();
    expect(await readdir(root)).toEqual([]);
    expect(await saveAttachmentCopy(c,'att-id',async()=>target)).toBe(true);
    content.mockResolvedValueOnce(Uint8Array.of(66));
    await expect(saveAttachmentCopy(c,'att-id',async()=>target)).rejects.toThrow();
    expect(await readFile(target,'utf8')).toBe('A');
    expect(await readdir(root)).toEqual([name]);
  } finally { await rm(root,{recursive:true,force:true,maxRetries:5}); }
});
