// Isolated local services. No provider configuration or external requests.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve, dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { startLocal } from '../../protocol/local.mjs';
import { serviceExe } from './support/exe.mjs';

const exe = serviceExe();
const endpoint = '/v1/partners/access';
const temp = resolve(tmpdir());
async function profile(t, seed) {
  const dir = await mkdtemp(join(temp, 'partner-access-'));
  const file = join(dir, 'tellurion.sqlite');
  let client;
  t.after(async () => {
    await client?.stop();
    if (resolve(dirname(dir)) === temp) await rm(dir, { recursive: true, maxRetries: 5, retryDelay: 100 });
  });
  if (seed) await seed(file);
  const reopen = async () => {
    await client?.stop();
    client = await startLocal(exe, dir, { demo: !seed });
  };
  await reopen();
  const api = (...args) => client.request(...args);
  const catalog = () => api('/v1/partners');
  const team = async id => (await api('/v1/channels')).items.find(c => c.id === id);
  const change = async (partnerId, state, requestId, expectedSeq) => api(endpoint, 'POST', {
    partnerId, state, requestId, expectedSeq: expectedSeq ?? (await catalog()).seq,
  });
  return { api, team, catalog, change, dir, file, reopen };
}

test('v32 upgrades without changing authors, receipts or default access. One backup, restart preserves zero partners', async t => {
  const { api, catalog, change, team, dir, reopen } = await profile(t, async file => {
    const db = new DatabaseSync(file);
    const migrations = new URL('../migrations/', import.meta.url);
    try {
      db.exec('PRAGMA foreign_keys=ON');
      const files = (await readdir(migrations)).filter(f => /^\d{3}.*\.sql$/.test(f) && Number(f.slice(0, 3)) <= 32).sort();
      assert.equal(files.length, 32);
      for (const name of files) {
        db.exec(await readFile(new URL(name, migrations), 'utf8'));
        if (name === '001.sql') db.exec(await readFile(new URL('demo.sql', migrations), 'utf8'));
      }
      db.exec(`PRAGMA application_id=0x54454c4c; PRAGMA user_version=32;
        INSERT INTO message(id,channel_id,channel_seq,request_id,author_id,author_name,avatar,device_id,text,created_at)
          VALUES ('q','general',1,'q','owner','You','owner','desktop','question',100),
            ('a','general',2,'a','codex','原作者','openai','desktop','original answer',101);
        UPDATE channel SET channel_seq=2 WHERE id='general';
        INSERT INTO recipient VALUES('q','codex');
        INSERT INTO run(id,message_id,partner_id,device_id,status,model)
           VALUES('r','q','codex','desktop','completed','fixture');
        INSERT INTO run_result(run_id,reply_id,model,billing,input,output,cache_read,completed_at)
           VALUES('r','a','fixture','api',34,23,1,1766140800000);
        INSERT INTO draft VALUES('general','desktop','未发草稿',1);`);
    } finally { db.close(); }
  });
  const original = await catalog();
  assert.equal(original.items.length, 4);
  assert.equal(original.inactive, undefined);
  const usage = await api('/v1/usage/daily');
  assert.ok(usage.items.some(r => r.partnerId === 'codex'));
  for (const p of original.items) await change(p.id, 'removed', 'remove-' + p.id, original.seq);
  await reopen();
  assert.deepEqual((await catalog()).items, []);
  assert.equal((await catalog()).inactive.length, 4);
  assert.deepEqual((await team('general')).memberIds, []);
  assert.deepEqual((await api('/v1/channels/general/activities')), []);
  await assert.rejects(api('/v1/channels/general/messages', 'POST', { requestId: 'send', text: 'no' }), { status: 404 });
  const old = (await api('/v1/channels/general/messages')).items;
  assert.equal(old.length, 2);
  assert.equal(old.find(m => m.id === 'a').authorName, '原作者');
  assert.deepEqual((await api('/v1/usage/daily')).items, usage.items);
  const backups = (await readdir(dir)).filter(n => /^tellurion\.sqlite\.bak-v32-[0-9a-f-]+$/.test(n));
  assert.equal(backups.length, 1);
  const db = new DatabaseSync(join(dir, backups[0]), { readOnly: true });
  try {
    assert.equal(db.prepare('PRAGMA user_version').get().user_version, 32);
    assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
    assert.equal(db.prepare('SELECT count(*) n FROM partner').get().n, 4);
    assert.equal(db.prepare("SELECT text FROM draft WHERE channel_id='general'").get().text, '未发草稿');
  } finally { db.close(); }
  await change('codex', 'active', 'restore');
  assert.deepEqual((await team('lab')).memberIds, []);
  await api('/v1/teams/lab', 'PATCH', { requestId: 'pick', memberIds: ['codex'] });
  assert.deepEqual((await team('lab')).memberIds, ['codex']);
  assert.deepEqual((await team('general')).memberIds, []);
});

test('pause preserves memberships. Stale direct, mixed recipients, team edits and schedules cannot wake a paused partner', async t => {
  const { api, team, catalog, change, reopen } = await profile(t);
  const seq = (await catalog()).seq;
  const receipt = await change('codex', 'paused', 'off', seq);
  assert.deepEqual(await change('codex', 'paused', 'off', seq), receipt);
  await assert.rejects(change('codex', 'active', 'off', seq), { message: 'REQUEST_ID_REUSED' });
  await assert.rejects(change('codex', 'removed', 'stale', seq), { message: 'REVISION_CONFLICT' });
  assert.equal(await team('direct'), undefined);
  assert.deepEqual((await team('lab')).memberIds, []);
  assert.equal((await catalog()).inactive[0].state, 'paused');
  await assert.rejects(api('/v1/channels/direct/messages', 'POST', { requestId: 'dm', text: 'old tab' }), { status: 404 });
  await assert.rejects(api('/v1/channels/general/messages', 'POST', { requestId: 'mixed', text: 'no', recipientIds: ['claude', 'codex'] }), { status: 404 });
  await assert.rejects(api('/v1/teams/lab', 'PATCH', { requestId: 'old', memberIds: ['codex'] }), { status: 404 });
  await assert.rejects(api('/v1/teams', 'POST', { name: 'new', requestId: 'no', memberIds: ['codex'] }), { status: 404 });
  const schedule = { name: 'test', expr: '0 9 * * *', text: 'not sent' };
  await assert.rejects(api('/v1/cron/jobs', 'POST', { ...schedule, requestId: 'team-job', channelId: 'general', recipientIds: ['codex'] }), { status: 400 });
  await assert.rejects(api('/v1/cron/jobs', 'POST', { ...schedule, requestId: 'direct-job', channelId: 'direct' }), { status: 404 });
  assert.deepEqual((await api('/v1/cron/jobs')).items, []);
  assert.equal((await catalog()).seq, receipt.seq);
  assert.equal((await api('/v1/channels/general/messages')).items.length, 0);
  assert.equal((await api('/v1/channels/general/activities')).find(a => a.partnerId === 'claude').queued, 0);
  await api('/v1/teams/lab', 'PATCH', { requestId: 'add', memberIds: ['gemini'] });
  await reopen();
  assert.deepEqual(await change('codex', 'paused', 'off', seq), receipt);
  await change('codex', 'active', 'back');
  assert.deepEqual((await team('lab')).memberIds.sort(), ['codex', 'gemini']);
  assert.equal((await team('direct')).partnerId, 'codex');
  assert.equal((await team('general')).memberIds.length, 4);
  assert.deepEqual(await change('codex', 'paused', 'off', seq), receipt);
  assert.equal((await catalog()).inactive, undefined);
});

test('only one of two edits to the same snapshot wins. Queued partners cannot be paused or removed', async t => {
  const { api, catalog, change } = await profile(t);
  const before = await catalog();
  const results = await Promise.allSettled(['paused', 'removed'].map(s => change('gemini', s, s, before.seq)));
  assert.equal(results.filter(r => r.status === 'fulfilled').length, 1);
  assert.equal(results.find(r => r.status === 'rejected').reason.message, 'REVISION_CONFLICT');
  await api('/v1/channels/direct/messages', 'POST', { requestId: 'work', text: 'queued' });
  const snapshot = await catalog();
  for (const state of ['paused', 'removed']) {
    await assert.rejects(change('codex', state, 'busy-' + state), { status: 409, message: 'PARTNER_BUSY' });
  }
  await assert.rejects(change('missing', 'paused', 'bad'), { status: 404 });
  await assert.rejects(change('codex', 'unknown', 'bad'), { status: 400 });
  await assert.rejects(api(endpoint, 'POST', { partnerId: 'codex', requestId: 'bad', state: 'active', expectedSeq: 0, force: true }), { status: 400 });
  assert.deepEqual(await catalog(), snapshot);
});

test('custom partners keep their endpoint when removed. Explicitly deleted identities cannot be resurrected', async t => {
  const { api, catalog, change } = await profile(t);
  const p = await api('/v1/partners', 'POST', { requestId: 'create', name: '自订', brand: 'custom',
    baseUrl: 'https://example.org/v1', models: ['test'], defaultModel: 'test', efforts: [] });
  await change(p.id, 'removed', 'hide');
  assert.deepEqual((await catalog()).inactive[0].partner, p);
  await change(p.id, 'active', 'show');
  assert.deepEqual((await catalog()).items.find(v => v.id === p.id), p);
  await api('/v1/partners/' + p.id, 'DELETE', { requestId: 'forget', expectedRevision: p.revision });
  await assert.rejects(change(p.id, 'active', 'stale'), { status: 404 });
  assert.ok(!(await catalog()).items.some(v => v.id === p.id));
});
