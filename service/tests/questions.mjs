import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {once} from 'node:events';
import {DatabaseSync} from 'node:sqlite';
import {mkdtemp, rm} from 'node:fs/promises';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {setTimeout as delay} from 'node:timers/promises';
import {startLocal} from '../../protocol/local.mjs';
import {MEMORY_PROPOSAL_RULES, QUESTION_RULES, SUBMISSION_RULES, PEER_DISPATCH_RULES, TEAM_RULES} from '../../protocol/promptRules.mjs';
import {serviceExe} from './support/exe.mjs';

const BASE_INSTRUCTION = '请只用文字回复本轮消息，不运行命令、不访问文件、不调用工具。';
const root = fileURLToPath(new URL('../target/', import.meta.url));
const exe = serviceExe();

async function until(condition, label) {
  for (let i = 0; i < 240; i++) {
    if (await condition()) return;
    await delay(25);
  }
  assert.fail('Timed out waiting for ' + label);
}

test('S126: team reply fence becomes a question; answer sends a quoted directed message and queues the asker run; malformed/summary/direct replies create none', async (t) => {
  const dir = await mkdtemp(join(root, 'questions-'));
  let client, release;
  const hold = new Promise((resolve) => { release = resolve; });
  const calls = [];
  const server = createServer(async (req, res) => {
    let raw = '';
    for await (const bytes of req) raw += bytes;
    const body = JSON.parse(raw);
    const system = String(body.messages?.[0]?.content ?? '');
    const user = body.messages.filter((m) => m.role === 'user').at(-1)?.content ?? '';
    calls.push({ path: req.url, system, user });
    if (user.endsWith('PostgreSQL')) await hold;
    let content = '好的';
    if (user === 'ask') content = '先看一下。\n【提问】要用哪一个资料库？\n- SQLite\n- PostgreSQL\n- MySQL\n【/提问】';
    else if (user === 'bad') content = '【提问】坏选项\n- 只有一个\n【/提问】\n【提问】还没收尾';
    else if (user === 'direct ask') content = '【提问】单聊不该建题【/提问】';
    else if (system === BASE_INSTRUCTION) content = '【提问】摘要不该建题\n- 甲\n- 乙\n【/提问】';
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      choices: [{ message: { content }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 4, completion_tokens: 2 },
    }));
  });
  t.after(async () => {
    release();
    await client?.stop();
    server.close();
    server.closeAllConnections();
    await rm(dir, { recursive: true, maxRetries: 5, force: true });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const host = 'http://127.0.0.1:' + server.address().port;
  client = await startLocal(exe, dir, { providers: {} });
  const api = client.request;

  const partner = await api('/v1/partners', 'POST', {
    requestId: 'create', name: 'Asker', brand: 'moonshot', baseUrl: host + '/v1',
    models: ['M'], defaultModel: 'M', efforts: ['low'], defaultEffort: 'low',
  });
  const { team, directs } = await api('/v1/teams', 'POST', {
    requestId: 'team', name: null, memberIds: [partner.id], firstMessage: { text: 'ask' },
  });
  const room = '/v1/channels/' + team.id;
  const panel = () => api(room + '/collaboration');
  const messages = (channel = room) => api(channel + '/messages');

  // 1) The completed team reply keeps the fence in the raw message, and the same transaction
  //    creates an open question for the replying partner with its options and source message.
  await until(async () => (await panel()).questions.length === 1, 'question created');
  const q = (await panel()).questions[0];
  assert.equal(q.partnerId, partner.id);
  assert.equal(q.body, '要用哪一个资料库？');
  assert.deepEqual(q.options, ['SQLite', 'PostgreSQL', 'MySQL']);
  const firstItems = (await messages()).items;
  assert.equal(firstItems.length, 2);
  const source = firstItems.at(-1);
  assert.equal(source.authorId, partner.id);
  assert.ok(source.text.includes('【提问】'));
  assert.ok(source.text.includes('【/提问】'));
  {
    const db = new DatabaseSync(join(dir, 'tellurion.sqlite'));
    try {
      const row = db.prepare('SELECT options,source_message_id FROM question WHERE id=?').get(q.id);
      assert.equal(row.source_message_id, source.id);
      assert.deepEqual(JSON.parse(row.options), ['SQLite', 'PostgreSQL', 'MySQL']);
    } finally { db.close(); }
  }

  // 2) Answering with a reply writes one user message quoting the source, addressed only to
  //    the asking partner, and the asker's run starts on that message.
  const answered = await api('/v1/questions/' + q.id + '/answer', 'POST', {
    requestId: 'answer-1', reply: 'PostgreSQL',
  });
  assert.equal(answered.kind, 'collaborationChanged');
  const answerMsg = (await messages()).items.at(-1);
  assert.equal(answerMsg.text, 'PostgreSQL');
  assert.equal(answerMsg.authorId, 'owner');
  assert.equal(answerMsg.authorName, 'You');
  assert.equal(answerMsg.replyTo?.id, source.id);
  await until(() => calls.length >= 2, 'answer run request');
  const lane = (await api(room + '/activities')).find((x) => x.partnerId === partner.id);
  assert.equal(lane.phase, 'running');
  assert.equal(lane.messageId, answerMsg.id);
  {
    const db = new DatabaseSync(join(dir, 'tellurion.sqlite'));
    try {
      const rows = db.prepare('SELECT partner_id FROM recipient WHERE message_id=?').all(answerMsg.id);
      assert.deepEqual(rows.map((r) => r.partner_id), [partner.id]);
    } finally { db.close(); }
  }
  release();
  await until(async () => (await messages()).items.at(-1)?.text === '好的', 'answer run reply');

  // 3) Malformed fences stay plain text and create no question.
  await api(room + '/messages', 'POST', { requestId: 'bad', text: 'bad', recipientIds: [partner.id] });
  await until(async () => (await messages()).items.at(-1)?.text.includes('坏选项'), 'bad reply');
  // The answered question is closed, so the panel has no open questions left; the malformed
  // reply added no row (still exactly one question in the database).
  assert.equal((await panel()).questions.length, 0);
  {
    const db = new DatabaseSync(join(dir, 'tellurion.sqlite'));
    try {
      assert.equal(db.prepare('SELECT count(*) AS n FROM question').get().n, 1);
    } finally { db.close(); }
  }

  // 4) Direct-channel fences never create questions.
  const direct = '/v1/channels/' + directs[0].id;
  await api(direct + '/messages', 'POST', { requestId: 'direct-1', text: 'direct ask' });
  await until(async () => (await messages(direct)).items.at(-1)?.text.includes('单聊不该建题'), 'direct reply');

  // 5) Summary runs never create questions and never get the question prompt rule.
  const started = await api(room + '/summaries', 'POST', { requestId: 'sum-1', partnerId: partner.id });
  assert.equal(started.kind, 'collaborationChanged');
  await until(async () => (await panel()).summaries.length === 1, 'summary written');
  assert.equal((await panel()).questions.length, 0);
  {
    const db = new DatabaseSync(join(dir, 'tellurion.sqlite'));
    try {
      assert.equal(db.prepare('SELECT count(*) AS n FROM question').get().n, 1);
    } finally { db.close(); }
  }

  // Prompt rules: team replies carry the question fence sentence; direct and summary do not.
  const askCall = calls.find((c) => c.user === 'ask');
  assert.equal(askCall.system, BASE_INSTRUCTION + '\n\n' + TEAM_RULES + '\n\n' + MEMORY_PROPOSAL_RULES + '\n\n' + QUESTION_RULES + '\n\n' + SUBMISSION_RULES + '\n\n' + PEER_DISPATCH_RULES);
  const badCall = calls.find((c) => c.user === 'bad');
  assert.ok(badCall.system.includes(QUESTION_RULES));
assert.ok(badCall.system.includes(SUBMISSION_RULES));
  const directCall = calls.find((c) => c.user === 'direct ask');
  assert.equal(directCall.system, BASE_INSTRUCTION + '\n\n' + TEAM_RULES);
  const summaryCalls = calls.filter((c) => c.system === BASE_INSTRUCTION);
  assert.equal(summaryCalls.length, 1);
  assert.equal(summaryCalls[0].system.includes('【提问】'), false);
  assert.equal(summaryCalls[0].system.includes(QUESTION_RULES), false);
assert.equal(summaryCalls[0].system.includes(SUBMISSION_RULES), false);
});

test('S126: dismissing an open question sends no message and queues no run', async (t) => {
  const dir = await mkdtemp(join(root, 'questions-dismiss-'));
  let client;
  const calls = [];
  const server = createServer(async (req, res) => {
    let raw = '';
    for await (const bytes of req) raw += bytes;
    const body = JSON.parse(raw);
    const user = body.messages.filter((m) => m.role === 'user').at(-1)?.content ?? '';
    calls.push(user);
    const content = user === 'ask' ? '【提问】要不要保留？【/提问】' : '好的';
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      choices: [{ message: { content }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 4, completion_tokens: 2 },
    }));
  });
  t.after(async () => {
    await client?.stop();
    server.close();
    server.closeAllConnections();
    await rm(dir, { recursive: true, maxRetries: 5, force: true });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const host = 'http://127.0.0.1:' + server.address().port;
  client = await startLocal(exe, dir, { providers: {} });
  const api = client.request;
  const partner = await api('/v1/partners', 'POST', {
    requestId: 'create', name: 'Asker', brand: 'moonshot', baseUrl: host + '/v1',
    models: ['M'], defaultModel: 'M', efforts: ['low'], defaultEffort: 'low',
  });
  const { team } = await api('/v1/teams', 'POST', {
    requestId: 'team', name: null, memberIds: [partner.id], firstMessage: { text: 'ask' },
  });
  const room = '/v1/channels/' + team.id;
  const panel = () => api(room + '/collaboration');
  const messages = () => api(room + '/messages');
  await until(async () => (await panel()).questions.length === 1, 'free-form question');
  const q = (await panel()).questions[0];
  assert.equal(q.options, undefined);
  const before = (await messages()).items.length;
  const callsBefore = calls.length;
  const dismissed = await api('/v1/questions/' + q.id + '/answer', 'POST', {
    requestId: 'dismiss-1', reply: null,
  });
  assert.equal(dismissed.kind, 'collaborationChanged');
  assert.equal((await panel()).questions.length, 0);
  assert.equal((await messages()).items.length, before);
  assert.equal(calls.length, callsBefore);
});
