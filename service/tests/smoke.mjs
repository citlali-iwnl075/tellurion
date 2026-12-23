import { once } from 'node:events';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { createInterface } from 'node:readline';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { dirname, join, resolve } from 'node:path';
import { startLocal } from '../../protocol/local.mjs';
import { serviceExe } from './support/exe.mjs';

const target = fileURLToPath(new URL('../target/', import.meta.url));
const bin = serviceExe();
const base = '/v1/channels/general/';
const draft = base + 'draft';
const messages = base + 'messages';
const override = '/v1/teams/home/overrides/codex';

function collect(client, after, count) {
  return new Promise((resolve, reject) => {
    const rows = [];
    const ws = client.subscribe(after, e => {
      rows.push(e);
      if (rows.length === count) { resolve(rows); ws.close(); }
    });
    const timer = setTimeout(() => { ws.close(); reject(Error('stream timed out at ' + rows.length)); }, 8000);
    ws.addEventListener('close', e => { clearTimeout(timer); reject(Error('closed ' + e.code)); });
    ws.addEventListener('error', () => reject(Error('stream failed')));
  });
}

async function sandbox() {
  const dir = await mkdtemp(join(target, 'smoke-测试-'));
  const cleanup = async () => {
    if (dirname(dir) === resolve(target)) await rm(dir, { recursive: true, maxRetries: 3 });
  };
  return {dir, cleanup};
}

test('local service: durable history, drafts, team overrides and replay', { timeout: 30000 }, async t => {
  const {dir, cleanup} = await sandbox();
  let client;
  t.after(async () => {
    await client?.stop();
    await cleanup();
  });
  client = await startLocal(bin, dir, { demo: true });
  const api = client.request;
  const health = await api('/v1/health');
  assert.equal(health.protocol, 1);
  assert.equal(health.seq, 0);
  assert.equal((await api('/v1/channels')).items.length, 7);
  const before = await api('/v1/partners');
  assert.equal(before.items.length, 4);
  const initial = collect(client, 0, 3);
  const text = '会议记录🌏\n  第一行';
  const save = { text, expectedRevision: 0, requestId: 'draft-1' };
  const saved = await api(draft, 'PUT', save);
  assert.equal(saved.version, 1);
  assert.deepEqual(await api(draft, 'PUT', save), saved);
  assert.equal((await api('/v1/channels/direct/draft')).text, '');
  await assert.rejects(api(draft, 'PUT', { ...save, requestId: 'late' }), { message: 'REVISION_CONFLICT' });
  const send = { text, draftRevision: 1, requestId: 'send-1' };
  const replies = await Promise.all(Array.from({length: 6}, () => api(messages, 'POST', send)));
  for (const result of replies) assert.deepEqual(result, replies[0]);
  assert.equal(replies[0].message.text, text);
  assert.deepEqual((await initial).map(e => e.kind), ['draftChanged', 'messageCreated', 'draftChanged']);
  assert.deepEqual(await api(draft), { channelId: 'general', text: '', revision: 2 });
  await assert.rejects(api(messages, 'POST', { ...send, text: 'other' }), { message: 'REQUEST_ID_REUSED' });
  await api(draft, 'PUT', { ...save, text: '保留', requestId: 'draft-2', expectedRevision: 2 });
  await api(messages, 'POST', { ...send, requestId: 'send-2' });
  assert.equal((await api(draft)).text, '保留');
  await api(override, 'PUT', { requestId: 'cfg', model: 'm', effort: 'high', expectedRevision: 0 });
  assert.equal((await api(override)).effort, 'high');
  assert.equal((await api('/v1/teams/lab/overrides/codex')).effort, null);
  assert.deepEqual((await api('/v1/partners')).items, before.items);
  await assert.rejects(api('/v1/teams/lab/overrides/gemini'), { status: 404 });
  await assert.rejects(api(messages + '?limit=0'), { status: 400 });
  await assert.rejects(api(messages, 'POST', { ...send, authorId: 'other' }), { status: 400 });
  const start = (await api('/v1/health')).seq;
  assert.equal(start, 6);
  for (let i = 0; i < 137; i++) {
    await api(messages, 'POST', { text: String(i), requestId: 'msg-' + i });
  }
  const head = await api(messages + '?limit=13');
  await api(messages, 'POST', { text: 'new', requestId: 'last' });
  let page = head;
  let all = page.items;
  while (page.nextBefore !== null) {
    page = await api(messages + '?limit=13&before=' + page.nextBefore);
    all = page.items.concat(all);
  }
  assert.equal(all.length, 139);
  assert.equal(new Set(all.map(m => m.id)).size, 139);
  assert.deepEqual(all.slice(2).map(m => m.text), Array.from({ length:137 }, (_,i)=>String(i)));
  await client.stop();
  client = await startLocal(bin, dir);
  assert.equal((await client.request(draft)).text, '保留');
  assert.equal((await client.request(override)).model, 'm');
  const replay = collect(client, start, 139);
  await client.request(messages, 'POST', { text: 'after restart', requestId: 'after' });
  const received = await replay;
  assert.deepEqual(received.map(e=>e.seq), Array.from({length:139},(_,i)=>start+1+i));
  assert.equal(received.at(-1).message.text, 'after restart');
  const tail = await client.request('/v1/events?after=' + (start+136));
  assert.deepEqual(tail.items, received.slice(-3));
  await assert.rejects(client.request('/v1/events?after=999999'), {message: 'RESET_CURSOR'});
  assert.deepEqual(await client.request(messages, 'POST', send), replies[0]);
});

test('bootstrap is single-use, profile is exclusive, WebSocket replay continues live', { timeout: 15000 }, async t => {
  const {dir, cleanup} = await sandbox();
  const child = spawn(bin, [dir], { windowsHide: true });
  const exit = once(child, 'close');
  t.after(async () => {
    child.stdin.end();
    await exit;
    await cleanup();
  });
  const secret = randomBytes(32).toString('hex');
  const lines = createInterface({input: child.stdout});
  child.stdin.write(secret+'\n');
  const {port} = JSON.parse((await once(lines, 'line'))[0]);
  const host = '127.0.0.1:'+port;
  const call = (path, token, method = 'GET', body, extra = {}) => fetch('http://'+host+path, {
    method, body: JSON.stringify(body), headers: { Authorization:'Bearer '+token, 'Content-Type':'application/json', ...extra },
  });
  const session = '/v1/session';
  assert.equal((await call('/v1/health', secret)).status,401);
  assert.equal((await call(session,'bad','POST')).status,401);
  const {token} = await (await call(session,secret,'POST')).json();
  assert.equal((await call(session,secret,'POST')).status,401);
  assert.equal((await call('/v1/health',token,'GET',undefined,{Origin:'https://example.org'})).status,401);
  assert.equal((await call('/v1/partners',token)).status,200);
  const other = spawn(bin, [dir], {windowsHide:true});
  const otherExit = once(other,'close');
  other.stdin.write(secret+'\n');
  const timer = setTimeout(()=>other.kill(),3000);
  assert.equal((await otherExit)[0],78, 'locked profile must prevent automatic restart');
  clearTimeout(timer);
  const open = (token, after) => {
    const ws = new WebSocket('ws://'+host+'/v1/stream');
    ws.addEventListener('open',()=>ws.send(JSON.stringify({token,after})));
    return ws;
  };
  for (const [key,cursor,code] of [[secret,0,4401],[token,5,4409]]) {
    const ws = open(key,cursor);
    assert.equal((await once(ws,'close'))[0].code, code);
  }
  const live = open(token,0);
  const next = async () => JSON.parse((await once(live,'message', { signal: AbortSignal.timeout(3000) }))[0].data);
  for (let i=1; i<=3; i++){
    const pending = next();
    assert.equal((await call(messages,token,'POST',{text:'live',requestId:'live-'+i})).status,200);
    assert.equal((await pending).seq,i);
  }
  live.close();
  assert.equal((await call(messages,token,'POST',{text:'x'.repeat(65537),requestId:'large'})).status,400);
  assert.equal((await call(messages,token,'POST',{text:'x'.repeat(410000),requestId:'large'})).status,413);
  child.stdin.end();
  assert.equal((await exit)[0],0);
  const reopened = await startLocal(bin,dir,{demo:true});
  try {
    assert.equal((await reopened.request('/v1/partners')).items.length,0);
    assert.equal((await reopened.request('/v1/health')).seq,3);
  } finally { await reopened.stop(); }
});

test('one direct channel per membership, sole recipient and live queue', {timeout:15000}, async t => {
  const {dir,cleanup} = await sandbox();
  let client;
  t.after(async () => { await client?.stop(); await cleanup(); });
  client = await startLocal(bin,dir,{demo:true});
  const api = client.request;
  const list = (await api('/v1/channels')).items;
  const threads = list.filter(c=>c.kind==='direct');
  assert.equal(threads.length,5);
  for(const team of list.filter(c=>c.kind==='team')){
    const ids = threads.filter(c=>c.teamId===team.teamId).map(c=>c.partnerId).sort();
    assert.deepEqual(ids,team.memberIds);
  }
  const a = threads.find(c=>c.teamId==='home' && c.partnerId==='codex');
  const b = threads.find(c=>c.teamId==='lab' && c.partnerId==='codex');
  assert.notEqual(a.id,b.id);
  const ca='/v1/channels/'+a.id+'/', cb='/v1/channels/'+b.id+'/';
  await assert.rejects(api(base+'activity'),{status:404});
  await api(override,'PUT',{model:'selected',effort:'high',expectedRevision:0,requestId:'cfg'});
  await api(cb+'draft','PUT',{text:'other team',expectedRevision:0,requestId:'draft-b'});
  const before=(await api('/v1/health')).seq;
  const delivery=collect(client,before,4);
  const input={text:'@Claude only plain text',draftRevision:null,requestId:'direct-one'};
  const sent=await api(ca+'messages','POST',input);
  assert.deepEqual(await api(ca+'messages','POST',input),sent);
  await api(ca+'messages','POST',{...input,requestId:'direct-two'});
  const live=await delivery;
  assert.deepEqual(live.map(e=>e.kind),['messageCreated','activityChanged','messageCreated','activityChanged']);
  assert.deepEqual(live.filter(e=>e.activity).map(e=>e.activity.queued),[1,2]);
  assert.ok(live.every(e=>e.channelId===a.id));
  assert.deepEqual((await api('/v1/events?after='+before)).items,live);
  assert.equal((await api(cb+'activity')).queued,0);
  assert.equal((await api(cb+'draft')).text,'other team');
  assert.equal((await api(cb+'messages')).items.length,0);
  assert.equal((await api(base+'messages')).items.length,0);
  await client.stop();
  client=await startLocal(bin,dir);
  assert.deepEqual(await client.request(ca+'activity'),live.at(-1).activity);
  await client.stop();
  const { DatabaseSync }=await import('node:sqlite');
  const db=new DatabaseSync(join(dir,'tellurion.sqlite'),{readOnly:true});
  try {
    assert.equal(db.prepare('SELECT count(*) n FROM recipient').get().n,2);
    assert.equal(db.prepare("SELECT count(*) n FROM run WHERE partner_id='codex' AND model='selected' AND effort='high' AND status='queued'").get().n,2);
  } finally {db.close();}
});
