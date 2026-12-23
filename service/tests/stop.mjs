// S410: interrupting a run preserves the rest of its lane. Stopping a
// team interrupts everything running and voids everything queued in that team.
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,writeFile,rm} from 'node:fs/promises';
import {fileURLToPath} from 'node:url';
import {join} from 'node:path';
import {setTimeout as wait} from 'node:timers/promises';
import {startLocal} from '../../protocol/local.mjs';
import {serviceExe} from './support/exe.mjs';

const root=fileURLToPath(new URL('../target/',import.meta.url));
const exe=serviceExe();
const fake=String.raw`
let raw='';
for await(const chunk of process.stdin)raw+=chunk;
const messages=JSON.parse(raw.slice(raw.indexOf('\n[')+1));
const text=messages.at(-1).content;
if(text==='pause')await new Promise(resolve=>setTimeout(resolve,12000));
const model=process.argv[process.argv.indexOf('--model')+1];
const reply=model+' '+text+' '+messages.length;
if(process.argv.includes('exec')){
 console.log(JSON.stringify({type:'item.completed',item:{type:'agent_message',text:reply}}));
 console.log(JSON.stringify({type:'turn.completed',usage:{input_tokens:11,cached_input_tokens:2,output_tokens:4}}));
}else{
 if(!process.argv.includes('high'))process.exit(3);
 console.log(JSON.stringify({result:reply,usage:{input_tokens:9,cache_read_input_tokens:2,output_tokens:4}}));
}`;
async function poll(fn) {
 for(let i=0;i<240;i++){const v=await fn();if(v)return v;await wait(40);}
 throw Error('timed out waiting for dispatcher');
}
async function setup(t) {
 const dir=await mkdtemp(join(root,'stop-'));
 let client;
 t.after(async()=>{await client?.stop();await rm(dir,{recursive:true,maxRetries:5,force:true});});
 const path=join(dir,'stub.mjs');
 await writeFile(path,fake);
 const providers={claude:{path,model:'test',effort:'high'},codex:{path,model:'test'}};
 const start=async()=>{client=await startLocal(exe,dir,{demo:true,providers});return client.request;};
 return {start,dir};
}

test('interrupt allows later queued runs to start in the same lane',async t=>{
 const {start}=await setup(t);
 const api=await start();
 const path='/v1/channels/direct';
 await api(path+'/messages','POST',{requestId:'s116a-1',text:'pause'});
 await api(path+'/messages','POST',{requestId:'s116a-2',text:'second'});
 await api(path+'/messages','POST',{requestId:'s116a-3',text:'third'});
 const lane=await poll(async()=>{
  const a=await api(path+'/activity');
  return a.phase==='running' && a.queued===2 && a.queue.length===2 && a;
 });
 const stopped=await api('/v1/runs/'+lane.runId+'/interrupt','POST');
 assert.equal(stopped.phase,'interrupted');
 assert.equal(stopped.steps.at(-1),'interrupted.user');
 assert.deepEqual(stopped.queue,lane.queue);
 assert.equal(stopped.queued,2);
 await poll(async()=>{
  const a=await api(path+'/activity');
  return a.phase==='completed' && a.runId===lane.queue[1].runId && !a.queued;
 });
 const replies=(await api(path+'/messages')).items.filter(m=>m.authorId!=='owner');
 assert.equal(replies.length,2);
 assert.match(replies[0].text,/second/);
 assert.match(replies[1].text,/third/);
});

test('stop a team interrupts its running runs and voids its queue across channels',async t=>{
 const {start}=await setup(t);
 const api=await start();
 const general='/v1/channels/general';
 const direct='/v1/channels/direct';
 const lab='/v1/channels/lab';
 await api(general+'/messages','POST',{requestId:'s116b-1',text:'pause',recipientIds:['claude']});
 await api(general+'/messages','POST',{requestId:'s116b-2',text:'second',recipientIds:['claude']});
 await api(direct+'/messages','POST',{requestId:'s116b-3',text:'pause'});
 await api(lab+'/messages','POST',{requestId:'s116b-4',text:'pause',recipientIds:['codex']});
 const lanes=await poll(async()=>{
  const g=(await api(general+'/activities')).find(a=>a.partnerId==='claude');
  const d=await api(direct+'/activity');
  const l=(await api(lab+'/activities')).find(a=>a.partnerId==='codex');
  return g?.phase==='running' && g.queued===1 && d.phase==='running' && l?.phase==='running' && {g,d,l};
 });
 const messagesBefore=(await api(general+'/messages')).items.length;
 const stopped=await api('/v1/teams/home/stop','POST');
 assert.deepEqual(stopped,{interrupted:2,voided:1});
 const g=(await api(general+'/activities')).find(a=>a.partnerId==='claude');
 assert.equal(g.phase,'interrupted');
 assert.equal(g.runId,lanes.g.runId);
 assert.equal(g.queued,0);
 assert.deepEqual(g.queue,[]);
 const d=await api(direct+'/activity');
 assert.equal(d.phase,'interrupted');
 assert.equal(d.queued,0);
 assert.deepEqual(d.queue,[]);
 // The other team's channel keeps running untouched.
 const l=(await api(lab+'/activities')).find(a=>a.partnerId==='codex');
 assert.equal(l.phase,'running');
 await wait(600);
 assert.equal((await api(general+'/messages')).items.length,messagesBefore);
 assert.equal((await api(direct+'/messages')).items.length,1);
 assert.equal((await api(lab+'/activities')).find(a=>a.partnerId==='codex').phase,'running');
 // Repeating is a no-op, and an unknown team is 404.
 assert.deepEqual(await api('/v1/teams/home/stop','POST'),{interrupted:0,voided:0});
 await assert.rejects(api('/v1/teams/nope/stop','POST'),{status:404});
});
