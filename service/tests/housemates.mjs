// Synthetic data only. No path to a real user profile is needed.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtemp, rm, readFile, readdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { startLocal } from '../../protocol/local.mjs';
import { serviceExe } from './support/exe.mjs';
import { boot } from './support/manualDispatch.mjs';

const root = fileURLToPath(new URL('../target', import.meta.url));
const exe = serviceExe();
const url = '/v1/imports/housemates';
async function run(client, sourcePath, requestId, preview = false, selection) {
  let result = await client.request(url, 'POST', { sourcePath, requestId, preview, selection });
  for (let i = 0; i < 500 && result.state === 'running'; i++) {
    await wait(10);
    result = await client.request(url + '/' + requestId);
  }
  assert.notEqual(result.state, 'running');
  return result;
}

function fixture(file) {
  const src = new DatabaseSync(file);
  try {
    src.exec(`
      CREATE TABLE teams(id,user_id,name,agents,created_at,workspace);
      CREATE TABLE conversations(id,user_id);
      CREATE TABLE messages(id,conversation_id,type,content,position,hidden,created_at);
      CREATE TABLE team_room_sends(id,team_id,client_message_id,request_json,slot_ids,created_at);
      CREATE TABLE team_tasks(id,team_id,subject,description,status,owner,blocked_by,created_at,updated_at);
      CREATE TABLE team_user_inbox(id,team_id,slot_id,kind,text,status,created_at);
      CREATE TABLE mailbox(id,team_id,from_agent_id,to_agent_id,type,content,delivery_kind,created_at);
      INSERT INTO teams VALUES ('x','user','测试','[
          {"slot_id":"a","name":"A","backend":"codex","conversation_id":"c1"},
          {"slot_id":"b","name":"B","backend":"claude","conversation_id":"c2"}]',1,'D:\\AI-Data\\proj'),
          ('y','user','测试','[]',2,'relative\\path');
      INSERT INTO conversations VALUES ('c1','user'),('c2','user');
      INSERT INTO team_room_sends VALUES
          ('r','x','room-one','{"content":"hello"}','["a","b"]',1000),
          ('s','x','plain','{"content":"hello"}','["b"]',2000);
      INSERT INTO messages VALUES
          ('m1','c1','text','{"content":"hello","room":{"client_message_id":"room-one"}}','right',0,1000),
          ('m2','c2','text','{"content":"hello","room":{"client_message_id":"room-one"}}','right',0,1000),
          ('m3','c2','text','{"content":"hello","room":{"client_message_id":"plain"}}','right',0,2000),
          ('m4','c1','text','{"content":"response"}','left',0,1500),
          ('m5','c1','text','{"content":"private","teammate_message":true,"sender_conversation_id":"c2"}','left',0,1400),
          ('m6','c1','text','{"content":"hidden"}','left',1,1300),
          ('m7','c1','thinking','{}','left',0,1300),
          ('m8','c1','tool_call','{}','left',0,1300),
          ('m9','c1','text','{"content":"solo"}','right',0,1100);
      INSERT INTO mailbox VALUES ('mail','x','b','a','message','private','reply',1400),
          ('idle','x','b','a','idle_notification','idle',null,1401);
      INSERT INTO team_tasks VALUES ('task','x','subject',null,'completed','a','[]',5,6);
      INSERT INTO team_user_inbox VALUES ('card','x','a','ask','question','done',7);
    `);
  } finally { src.close(); }
}

async function setup(t) {
  const dir = await mkdtemp(join(root, 'hm-'));
  const source = join(dir, '样本.db');
  const dest = join(dir, 'tellurion.sqlite');
  let client;
  t.after(async () => {
    await client?.stop();
    if (dirname(dir) === root) await rm(dir, {recursive: true, maxRetries: 3});
  });
  return { dir, source, dest,
    start: async options => (client = await startLocal(exe,dir,options)),
    manual: async () => (client = await boot(dir, {demo:false})),
  };
}

test('S346: an imported room can dispatch, @mention and report without extra chat rows or duplicate runs', async t => {
  const { source, manual } = await setup(t);
  fixture(source);
  const client = await manual();
  const api = client.request;
  const [{ channelId }] = (await run(client, source, 'move')).teams;
  assert.match(channelId, /^hm-[a-f0-9]{64}$/);
  const team=(await api('/v1/channels')).items.find(ch=>ch.id===channelId);
  assert.equal(team.workspaceDir,'D:\\AI-Data\\proj');
  assert.equal(team.workspaceExtraDirs,undefined);
  const extraDirs=['D:\\other project'];
  await api('/v1/teams/'+team.teamId+'/workspace','PUT',{
    requestId:'hm-grant',dir:team.workspaceDir,mode:'ask',extraDirs,
  });
  const claim = () => api('/v1/internal/claim', 'POST', {});
  const finish = (job, text) => api('/v1/internal/runs/'+job.runId, 'POST',
    {phase:'completed', steps:[], text, peerMentions:true});
  const path = '/v1/channels/'+channelId+'/messages';
  for (const tool of [true, false]) {
    await api(path, 'POST', {requestId:'msg-'+tool, recipientIds:['claude'], text:'开始'});
    const a = await claim();
    assert.equal(a.workspaceDir, 'D:\\AI-Data\\proj');
    assert.equal(a.partnerId, 'claude');
    assert.deepEqual(a.workspaceExtraDirs, extraDirs);
    if (tool) {
      const ctx = {runId:a.runId, channelId, partnerId:a.partnerId};
      await api('/v1/internal/team/send', 'POST', {...ctx, to:'A', message:'请检查'});
    }
    const text = '第一步已完成。\n＠A，请检查 '+tool;
    await finish(a, text);
    await assert.rejects(finish(a, text), {status:409});
    const b = await claim();
    assert.equal(b.partnerId, 'codex');
    assert.equal(b.peer.kind, 'dispatch');
    assert.deepEqual(b.workspaceExtraDirs, extraDirs);
    assert.equal(b.peer.fromPartnerId, 'claude');
    assert.equal(b.text, tool ? '请检查' : text);
    assert.equal((await api(path)).items.filter(m => m.text === text).length, 1);
    await finish(b, '@B 验证完成');
    const back = await claim();
    assert.equal(back.partnerId, 'claude');
    assert.equal(back.peer.kind, 'report');
    await finish(back, '@A 谢谢');
    assert.equal(await claim(), null);
  }
});

test('v1 backup, preview, message deduplication, private routing and restart', async t => {
  const { dir, source, dest, start } = await setup(t);
  fixture(source);
  const bytes = await readFile(source);
  const old = new DatabaseSync(dest);
  old.exec(await readFile(new URL('../migrations/001.sql',import.meta.url),'utf8'));
  old.exec("PRAGMA application_id=0x54454c4c; PRAGMA user_version=1; INSERT INTO draft VALUES('general','desktop','keep',1);");
  old.close();
  const client = await start();
  assert.equal((await readdir(dir)).filter(x=>x.includes('.bak-v1-')).length,1);
  assert.equal((await client.request('/v1/channels/general/draft')).text,'keep');
  const preview = await run(client,source,'preview',true);
  assert.equal(preview.state,'done');
  assert.equal((await client.request('/v1/health')).seq,0);
  assert.equal((await client.request('/v1/channels')).items.length,1);
  const first = await run(client,source,'commit');
  assert.deepEqual(preview.teams,first.teams);
  const [a,b] = first.teams;
  assert.notEqual(a.teamId,b.teamId);
  assert.deepEqual([a.messages,a.added,a.roomSends,a.phoneSends,a.mailbox,a.tasks,a.cards,b.messages],[5,5,2,1,1,1,1,0]);
  const list = (await client.request('/v1/channels')).items;
  const teamChannel = list.find(c=>c.id===a.channelId);
  const members = teamChannel.memberIds;
  assert.deepEqual(members,['claude','codex']);
  assert.equal(teamChannel.workspaceDir,'D:\\AI-Data\\proj');
  assert.deepEqual(
    Object.fromEntries(teamChannel.members.map(m=>[m.partnerId,m.nickname])),
    {claude:'B',codex:'A'},
  );
  assert.ok(!list.find(c=>c.kind==='team' && c.id!==a.channelId).workspaceDir);
  const direct = list.find(c=>c.teamId===a.teamId && c.kind==='direct' && c.name==='Codex');
  assert.ok(members.includes(direct.partnerId));
  const history = async id => (await client.request('/v1/channels/'+id+'/messages')).items;
  const messages = await history(a.channelId);
  assert.deepEqual(messages.map(m=>m.text),['hello','response','hello']);
  assert.deepEqual(messages.map(m=>m.deviceId),['phone','desktop','desktop']);
  assert.equal(messages[1].authorId,direct.partnerId);
  assert.equal(messages[1].authorName,'A'); // Historical snapshot, not the current nickname.
  assert.ok(messages.every(m=>m.imported === true));
  const hits = (await client.request('/v1/search?q=response&limit=1')).items;
  assert.equal(hits[0].messageId,messages[1].id);
  assert.equal(hits[0].importedAuthorName,'A');
  const thread = await history(direct.id);
  assert.deepEqual(thread.map(m=>m.text),['solo','private']);
  assert.equal(direct.partnerId,'codex');
  assert.deepEqual(thread.map(m=>m.authorId),['owner','claude']);
  assert.equal(thread[1].authorName,'B');
  assert.notEqual(thread[1].authorId,direct.partnerId);
  const second = await run(client,source,'again');
  assert.equal(second.teams[0].added,0);
  assert.deepEqual((await client.request('/v1/events?after=0')).items.map(e=>e.kind),['historyImported','historyImported']);
  await client.stop();
  const fresh = await start();
  assert.deepEqual(await fresh.request(url+'/commit'),first);
  assert.deepEqual(await run(fresh,source,'commit'),first);
  assert.deepEqual(await readFile(source),bytes);
  await fresh.stop();
  const check = new DatabaseSync(dest,{readOnly:true});
  try {
    assert.deepEqual(check.prepare('PRAGMA foreign_key_check').all(),[]);
    assert.equal(check.prepare('SELECT count(*) AS n FROM recipient').get().n,4);
    assert.equal(check.prepare('SELECT count(*) AS n FROM run').get().n,0);
    assert.equal(check.prepare('SELECT count(*) AS n FROM imported_card').get().n,1);
    assert.equal(check.prepare('SELECT count(*) AS n FROM imported_mail').get().n,1);
    assert.equal(check.prepare('SELECT workspace_dir AS w FROM team WHERE workspace_dir IS NOT NULL').get().w,'D:\\AI-Data\\proj');
    assert.equal(check.prepare("SELECT count(*) AS n FROM team WHERE name='测试' AND workspace_dir IS NULL").get().n,1);
    assert.deepEqual(check.prepare('SELECT nickname FROM membership ORDER BY nickname').all().map(r=>r.nickname),['A','B']);
  } finally { check.close(); }
});

test('forwarded text without sender identity keeps its label and does not impersonate the recipient or owner', async t => {
  const { source, start } = await setup(t);
  fixture(source);
  const src = new DatabaseSync(source);
  try {
    src.exec(`INSERT INTO messages VALUES
      ('unknown','c1','text','{"content":"forwarded","teammate_message":true,"sender_name":"Relay"}','left',0,1600)`);
  } finally { src.close(); }
  const client = await start();
  const result = await run(client,source,'unknown');
  assert.equal(result.state,'done');
  const channels = (await client.request('/v1/channels')).items;
  const team = channels.find(c=>c.id===result.teams[0].channelId);
  const direct = channels.find(c=>c.teamId===team.teamId && c.partnerId==='codex');
  const rows = (await client.request('/v1/channels/'+direct.id+'/messages')).items;
  const forwarded = rows.find(m=>m.text==='forwarded');
  assert.equal(forwarded.authorName,'Relay');
  assert.ok(forwarded.authorId.startsWith('hm-'));
  assert.ok(!team.memberIds.includes(forwarded.authorId));
  assert.notEqual(forwarded.authorId,'owner');
});

test('invalid second team rolls back the entire batch; a missing source never gets created', async t => {
  const { dir, source, start } = await setup(t);
  fixture(source);
  const src = new DatabaseSync(source);
  src.exec(`UPDATE teams SET agents='[{"slot_id":"s","name":"X","backend":"x","conversation_id":"missing"}]' WHERE id='y'`);
  src.close();
  const client = await start();
  const bad = await run(client,source,'bad');
  assert.equal(bad.state,'failed');
  assert.equal(bad.teams.length,1);
  assert.equal(bad.teams[0].added,0);
  assert.equal(bad.teams[0].delta, undefined);
  assert.equal((await client.request('/v1/health')).seq,0);
  assert.equal((await client.request('/v1/channels')).items.length,1);
  assert.equal((await client.request('/v1/partners')).items.length,0);
  assert.equal((await run(client,join(dir,'absent.db'),'missing')).state,'failed');
  assert.equal((await readdir(dir)).includes('absent.db'), false);
  await assert.rejects(run(client,'relative.db','relative'),{status:400});
});

// Only synthetic profiles. An imported author must never become a phone target or an executable
// partner just because its name or provider looks like a real one.
for (const backend of ['codex', 'unconfigured']) {
  test(`empty roster stays empty after importing an archived ${backend} seat, restart and restore`, async t => {
    const { source, dest, start } = await setup(t);
    fixture(source);
    const src = new DatabaseSync(source);
    try {
      src.prepare("UPDATE teams SET agents=json_set(agents,'$[1].backend',?) WHERE id='x'").run(backend);
      src.exec(`INSERT INTO messages VALUES
        ('private2','c2','text','{"content":"second private"}','right',0,2100)`);
    } finally { src.close(); }
    const original = await readFile(source);
    const open = () => start({ quotaOnly: {} });
    let client = await open();
    const api = (...args) => client.request(...args);
    const partners = () => api('/v1/partners');
    const channels = () => api('/v1/channels');
    const access = async (partnerId, state) => api('/v1/partners/access', 'POST', {
      partnerId, state, expectedSeq: (await partners()).seq, requestId: state + '-' + partnerId,
    });
    assert.equal((await partners()).items.length, 4);
    for (const p of (await partners()).items) await access(p.id, 'removed');
    assert.equal((await run(client, source, 'preview', true)).state, 'done');
    assert.equal((await channels()).archivedDirects, undefined);
    const result = await run(client, source, 'import');
    const team = result.teams.find(c => c.messages > 0);
    assert.equal(team.tasks, 1);
    assert.equal(team.cards, 1);
    const archives = (await channels()).archivedDirects;
    assert.equal(archives.length, 2);
    const archived = archives.find(c => c.name === 'B');
    const codex = archives.find(c => c.partnerId === 'codex');
    assert.match(archived.partnerId, /^hm-[a-f0-9]{64}$/);
    assert.equal(archived.teamId, team.teamId);
    const history = async id => (await api('/v1/channels/' + id + '/messages')).items;
    const assertSeparated = async () => {
      const p = await partners();
      assert.deepEqual(p.items, []);
      assert.deepEqual(p.inactive.map(i => i.partner.id), ['claude', 'codex', 'deepseek', 'gemini']);
      const list = await channels();
      assert.deepEqual(list.archivedDirects, archives);
      assert.deepEqual(list.items.find(c => c.id === team.channelId).memberIds, []);
      assert.ok(!list.items.some(c => c.teamId === team.teamId && c.kind === 'direct'));
      const directory = await api('/v1/device/compose');
      assert.deepEqual(directory.partners, []);
      assert.deepEqual(directory.teams.find(c => c.channelId === team.channelId).members, []);
      assert.ok(!JSON.stringify(directory).includes(archived.id));
      assert.deepEqual(await api('/v1/device/lanes'), []);
      assert.deepEqual((await history(archived.id)).map(m => m.text), ['second private']);
      const first = await history(codex.id);
      assert.deepEqual(first.map(m => m.text), ['solo','private']);
      assert.equal(first[1].authorName, 'B');
      assert.equal(first[1].authorId, archived.partnerId);
      assert.equal((await history(team.channelId)).length, 3);
    };
    await assertSeparated();
    const savedSeq = (await partners()).seq;
    const forbidden = [
      ['/v1/channels/' + archived.id + '/messages', { text: 'old tab' }, 404],
      ['/v1/channels/' + team.channelId + '/messages', { text: 'target', recipientIds: [archived.partnerId] }, 404],
      ['/v1/channels/' + team.channelId + '/messages', { text: 'empty' }, 404],
      ['/v1/teams', { name: 'stale', memberIds: [archived.partnerId] }, 404],
      ['/v1/cron/jobs', { name: 'stale', expr: '0 9 * * *', text: 'no', channelId: team.channelId,
        recipientIds: [archived.partnerId] }, 400],
    ];
    for (const [i, [url, args, status]] of forbidden.entries()) {
      await assert.rejects(api(url, 'POST', { ...args, requestId: 'blocked-' + i }), { status });
    }
    await assert.rejects(access(archived.partnerId, 'active'), { status: 404 });
    assert.equal((await partners()).seq, savedSeq);
    await client.stop();
    // Reproduce a pre-fix import that already has the mapping but lacks its access row.
    const old = new DatabaseSync(dest);
    try {
      assert.equal(old.prepare('DELETE FROM partner_access WHERE partner_id=?').run(archived.partnerId).changes, 1);
      assert.equal(old.prepare('SELECT count(*) n FROM run').get().n, 0);
    } finally { old.close(); }
    client = await open();
    await assertSeparated();
    assert.equal((await run(client, source, 'again')).teams[0].added, 0);
    await client.stop();
    client = await open();
    await assertSeparated();
    await access('codex', 'active');
    assert.deepEqual((await partners()).items.map(p => p.id), ['codex']);
    assert.deepEqual((await channels()).archivedDirects, archives);
    await api('/v1/teams/' + team.teamId, 'PATCH', { requestId: 'rejoin', memberIds: ['codex'] });
    const after = await channels();
    assert.deepEqual(after.archivedDirects, [archived]);
    assert.equal(after.items.find(c => c.id === codex.id).partnerId, 'codex');
    assert.deepEqual((await history(codex.id)).map(m => m.text), ['solo', 'private']);
    assert.deepEqual((await api('/v1/device/compose')).partners.map(p => p.id), ['codex']);
    assert.deepEqual(await readFile(source), original);
  });
}

test('share known partners across teams without merging private threads or overwriting defaults', async t => {
  const { source, dest, start } = await setup(t);
  fixture(source);
  const src = new DatabaseSync(source);
  try {
    src.exec(`UPDATE teams SET agents='[
      {"slot_id":"a","name":"Coder","backend":"codex","conversation_id":"c3"},
      {"slot_id":"b","name":"Other","backend":"codex","conversation_id":"c4"},
      {"slot_id":"g","name":"AG","backend":"antigravity","conversation_id":"c5"},
      {"slot_id":"d","name":"鲸","backend":"aionrs","model":"DeepSeek-v3","conversation_id":"c6"},
      {"slot_id":"u","name":"DeepSeek","backend":"aionrs","model":"other","conversation_id":"c7"},
      {"slot_id":"z","name":"Claude","conversation_id":"c8"}]' WHERE id='y';
      INSERT INTO conversations VALUES ('c3','user'),('c4','user'),('c5','user'),('c6','user'),('c7','user'),('c8','user');
      INSERT INTO messages VALUES ('m10','c3','text','{"content":"one"}','right',0,1200),
        ('m11','c4','text','{"content":"two"}','right',0,1300);`);
  } finally { src.close(); }
  const initial = await start();
  await initial.stop();
  const db = new DatabaseSync(dest);
  try {
    db.exec("INSERT INTO partner(id,device_id,provider,name,avatar,model,effort) VALUES('codex','desktop','openai','自定','custom','my-model','high')");
  } finally { db.close(); }
  const client = await start();
  const api = client.request;
  const {items: [original]} = await api('/v1/partners');
  const preview = await run(client,source,'preview',true);
  assert.equal(preview.state,'done');
  assert.deepEqual((await api('/v1/partners')).items,[original]);
  const first = await run(client,source,'first');
  assert.equal(first.state,'done');
  const [a,b] = first.teams;
  const partners = (await api('/v1/partners')).items;
  assert.deepEqual(partners.find(p=>p.id==='codex'),original);
  assert.deepEqual(partners.filter(p=>!p.id.startsWith('hm-')).map(p=>p.id),['claude','codex','deepseek','gemini']);
  assert.equal(partners.length,4);
  const { items: list, archivedDirects } = await api('/v1/channels');
  const inTeam = list.find(c=>c.id===b.channelId).memberIds;
  assert.deepEqual(inTeam,['codex','deepseek','gemini']);
  assert.ok(!inTeam.includes('claude'));
  const directs = list.filter(c=>c.kind==='direct');
  const one = directs.find(c=>c.teamId===b.teamId && c.partnerId==='codex');
  const two = archivedDirects.find(c=>c.teamId===b.teamId && c.name==='Other');
  assert.equal(archivedDirects.length,1); // Other two archived seats have no private messages.
  assert.notEqual(one.id,directs.find(c=>c.teamId===a.teamId && c.partnerId==='codex').id);
  assert.notEqual(one.partnerId,two.partnerId);
  for (const [c,text] of [[one,'one'],[two,'two']]) {
    assert.deepEqual((await api('/v1/channels/'+c.id+'/messages')).items.map(m=>m.text),[text]);
  }
  await api('/v1/channels/'+two.id+'/draft','PUT',{requestId:'draft',text:'keep',expectedRevision:0});
  const edit = new DatabaseSync(source);
  try {
    edit.exec(`UPDATE teams SET agents=json_set(agents,'$[1].backend','claude') WHERE id='y';
      INSERT INTO messages VALUES ('m12','c4','text','{"content":"still separate"}','left',0,1350);`);
  } finally { edit.close(); }
  const repeat = await run(client,source,'repeat');
  assert.equal(repeat.state,'done');
  assert.equal(repeat.teams[1].added,1);
  assert.equal((await api('/v1/channels/'+b.channelId+'/messages')).items[0].authorId,two.partnerId);
  assert.equal((await api('/v1/channels/'+two.id+'/draft')).text,'keep');
  assert.equal((await api('/v1/channels/'+one.id+'/draft')).text,'');
  assert.deepEqual((await api('/v1/partners')).items,partners);
});

test('member nicknames and the team workspace follow Tellurion rules and re-import never overwrites user edits', async t => {
  const { source, dest, start } = await setup(t);
  fixture(source);
  const longName = 'N'.repeat(41);
  const src = new DatabaseSync(source);
  try {
    src.exec(`UPDATE teams SET agents='[
      {"slot_id":"a","name":"Codex","backend":"codex","conversation_id":"c1"},
      {"slot_id":"b","name":"${longName}","backend":"claude","conversation_id":"c2"}]' WHERE id='x';`);
  } finally { src.close(); }
  const client = await start();
  const first = await run(client,source,'first');
  assert.equal(first.state,'done');
  const find = async c => (await c.request('/v1/channels')).items.find(x=>x.id===first.teams[0].channelId);
  const before = await find(client);
  assert.equal(before.workspaceDir,'D:\\AI-Data\\proj');
  assert.deepEqual(before.members.map(m=>m.nickname),[null,null]);
  const extraDirs=['D:\\extra mine'];
  await client.request('/v1/teams/'+before.teamId+'/workspace','PUT',
    {requestId:'hm-change',dir:'D:\\keep\\mine',mode:'ask',extraDirs});
  await client.stop();
  const db = new DatabaseSync(dest);
  try {
    db.exec("UPDATE membership SET nickname='手动' WHERE partner_id='codex'");
  } finally { db.close(); }
  const again = await start();
  const repeat = await run(again,source,'second');
  assert.equal(repeat.state,'done');
  assert.equal(repeat.teams[0].added,0);
  const after = await find(again);
  assert.equal(after.workspaceDir,'D:\\keep\\mine');
  assert.deepEqual(after.workspaceExtraDirs,extraDirs);
  assert.equal(after.members.find(m=>m.partnerId==='codex').nickname,'手动');
  assert.equal(after.members.find(m=>m.partnerId==='claude').nickname,null);
});

test('preview reflects non-message changes, including empty teams and incremental tasks, cards and mailbox', async t => {
  const { source, dest, start } = await setup(t);
  fixture(source);
  const change = sql => {
    const db = new DatabaseSync(source);
    try { db.exec(sql); } finally { db.close(); }
  };
  change('DELETE FROM messages; DELETE FROM team_room_sends; DELETE FROM team_tasks; DELETE FROM team_user_inbox; DELETE FROM mailbox');
  const client = await start();
  const before = await readFile(source);
  const first = await run(client, source, 'empty-preview', true);
  assert.ok(first.teams.every(x => x.delta.newTeam));
  assert.equal(first.state, 'done');
  assert.deepEqual(first.teams.map(x => [x.added, x.delta.changed]), [[0, true], [0, true]]);
  assert.equal((await client.request('/v1/channels')).items.length, 1);
  assert.deepEqual((await run(client, source, 'empty-import')).teams, first.teams);
  assert.deepEqual(await readFile(source), before);
  const identity = first.teams.map(x => x.teamId);
  assert.equal(new Set(identity).size, 2); // same names, distinct team IDs
  const increments = [
    ['tasks', "INSERT INTO team_tasks VALUES ('added-task','x','Task only',null,'completed','a','[]',5,6)"],
    ['cards', "INSERT INTO team_user_inbox VALUES ('added-card','x','a','ask','Card only','done',7)"],
    ['mailbox', "INSERT INTO mailbox VALUES ('added-mail','x','b','a','message','Mail only','reply',1400)"],
  ];
  for (const [field, sql] of increments) {
    change(sql);
    const bytes = await readFile(source);
    const seq = (await client.request('/v1/health')).seq;
    const pre = await run(client, source, field + '-preview', true);
    assert.equal(pre.state, 'done');
    assert.equal(pre.teams[0][field], 1);
    assert.deepEqual(pre.teams[0].delta, { changed: true, newTeam: false, tasks: 0, cards: 0, mailbox: 0, [field]: 1 });
    assert.deepEqual(pre.teams[1].delta, { changed: false, newTeam: false, tasks: 0, cards: 0, mailbox: 0 });
    assert.deepEqual(pre.teams.map(x => [x.added, x.delta.changed]), [[0, true], [0, false]]);
    assert.equal((await client.request('/v1/health')).seq, seq);
    const imported = await run(client, source, field + '-apply');
    assert.deepEqual(imported.teams, pre.teams);
    assert.deepEqual(imported.teams.map(x => x.teamId), identity);
    assert.equal((await client.request('/v1/health')).seq, seq + 1);
    const again = await run(client, source, field + '-again', true);
    assert.deepEqual(again.teams.map(x => x.delta.changed), [false, false]);
    assert.deepEqual(await readFile(source), bytes);
  }
  await client.stop();
  const check = new DatabaseSync(dest, {readOnly:true});
  try {
    for (const table of ['task', 'imported_mail', 'imported_card']) {
      assert.equal(check.prepare('SELECT count(*) AS n FROM ' + table).get().n, 1);
    }
    assert.equal(check.prepare('SELECT count(*) AS n FROM message').get().n, 0);
  } finally { check.close(); }
});

test('receipts created before the optional change flag can still be replayed', async t => {
  const { source, dest, start } = await setup(t);
  fixture(source);
  const client = await start();
  const report = await run(client, source, 'old-receipt');
  await client.stop();
  const legacy = new DatabaseSync(dest);
  try {
    for (const team of report.teams) delete team.delta;
    legacy.prepare('UPDATE import_receipt SET result_json=? WHERE request_id=?').run(JSON.stringify(report), 'old-receipt');
  } finally { legacy.close(); }
  const fresh = await start();
  assert.deepEqual(await fresh.request(url + '/old-receipt'), report);
  assert.deepEqual(await run(fresh, source, 'old-receipt'), report);
  assert.deepEqual((await run(fresh, source, 'after-restart', true)).teams.map(x => x.delta.changed), [false, false]);
});

test('a scoped move isolates identical names, replays receipts across restart and backfills later', async t => {
  const { source, dest, start } = await setup(t);
  fixture(source);
  const bytes = await readFile(source);
  const client = await start();
  const pre = await run(client, source, 'read', true);
  const [active, empty] = pre.teams;
  assert.equal(active.name, empty.name);
  const selection = { previewId: pre.requestId, teamIds: [empty.teamId] };
  const only = await run(client, source, 'write', false, selection);
  assert.deepEqual(only.teams, [empty]);
  assert.equal(only.totalTeams, 1);
  assert.equal(only.state, 'done');
  assert.equal((await client.request('/v1/health')).seq, 1);
  const channels = (await client.request('/v1/channels')).items;
  assert.deepEqual(channels.filter(c => c.teamId === empty.teamId).map(c => c.id), [empty.channelId]);
  assert.ok(!channels.some(c => c.teamId === active.teamId));
  assert.equal((await client.request('/v1/partners')).items.length, 0);
  await assert.rejects(run(client, source, 'write', false, { ...selection, teamIds: [active.teamId] }), {status:409});
  await client.stop();
  const check = new DatabaseSync(dest, {readOnly:true});
  try {
    for (const name of ['message','recipient','membership','task','imported_card','imported_mail','run']) {
      assert.equal(check.prepare('SELECT count(*) AS n FROM ' + name).get().n, 0, name);
    }
    assert.equal(check.prepare('SELECT count(*) AS n FROM legacy_map').get().n, 1);
  } finally { check.close(); }
  const fresh = await start();
  assert.deepEqual(await run(fresh, source, 'write', false, selection), only);
  assert.deepEqual(await fresh.request(url+'/write'), only);
  assert.equal((await run(fresh, source, 'no-new-preview', false, selection)).error, 'PREVIEW_CHANGED');
  const missing = await run(fresh, source, 'remaining', true);
  assert.deepEqual(missing.teams.map(x => x.delta.changed), [true,false]);
  const rest = await run(fresh, source, 'more', false, {previewId:'remaining',teamIds:[active.teamId]});
  assert.deepEqual(rest.teams, [active]);
  assert.equal((await fresh.request('/v1/health')).seq, 2);
  assert.ok((await run(fresh, source, 'check', true)).teams.every(t => !t.delta.changed));
  assert.deepEqual(await readFile(source), bytes);
});

test('manual import keeps history, local choices and receipts across restart and later additions', async t => {
  const { source, start } = await setup(t);
  fixture(source);
  const open = () => start({ quotaOnly: {} });
  let client = await open();
  const api = (...args) => client.request(...args);
  const channels = () => api('/v1/channels');
  const before = (await api('/v1/partners')).items;
  assert.equal(before.length, 4);
  const pre = await run(client, source, 'first-read', true);
  const [team] = pre.teams;
  const selection = { previewId: pre.requestId, teamIds: [team.teamId], memberPolicy: 'manual' };
  const receipt = await run(client, source, 'first-write', false, selection);
  assert.deepEqual(receipt.teams, [team]);
  const current = async () => (await channels()).items.find(c => c.id === team.channelId);
  assert.deepEqual((await current()).memberIds, []);
  assert.deepEqual((await api('/v1/partners')).items, before);
  assert.deepEqual((await api('/v1/device/compose')).teams.find(c => c.channelId === team.channelId).members, []);
  const { archivedDirects } = await channels();
  assert.deepEqual(archivedDirects.map(c => c.partnerId), ['codex']);
  const direct = archivedDirects[0].id;
  const history = async id => (await api('/v1/channels/' + id + '/messages')).items.map(m => m.text);
  assert.deepEqual(await history(direct), ['solo', 'private']);
  assert.equal((await history(team.channelId)).length, 3);
  await assert.rejects(api('/v1/channels/' + team.channelId + '/messages', 'POST', {
    requestId: 'no-delivery', text: 'no', recipientIds: ['codex'],
  }), { status: 404 });
  await api('/v1/teams/' + team.teamId, 'PATCH', { requestId: 'pick', memberIds: ['codex'] });
  assert.equal((await channels()).items.find(c => c.id === direct).partnerId, 'codex');
  assert.deepEqual((await current()).members, [{ partnerId: 'codex', nickname: 'A' }]);
  await client.stop();
  client = await open();
  assert.deepEqual(await run(client, source, 'first-write', false, selection), receipt);
  await assert.rejects(run(client, source, 'first-write', false, { ...selection, memberPolicy: 'match' }), { status: 409 });
  assert.deepEqual((await current()).memberIds, ['codex']);
  const src = new DatabaseSync(source);
  try {
    src.exec(`INSERT INTO conversations VALUES ('c3','user');
      UPDATE teams SET agents=json_insert(agents,'$[#]',json('{"slot_id":"g","name":"AG","backend":"antigravity","conversation_id":"c3"}')) WHERE id='x';
      INSERT INTO messages VALUES ('more','c3','text','{"content":"backfill"}','right',0,3000)`);
  } finally { src.close(); }
  const extra = await run(client, source, 'second-read', true);
  assert.equal(extra.teams[0].delta.newTeam, false);
  const second = await run(client, source, 'second-write', false, {
    previewId: extra.requestId, teamIds: extra.teams.map(c => c.teamId), memberPolicy: 'match',
  });
  assert.equal(second.state, 'done');
  assert.deepEqual((await current()).memberIds, ['codex']);
  const next = await channels();
  assert.equal(next.items.find(c => c.id === direct).partnerId, 'codex');
  assert.deepEqual(next.archivedDirects.map(c => c.partnerId), ['gemini']);
  assert.deepEqual(await history(next.archivedDirects[0].id), ['backfill']);
  assert.ok((await run(client, source, 'finished', true)).teams.every(c => !c.delta.changed));
});

test('matching never opts paused partners in, even if resumed later', async t => {
  const { source, start } = await setup(t);
  fixture(source);
  const client = await start({ quotaOnly: {} });
  const api = (...args) => client.request(...args);
  const change = async state => api('/v1/partners/access', 'POST', {
    partnerId: 'claude', state, requestId: 'set-' + state, expectedSeq: (await api('/v1/partners')).seq,
  });
  const pre = await run(client, source, 'check', true);
  await change('paused');
  const [team] = pre.teams;
  const result = await run(client, source, 'do', false, {
    previewId: pre.requestId, teamIds: [team.teamId], memberPolicy: 'match',
  });
  assert.equal(result.state, 'done');
  const members = async () => (await api('/v1/channels')).items.find(c => c.id === team.channelId).memberIds;
  assert.deepEqual(await members(), ['codex']);
  await change('active');
  assert.deepEqual(await members(), ['codex']);
  assert.deepEqual((await api('/v1/partners')).items.length, 4);
});

test('matching without local providers imports history without registering new partners', async t => {
  const { source, start } = await setup(t);
  fixture(source);
  const client = await start();
  const pre = await run(client, source, 'check', true);
  const [team] = pre.teams;
  assert.equal((await run(client, source, 'do', false, {
    previewId: pre.requestId, teamIds: [team.teamId], memberPolicy: 'match',
  })).state, 'done');
  const channels = await client.request('/v1/channels');
  assert.deepEqual(channels.items.find(c => c.id === team.channelId).memberIds, []);
  assert.deepEqual((await client.request('/v1/partners')).items, []);
  assert.equal(channels.archivedDirects.length, 1);
  assert.match(channels.archivedDirects[0].partnerId, /^hm-[a-f0-9]{64}$/);
});

test('invalid or stale selections never expand to full imports', async t => {
  const { dir, source, start } = await setup(t);
  fixture(source);
  const other = join(dir, 'other.db');
  fixture(other);
  const client = await start();
  const pre = await run(client, source, 'snapshot', true);
  const id = pre.teams[0].teamId;
  const valid = { previewId: 'snapshot', teamIds: [id] };
  for (const selection of [null, {}, [], {...valid, extra:true}, {...valid, previewId:'../'},
    ...[true, 1, null, '', 'other', {}].map(memberPolicy => ({ ...valid, memberPolicy })),
    ...[[], [id,id], ['测试'], [null], [id.toUpperCase()], Array(4097).fill(id)].map(teamIds => ({...valid,teamIds}))]) {
    await assert.rejects(run(client, source, 'reject', false, selection), {status:400});
  }
  await assert.rejects(run(client, source, 'bad-preview', true, valid), {status:400});
  assert.equal((await run(client, other, 'wrong-path', false, valid)).error, 'PREVIEW_CHANGED');
  await run(client, source, 'read-again', true);
  assert.equal((await run(client, source, 'old-preview', false, valid)).error, 'PREVIEW_CHANGED');
  await run(client, source, 'again', true);
  const unknown = {previewId:'again',teamIds:[id,'hm-'+'a'.repeat(64)]};
  assert.equal((await run(client, source, 'unknown', false, unknown)).error, 'PREVIEW_CHANGED');
  assert.equal((await client.request('/v1/health')).seq, 0);
  assert.equal((await client.request('/v1/partners')).items.length, 0);
});

test('changed selected summaries roll back earlier teams and an unselected late arrival stays out', async t => {
  const { source, start } = await setup(t);
  fixture(source);
  const change = sql => {
    const db = new DatabaseSync(source);
    try { db.exec(sql); } finally { db.close(); }
  };
  const client = await start();
  const initial = await run(client, source, 'all', true);
  const teamIds = initial.teams.map(t => t.teamId);
  change("INSERT INTO team_tasks VALUES ('late','y','Changed',null,'pending',null,'[]',5,6)");
  const conflict = await run(client, source, 'both', false, { previewId: 'all', teamIds });
  assert.equal(conflict.error, 'PREVIEW_CHANGED');
  assert.equal(conflict.teams[0].added, 0);
  assert.equal(conflict.teams[0].delta, undefined);
  assert.equal((await client.request('/v1/health')).seq, 0);
  assert.equal((await client.request('/v1/partners')).items.length, 0);
  await run(client, source, 'again', true);
  change("DELETE FROM teams WHERE id='y'");
  assert.equal((await run(client, source, 'vanished', false, {previewId:'again',teamIds})).error, 'PREVIEW_CHANGED');
  assert.equal((await client.request('/v1/health')).seq, 0);
  const next = await run(client, source, 'last', true);
  change("INSERT INTO teams VALUES ('z','user','New team','[]',3,NULL)");
  const result = await run(client, source, 'first-only', false, {previewId:'last',teamIds:[teamIds[0]]});
  assert.equal(result.state, 'done');
  assert.deepEqual(result.teams, next.teams);
  assert.equal((await client.request('/v1/health')).seq, 1);
  assert.ok(!(await client.request('/v1/channels')).items.some(c => c.name === 'New team'));
});

test('ambiguous team identity or shared conversation is not selectable', async t => {
  const { source, start } = await setup(t);
  fixture(source);
  const client = await start();
  for (const [i, sql] of [
    "UPDATE teams SET id='x' WHERE id='y'",
    "UPDATE teams SET id='y',agents=(SELECT agents FROM teams WHERE created_at=1) WHERE created_at=2",
  ].entries()) {
    const db = new DatabaseSync(source);
    try { db.exec(sql); } finally { db.close(); }
    const result = await run(client, source, 'ambiguous-'+i, true);
    assert.equal(result.error, 'INVALID_SOURCE');
    assert.equal((await client.request('/v1/health')).seq, 0);
  }
});

test('room nicknames are historical labels, including private forwards, never a new membership', async t => {
  const { source, start } = await setup(t);
  fixture(source);
  const src = new DatabaseSync(source);
  try {
    src.prepare("UPDATE teams SET agents=json_set(agents,'$[0].nickname',?,'$[1].nickname',?) WHERE id='x'")
      .run('  旧甲  ', '旧乙');
  } finally { src.close(); }
  const client = await start({ quotaOnly: {} });
  const preview = await run(client, source, 'names-ro', true);
  const [team] = preview.teams;
  const saved = await run(client, source, 'names', false, {
    previewId: preview.requestId, teamIds: [team.teamId], memberPolicy: 'manual',
  });
  assert.deepEqual(saved.teams, [team]);
  const { items, archivedDirects } = await client.request('/v1/channels');
  assert.deepEqual(items.find(c => c.id === team.channelId).memberIds, []);
  const messages = async ch => (await client.request('/v1/channels/' + ch + '/messages')).items;
  const room = await messages(team.channelId);
  assert.deepEqual(room.map(m => m.authorName), ['You', '旧甲', 'You']);
  assert.equal(room[1].avatar, 'openai');
  assert.equal(room[1].authorId, 'codex');
  const [mine, forwarded] = await messages(archivedDirects[0].id);
  assert.equal(mine.authorName, 'You');
  assert.equal(forwarded.authorName, '旧乙');
  assert.equal(forwarded.authorId, 'claude');
  assert.equal(forwarded.avatar, 'anthropic');
});

test('a scoped replay corrects only old fallback attribution once, without touching local choices or message content', async t => {
  const { source, dest, start } = await setup(t);
  fixture(source);
  let client = await start({ quotaOnly: {} });
  const read = () => {
    const db = new DatabaseSync(dest, { readOnly: true });
    try { return db.prepare('SELECT * FROM message ORDER BY id').all(); }
    finally { db.close(); }
  };
  const [team] = (await run(client, source, 'v1-ro', true)).teams;
  const select = previewId => ({ previewId, teamIds: [team.teamId], memberPolicy: 'manual' });
  await run(client, source, 'v1', false, select('v1-ro'));
  const before = read();
  const channels = await client.request('/v1/channels');
  const update = (a, b) => {
    const src = new DatabaseSync(source);
    try { src.prepare("UPDATE teams SET agents=json_set(agents,'$[0].nickname',?,'$[1].nickname',?) WHERE id='x'").run(a, b); }
    finally { src.close(); }
  };
  update('甲同学', '乙同学');
  const bytes = await readFile(source);
  const pre = await run(client, source, 'v2-ro', true);
  assert.equal(pre.teams[0].delta.changed, true);
  assert.equal(pre.teams[0].added, 0);
  assert.deepEqual(read(), before);
  const result = await run(client, source, 'v2', false, select('v2-ro'));
  assert.deepEqual(result.teams, [pre.teams[0]]);
  const corrected = before.map(row => Object.assign(Object.create(null), row, {
    author_name: ({ A: '甲同学', B: '乙同学' })[row.author_name] ?? row.author_name,
  }));
  assert.deepEqual(read(), corrected);
  // One historyImported event advances the room cursor, not any message's original position.
  assert.deepEqual((await client.request('/v1/channels')).items, channels.items.map(c =>
    c.id === team.channelId ? { ...c, channelSeq: c.channelSeq + 1, revision: c.revision + 1 } : c));
  assert.deepEqual(await readFile(source), bytes);
  assert.equal((await client.request('/v1/search?q=response&limit=1')).items[0].importedAuthorName, '甲同学');
  await client.stop();
  client = await start({ quotaOnly: {} });
  assert.deepEqual(await run(client, source, 'v2', false, select('v2-ro')), result);
  assert.equal((await run(client, source, 'repeat', true)).teams[0].delta.changed, false);
  update('再次改名', '其他人');
  const src = new DatabaseSync(source);
  try { src.exec("UPDATE teams SET agents=json_set(agents,'$[0].name','甲同学') WHERE id='x'"); }
  finally { src.close(); }
  assert.equal((await run(client, source, 'changed-later', true)).teams[0].delta.changed, false);
  assert.deepEqual(read(), corrected);
});

test('invalid labels and changed source content cannot relabel old history', async t => {
  const { source, start } = await setup(t);
  fixture(source);
  const client = await start();
  const [team] = (await run(client, source, 'before')).teams;
  const src = new DatabaseSync(source);
  try {
    const names = src.prepare("UPDATE teams SET agents=json_set(agents,'$[0].nickname',?,'$[1].nickname',?) WHERE id='x'");
    names.run('跨\n行', 'x'.repeat(13));
    assert.equal((await run(client, source, 'bad', true)).teams[0].delta.changed, false);
    names.run('新的署名', '改名');
    src.exec("UPDATE messages SET content=json_set(content,'$.content','不同内容') WHERE id='m4';" +
      "UPDATE messages SET created_at=created_at+1 WHERE id='m5'");
  } finally { src.close(); }
  assert.equal((await run(client, source, 'no-match')).teams[0].delta.changed, false);
  const room = (await client.request('/v1/channels/' + team.channelId + '/messages')).items;
  assert.equal(room[1].authorName, 'A');
  assert.equal(room[1].text, 'response');
});

test('S325b shared partners survive deletion, full preview and selective reimport without inheriting stale authority', async t => {
  const {source,dest,start} = await setup(t);
  fixture(source);
  const src = new DatabaseSync(source);
  try {
    src.exec("UPDATE teams SET agents='[{\"slot_id\":\"a\",\"name\":\"Coder\",\"backend\":\"codex\",\"conversation_id\":\"c3\"}]' WHERE id='y';"+
      "INSERT INTO conversations VALUES('c3','user');"+
      "INSERT INTO messages VALUES('other','c3','text','{\"content\":\"private B\"}','right',0,2300);"+
      "UPDATE team_tasks SET status='in_progress' WHERE team_id='x';");
  } finally { src.close(); }
  const bytes = await readFile(source);
  let client = await start();
  const api = (...args) => client.request(...args);
  const rows = async () => (await api('/v1/channels')).items;
  const room = async id => (await rows()).find(c => c.id===id);
  const history = async id => (await api('/v1/channels/'+id+'/messages')).items;
  const compose = async id => (await api('/v1/device/compose')).teams.find(c=>c.channelId===id);
  const first = await run(client,source,'both');
  assert.equal(first.state,'done');
  const [a,b] = first.teams;
  const aRoom = await room(a.channelId);
  const bRoom = await room(b.channelId);
  assert.ok(aRoom.memberIds.includes('codex') && bRoom.memberIds.includes('codex'));
  const bDirect = (await rows()).find(c=>c.teamId===b.teamId && c.partnerId==='codex');
  const original = await history(bDirect.id);
  assert.deepEqual(original.map(m=>m.text),['private B']);
  const before = await history(a.channelId);
  const version = (await compose(a.channelId)).version;
  const path = '/v1/teams/'+a.teamId;
  const cmd = {requestId:'del-a',expectedRevision:aRoom.revision};
  const receipt = await api(path,'DELETE',cmd);
  assert.equal(receipt.channelId,a.channelId);
  assert.equal(await room(a.channelId),undefined);
  assert.deepEqual(await room(b.channelId),bRoom);
  assert.deepEqual(await history(bDirect.id),original);
  await client.stop();
  client = await start();
  assert.deepEqual(await run(client,source,'both'),first);
  assert.equal(await room(a.channelId),undefined);
  const preview = await run(client,source,'new-preview',true);
  assert.equal(preview.state,'done');
  assert.equal(preview.teams.length,2);
  assert.equal(preview.teams.find(item=>item.teamId===b.teamId).added,0);
  assert.equal(await room(a.channelId),undefined);
  const again = await run(client,source,'restore-a',false,{previewId:'new-preview',teamIds:[a.teamId]});
  assert.equal(again.state,'done');
  assert.equal(again.teams.length,1);
  const restored = await room(a.channelId);
  assert.deepEqual(restored.memberIds,aRoom.memberIds);
  assert.ok(restored.revision>aRoom.revision);
  assert.equal(restored.incarnation,aRoom.revision);
  assert.notEqual((await compose(a.channelId)).version,version);
  assert.deepEqual((await history(a.channelId)).map(m=>m.text),before.map(m=>m.text));
  assert.ok((await rows()).find(c=>c.teamId===a.teamId && c.partnerId==='codex'));
  assert.deepEqual(await api(path,'DELETE',cmd),receipt);
  await assert.rejects(api(path,'DELETE',{...cmd,requestId:'stale-delete'}),{status:409,message:'REVISION_CONFLICT'});
  assert.deepEqual(await room(a.channelId),restored);
  assert.deepEqual(await room(b.channelId),bRoom);
  assert.deepEqual(await history(bDirect.id),original);
  assert.deepEqual(await readFile(source),bytes);
  const db = new DatabaseSync(dest,{readOnly:true});
  try { assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(),[]); }
  finally { db.close(); }
});
