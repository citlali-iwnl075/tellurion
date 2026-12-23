import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { startLocal } from '../../protocol/local.mjs';
import { serviceExe } from './support/exe.mjs';

const root = fileURLToPath(new URL('../target/', import.meta.url));
const exe = serviceExe();

test('v4 receipts: team/direct attribution, Beijing dispatch windows and local completion days', async t => {
  const dir = await mkdtemp(join(root, 'usage-'));
  let client;
  t.after(async () => {
    await client?.stop();
    await rm(dir, { recursive: true, maxRetries: 5, force: true });
  });
  const prices = JSON.parse(await readFile(new URL('../../data/prices/deepseek.json', import.meta.url), 'utf8'));
  for (const item of prices.items) {
    assert.deepEqual(item.peak_hours, { tz: 'Asia/Shanghai', ranges: ['09:00-12:00', '14:00-18:00'] });
    assert.equal(item.weekdays_only, true);
  }

  const db = new DatabaseSync(join(dir, 'tellurion.sqlite'));
  const monday = '2026-12-14';
  const at = (time, day = monday) => Date.parse(day + 'T' + time + '+08:00');
  const completed = at('18:00:01');
  let n = 0;
  let direct;
  function run(channel, start, tokens, end = completed, partner = 'deepseek') {
    const i = ++n;
    const id = 'r' + i;
    for (const [key, author] of [['q', 'owner'], ['a', partner]]) {
      const mid = key + i;
      db.prepare("INSERT INTO message VALUES(?,?,?,?,?,?,'avatar','desktop','fixture',?)")
        .run(mid, channel, i * 2 + Number(key === 'a'), mid, author, author, end);
    }
    db.prepare("INSERT INTO recipient VALUES(?,?)").run('q' + i, partner);
    db.prepare("INSERT INTO run VALUES(?,?,?,'desktop','completed','test',NULL)").run(id, 'q' + i, partner);
    db.prepare("INSERT INTO run_result VALUES(?,?,'test','api',?,1,0,?)").run(id, 'a' + i, tokens, end);
    if (start === null) return;
    const seq = db.prepare("INSERT INTO event(id,channel_id,channel_seq,kind,entity_id,partner_id,version,device_id,created_at) VALUES(?,?,?,'activityChanged',?,?,1,'desktop',?)")
      .run('e' + i, channel, i, id, partner, start).lastInsertRowid;
    db.prepare('INSERT INTO activity_snapshot VALUES(?,?,?)')
      .run(seq, channel, JSON.stringify({ phase: 'running', busySince: start, runId: id }));
  }
  try {
    for (const migration of ['001', 'demo', '002', '003', '004']) {
      db.exec(await readFile(new URL('../migrations/' + migration + '.sql', import.meta.url), 'utf8'));
    }
    db.exec("PRAGMA application_id=0x54454c4c; PRAGMA user_version=4; INSERT INTO membership VALUES('lab','deepseek')");
    direct = db.prepare("SELECT id FROM channel WHERE kind='direct' AND partner_id='deepseek' AND team_id='home'").get().id;
    run('general', at('08:59:59.999'), 1);
    run(direct, at('09:00:00'), 2);
    run('general', at('11:59:59.999'), 4);
    run(direct, at('12:00:00'), 8);
    run('general', at('13:59:59.999'), 16);
    run('general', at('14:00:00'), 32);
    run('general', at('17:59:59.999'), 64);
    run('general', at('18:00:00'), 128);
    run('general', null, 256);
    run('lab', at('10:00:00'), 512);
    run('general', at('10:00:00'), 1024, completed, 'codex');
    for (const day of ['2026-12-19', '2026-12-20']) {
      run('general', at('10:00:00', day), 2048, at('10:00:01', day));
    }
  } finally { db.close(); }
  client = await startLocal(exe, dir);
  const page = await client.request('/v1/usage/daily');
  assert.equal((await readdir(dir)).filter(f => f.includes('.bak-v4-')).length, 1);
  const primary = page.items.filter(r => r.input !== 2048);
  const d = new Date(completed);
  const localDay = [d.getFullYear(), d.getMonth()+1, d.getDate()].map(v => String(v).padStart(2, '0')).join('-');
  assert.ok(primary.every(r => r.day === localDay));
  assert.deepEqual(primary.map(r => [r.partnerId, r.teamId, r.channelId, r.channelKind, r.window, r.input, r.runs]), [
    ['codex', 'home', 'general', 'team', null, 1024, 1],
    ['deepseek', 'home', 'general', 'team', null, 256, 1],
    ['deepseek', 'home', direct, 'direct', 'offpeak', 8, 1],
    ['deepseek', 'home', 'general', 'team', 'offpeak', 145, 3],
    ['deepseek', 'home', direct, 'direct', 'peak', 2, 1],
    ['deepseek', 'home', 'general', 'team', 'peak', 100, 3],
    ['deepseek', 'lab', 'lab', 'team', 'peak', 512, 1],
  ]);
  assert.deepEqual(page.items.filter(r => r.input === 2048).map(r => r.window), ['offpeak', 'offpeak']);
  await client.stop();
  client = await startLocal(exe, dir);
  assert.deepEqual(await client.request('/v1/usage/daily'), page);
});
