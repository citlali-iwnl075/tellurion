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

function report(title, summary, extra = '') {
  return `【提交】\n成果：${title}\n摘要：${summary}\n${extra}【/提交】`;
}

test('S129: team reply fence becomes a versioned submission; task title match is exact; malformed/direct/summary replies create none', async (t) => {
  const dir = await mkdtemp(join(root, 'submissions-'));
  let client;
  const calls = [];
  const server = createServer(async (req, res) => {
    let raw = '';
    for await (const bytes of req) raw += bytes;
    const body = JSON.parse(raw);
    const system = String(body.messages?.[0]?.content ?? '');
    const user = body.messages.filter((m) => m.role === 'user').at(-1)?.content ?? '';
    calls.push({ path: req.url, system, user });
    let content = '好的';
    if (user === 'submit') {
      content = '做完了。\n' + report('结算页重做', '重写结算页并修好金额。', '提交：abc1234\n文件：src/a.ts\n文件：tests/a.test.ts\n');
    } else if (user === 'submit2') {
      content = report('结算页重做', '第二版，补了边界情况。', '文件：src/a.ts\n');
    } else if (user === 'submit3') {
      content = report('资料库迁移', '照任务卡交付。', '提交：deadbee\n');
    } else if (user === 'bad') {
      content = '【提交】\n成果：缺摘要\n【/提交】\n【提交】\n成果：好\n摘要：坏的\n备注：不认识\n【/提交】\n【提交】还没收尾';
    } else if (user === 'direct') {
      content = report('单聊不该建', 'x');
    } else if (system === BASE_INSTRUCTION) {
      content = report('摘要不该建', 'x');
    }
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
    requestId: 'create', name: 'Submitter', brand: 'moonshot', baseUrl: host + '/v1',
    models: ['M'], defaultModel: 'M', efforts: ['low'], defaultEffort: 'low',
  });
  const { team, directs } = await api('/v1/teams', 'POST', {
    requestId: 'team', name: null, memberIds: [partner.id], firstMessage: { text: 'submit' },
  });
  const room = '/v1/channels/' + team.id;
  const panel = () => api(room + '/collaboration');
  const messages = (channel = room) => api(channel + '/messages');

  // 1) The completed team reply keeps the fence in the raw message and creates one submission
  //    with parsed fields, version 1 and state submitted.
  await until(async () => (await panel()).submissions.length === 1, 'submission created');
  const first = (await panel()).submissions[0];
  assert.equal(first.partnerId, partner.id);
  assert.equal(first.name, '结算页重做');
  assert.equal(first.version, 1);
  assert.equal(first.summary, '重写结算页并修好金额。');
  assert.equal(first.commit, 'abc1234');
  assert.deepEqual(first.files, ['src/a.ts', 'tests/a.test.ts']);
  assert.equal(first.state, 'submitted');
  assert.equal(first.taskId, undefined);
  assert.equal(first.reviewNote, undefined);
  assert.equal(first.reviewedAt, undefined);
  assert.equal('artifactId' in first, false);
  const firstItems = (await messages()).items;
  const source1 = firstItems.at(-1);
  assert.equal(source1.authorId, partner.id);
  assert.ok(source1.text.includes('【提交】'));
  assert.ok(source1.text.includes('【/提交】'));
  {
    const db = new DatabaseSync(join(dir, 'tellurion.sqlite'));
    try {
      const row = db.prepare('SELECT channel_id,partner_id,source_message_id,state,version FROM submission_report WHERE id=?').get(first.id);
      assert.equal(row.channel_id, team.id);
      assert.equal(row.partner_id, partner.id);
      assert.equal(row.source_message_id, source1.id);
      assert.equal(row.state, 'submitted');
      assert.equal(row.version, 1);
    } finally { db.close(); }
  }

  // 2) Same channel + same title -> version 2, old row kept.
  await api(room + '/messages', 'POST', { requestId: 'm2', text: 'submit2', recipientIds: [partner.id] });
  await until(async () => (await panel()).submissions.length === 2, 'second version');
  let subs = (await panel()).submissions;
  assert.deepEqual(subs.map((s) => [s.name, s.version, s.state]), [
    ['结算页重做', 2, 'submitted'],
    ['结算页重做', 1, 'submitted'],
  ]);
  assert.equal(subs[0].commit, undefined);
  assert.deepEqual(subs[0].files, ['src/a.ts']);

  // 3) A task in the same channel is linked only when its title matches exactly.
  const task = await api(room + '/tasks', 'POST', { requestId: 'task-1', title: '资料库迁移' });
  assert.equal(task.kind, 'collaborationChanged');
  await api(room + '/messages', 'POST', { requestId: 'm3', text: 'submit3', recipientIds: [partner.id] });
  await until(async () => (await panel()).submissions.length === 3, 'third submission');
  subs = (await panel()).submissions;
  assert.equal(subs[0].name, '资料库迁移');
  assert.equal(subs[0].version, 1);
  assert.equal(subs[0].commit, 'deadbee');
  assert.equal(subs[0].taskId, task.entityId);
  assert.equal(subs[1].taskId, undefined);

  // 4) Malformed blocks (missing summary, unknown key, unclosed fence) are plain text: no rows.
  await api(room + '/messages', 'POST', { requestId: 'bad', text: 'bad', recipientIds: [partner.id] });
  await until(async () => (await messages()).items.at(-1)?.text.includes('还没收尾'), 'bad reply');

  // 5) Direct-channel and summary-run fences never create submissions.
  const direct = '/v1/channels/' + directs[0].id;
  await api(direct + '/messages', 'POST', { requestId: 'direct-1', text: 'direct' });
  await until(async () => (await messages(direct)).items.at(-1)?.text.includes('单聊不该建'), 'direct reply');
  await api(room + '/summaries', 'POST', { requestId: 'sum-1', partnerId: partner.id });
  await until(async () => (await panel()).summaries.length === 1, 'summary written');
  assert.equal((await panel()).submissions.length, 3);
  {
    const db = new DatabaseSync(join(dir, 'tellurion.sqlite'));
    try {
      assert.equal(db.prepare('SELECT count(*) AS n FROM submission_report').get().n, 3);
    } finally { db.close(); }
  }

  // Prompt rules: team replies carry the submission fence sentence; direct and summary do not.
  const teamCall = calls.find((c) => c.user === 'submit');
  assert.equal(teamCall.system, BASE_INSTRUCTION + '\n\n' + TEAM_RULES + '\n\n' + MEMORY_PROPOSAL_RULES + '\n\n' + QUESTION_RULES + '\n\n' + SUBMISSION_RULES + '\n\n' + PEER_DISPATCH_RULES);
  const directCall = calls.find((c) => c.user === 'direct');
  assert.equal(directCall.system, BASE_INSTRUCTION + '\n\n' + TEAM_RULES);
  const summaryCalls = calls.filter((c) => c.system === BASE_INSTRUCTION);
  assert.equal(summaryCalls.length, 1);
  assert.equal(summaryCalls[0].system.includes(SUBMISSION_RULES), false);
  assert.equal(summaryCalls[0].system.includes('【提交】'), false);
});

test('S129: review accept records only; review return needs a reason, sends a directed quoted message, queues the submitter and allows a new version', async (t) => {
  const dir = await mkdtemp(join(root, 'submissions-review-'));
  let client, release;
  const hold = new Promise((resolve) => { release = resolve; });
  const calls = [];
  const server = createServer(async (req, res) => {
    let raw = '';
    for await (const bytes of req) raw += bytes;
    const body = JSON.parse(raw);
    const user = body.messages.filter((m) => m.role === 'user').at(-1)?.content ?? '';
    calls.push(user);
    if (user.endsWith('请补测试')) await hold;
    let content = '好的';
    if (user === 'submit') content = report('结算页重做', '第一版');
    else if (user === 'submit2') content = report('结算页重做', '第二版');
    else if (user === 'submit3') content = report('结算页重做', '第三版');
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
    requestId: 'create', name: 'Submitter', brand: 'moonshot', baseUrl: host + '/v1',
    models: ['M'], defaultModel: 'M', efforts: ['low'], defaultEffort: 'low',
  });
  const { team } = await api('/v1/teams', 'POST', {
    requestId: 'team', name: null, memberIds: [partner.id], firstMessage: { text: 'submit' },
  });
  const room = '/v1/channels/' + team.id;
  const panel = () => api(room + '/collaboration');
  const messages = () => api(room + '/messages');
  await until(async () => (await panel()).submissions.length === 1, 'first submission');
  const first = (await panel()).submissions[0];

  // 1) Accept: state becomes accepted, reviewedAt recorded, nothing is sent or queued.
  const beforeMessages = (await messages()).items.length;
  const callsBeforeAccept = calls.length;
  const accepted = await api('/v1/submissions/' + first.id + '/review', 'POST', {
    requestId: 'acc-1', decision: 'accept', reply: null,
  });
  assert.equal(accepted.kind, 'collaborationChanged');
  assert.equal(accepted.entityId, first.id);
  let sub = (await panel()).submissions[0];
  assert.equal(sub.state, 'accepted');
  assert.equal(sub.reviewNote, undefined);
  assert.equal(typeof sub.reviewedAt, 'number');
  assert.equal((await messages()).items.length, beforeMessages);
  assert.equal(calls.length, callsBeforeAccept);

  // 2) Validation and state errors.
  await assert.rejects(
    api('/v1/submissions/' + first.id + '/review', 'POST', { requestId: 'acc-2', decision: 'return', reply: '退回' }),
    { status: 409, message: 'ALREADY_REVIEWED' },
  );
  await assert.rejects(
    api('/v1/submissions/missing/review', 'POST', { requestId: 'x-1', decision: 'accept', reply: null }),
    { status: 404, message: 'NOT_FOUND' },
  );
  await assert.rejects(
    api('/v1/submissions/' + first.id + '/review', 'POST', { requestId: 'x-2', decision: 'approve', reply: null }),
    { status: 400, message: 'INVALID' },
  );

  // Second version to review/return.
  await api(room + '/messages', 'POST', { requestId: 'm2', text: 'submit2', recipientIds: [partner.id] });
  await until(async () => (await panel()).submissions.length === 2, 'second submission');
  const second = (await panel()).submissions[0];
  assert.equal(second.version, 2);
  const source2 = (await messages()).items.at(-1);
  assert.equal(source2.authorId, partner.id);
  await assert.rejects(
    api('/v1/submissions/' + second.id + '/review', 'POST', { requestId: 'x-3', decision: 'return', reply: null }),
    { status: 400, message: 'INVALID' },
  );
  await assert.rejects(
    api('/v1/submissions/' + second.id + '/review', 'POST', { requestId: 'x-4', decision: 'return', reply: '   ' }),
    { status: 400, message: 'INVALID' },
  );
  await assert.rejects(
    api('/v1/submissions/' + second.id + '/review', 'POST', { requestId: 'x-5', decision: 'accept', reply: '多余' }),
    { status: 400, message: 'INVALID' },
  );
  const stillSub = (await panel()).submissions[0];
  assert.equal(stillSub.state, 'submitted');

  // 3) Return: state becomes returned, review note saved, one user message quoting the source
  //    addressed only to the submitter, and the submitter's run starts on that message.
  const returned = await api('/v1/submissions/' + second.id + '/review', 'POST', {
    requestId: 'ret-1', decision: 'return', reply: '请补测试',
  });
  assert.equal(returned.kind, 'collaborationChanged');
  sub = (await panel()).submissions[0];
  assert.equal(sub.state, 'returned');
  assert.equal(sub.reviewNote, '请补测试');
  assert.equal(typeof sub.reviewedAt, 'number');
  const returnMsg = (await messages()).items.at(-1);
  assert.equal(returnMsg.text, '请补测试');
  assert.equal(returnMsg.authorId, 'owner');
  assert.equal(returnMsg.authorName, 'You');
  assert.equal(returnMsg.replyTo?.id, source2.id);
  await until(() => calls.length >= callsBeforeAccept + 2, 'return run request');
  const lane = (await api(room + '/activities')).find((x) => x.partnerId === partner.id);
  assert.equal(lane.phase, 'running');
  assert.equal(lane.messageId, returnMsg.id);
  {
    const db = new DatabaseSync(join(dir, 'tellurion.sqlite'));
    try {
      const rows = db.prepare('SELECT partner_id FROM recipient WHERE message_id=?').all(returnMsg.id);
      assert.deepEqual(rows.map((r) => r.partner_id), [partner.id]);
      const row = db.prepare('SELECT state,review_note,reviewed_at FROM submission_report WHERE id=?').get(second.id);
      assert.equal(row.state, 'returned');
      assert.equal(row.review_note, '请补测试');
      assert.equal(typeof row.reviewed_at, 'number');
    } finally { db.close(); }
  }
  await assert.rejects(
    api('/v1/submissions/' + second.id + '/review', 'POST', { requestId: 'acc-3', decision: 'accept', reply: null }),
    { status: 409, message: 'ALREADY_REVIEWED' },
  );
  release();
  await until(async () => (await messages()).items.at(-1)?.text === '好的', 'return run reply');

  // 4) After a return the submitter can deliver a new version; old returned row is kept.
  await api(room + '/messages', 'POST', { requestId: 'm3', text: 'submit3', recipientIds: [partner.id] });
  await until(async () => (await panel()).submissions.length === 3, 'third version');
  const subs = (await panel()).submissions;
  assert.deepEqual(subs.map((s) => [s.version, s.state]), [[3, 'submitted'], [2, 'returned'], [1, 'accepted']]);
});
