// S159: team responder (model) HTTP endpoints.
//  - PUT  /v1/teams/{id}/responder                     (team setting, channel list exposes it)
//  - POST /v1/channels/{channel}/responder             (store a responder reply, kind='responder')
//  - POST /v1/channels/{channel}/summaries/responder   (prepare a responder-written summary)
//  - POST /v1/channels/{channel}/summaries/{round}/responder-complete (insert the summary)
// Also checks that kind='responder' messages never enter a summary prompt.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { startLocal } from '../../protocol/local.mjs';
import { serviceExe } from './support/exe.mjs';

const root = fileURLToPath(new URL('../target/', import.meta.url));
const exe = serviceExe();

const SUMMARY_BODY = '## 结论\n- 回话模型总结\n\n## 还没决定的事\n- 无\n\n## 下一步\n- 继续';

async function setup(t) {
  const dir = await mkdtemp(join(root, 'responder-'));
  let client;
  t.after(async () => {
    await client?.stop();
    await rm(dir, { recursive: true, force: true, maxRetries: 5 });
  });
  client = await startLocal(exe, dir, { demo: true });
  return { api: client.request };
}

test('auto can record local replies and summaries without adding a team member', async (t) => {
  const { api } = await setup(t);
  const room = '/v1/channels/lab';
  await api(room + '/messages', 'POST', { requestId: 'local-chat', text: '本地测试' });
  await api(room + '/responder', 'POST', { requestId: 'local-reply', text: '测试中', model: 'local' });
  const round = await api(room + '/summaries/responder', 'POST', { requestId: 'local-summary' });
  await api(room + '/summaries/' + round.roundId + '/responder-complete', 'POST', {
    version: round.version, body: SUMMARY_BODY, provider: 'local',
  });
  const page = await api(room + '/messages');
  assert.equal(page.items.find(m => m.kind === 'responder').avatar, 'local');
  assert.equal(page.items.find(m => m.text === SUMMARY_BODY).avatar, 'local');
  assert.equal((await api('/v1/channels')).items.find(c => c.id === 'lab').responder, 'auto');
});

test('team responder setting: validation, replay and channel projection', async (t) => {
  const { api } = await setup(t);

  // Demo team channel starts with the default 'auto'.
  const before = (await api('/v1/channels')).items.find((c) => c.id === 'lab');
  assert.equal(before.kind, 'team');
  assert.equal(before.responder, 'auto');

  // Invalid enum value -> 400 INVALID; unknown team -> 404 NOT_FOUND.
  await assert.rejects(
    api('/v1/teams/lab/responder', 'PUT', { requestId: 'set-bad', responder: 'nope' }),
    { status: 400, message: 'INVALID' },
  );
  await assert.rejects(
    api('/v1/teams/missing-team/responder', 'PUT', { requestId: 'set-missing', responder: 'claude' }),
    { status: 404, message: 'NOT_FOUND' },
  );

  const first = await api('/v1/teams/lab/responder', 'PUT', { requestId: 'set-1', responder: 'deepseek' });
  assert.equal(first.team.responder, 'deepseek');
  assert.equal((await api('/v1/channels')).items.find((c) => c.id === 'lab').responder, 'deepseek');

  // Replaying the same request returns the same result and writes nothing new.
  const replay = await api('/v1/teams/lab/responder', 'PUT', { requestId: 'set-1', responder: 'deepseek' });
  assert.deepEqual(replay, first);
  // Same request id, different body -> REQUEST_ID_REUSED.
  await assert.rejects(
    api('/v1/teams/lab/responder', 'PUT', { requestId: 'set-1', responder: 'claude' }),
    { status: 409, message: 'REQUEST_ID_REUSED' },
  );

  // Every allowed value round-trips, and 'auto' can be restored.
  for (const value of ['off', 'claude', 'codex', 'gemini', 'auto']) {
    const res = await api('/v1/teams/lab/responder', 'PUT', { requestId: 'set-v-' + value, responder: value });
    assert.equal(res.team.responder, value);
    assert.equal((await api('/v1/channels')).items.find((c) => c.id === 'lab').responder, value);
  }
  await api('/v1/teams/lab/responder', 'PUT', { requestId: 'set-back', responder: 'deepseek' });
});

test('responder reply: stores kind=responder messages for team channels only', async (t) => {
  const { api } = await setup(t);
  const room = '/v1/channels/lab';

  // Invalid bodies / channel kinds are refused.
  await assert.rejects(api(room + '/responder', 'POST', { requestId: 'rep-empty', text: '   ', model: 'deepseek' }), {
    status: 400,
    message: 'INVALID',
  });
  await assert.rejects(
    api(room + '/responder', 'POST', { requestId: 'rep-long', text: '长'.repeat(501), model: 'deepseek' }),
    { status: 400, message: 'INVALID' },
  );
  await assert.rejects(api(room + '/responder', 'POST', { requestId: 'rep-model', text: '好的', model: 'nope' }), {
    status: 400,
    message: 'INVALID',
  });
  await assert.rejects(api('/v1/channels/nope/responder', 'POST', { requestId: 'rep-missing', text: '好的', model: 'deepseek' }), {
    status: 404,
    message: 'NOT_FOUND',
  });
  const direct = (await api('/v1/channels')).items.find((c) => c.kind === 'direct');
  assert.ok(direct, 'demo has a direct channel');
  await assert.rejects(
    api('/v1/channels/' + direct.id + '/responder', 'POST', { requestId: 'rep-direct', text: '好的', model: 'deepseek' }),
    { status: 400, message: 'INVALID' },
  );

  const first = await api(room + '/responder', 'POST', { requestId: 'rep-1', text: ' 正在做第二步 ', model: 'deepseek' });
  // Replay returns the same event and writes no second message.
  const replay = await api(room + '/responder', 'POST', { requestId: 'rep-1', text: ' 正在做第二步 ', model: 'deepseek' });
  assert.deepEqual(replay, first);
  // Same request id, different body -> REQUEST_ID_REUSED.
  await assert.rejects(
    api(room + '/responder', 'POST', { requestId: 'rep-1', text: '别的', model: 'deepseek' }),
    { status: 409, message: 'REQUEST_ID_REUSED' },
  );

  // 'steps' is a valid model (fallback reply) and is stored as avatar too.
  await api(room + '/responder', 'POST', { requestId: 'rep-2', text: '做到第三步了', model: 'steps' });

  const page = await api(room + '/messages');
  const replies = page.items.filter((m) => m.kind === 'responder');
  assert.equal(replies.length, 2);
  assert.equal(replies[0].text, '正在做第二步');
  assert.equal(replies[0].authorId, 'system');
  assert.equal(replies[0].authorName, 'system');
  assert.equal(replies[0].avatar, 'deepseek');
  assert.equal(replies[1].avatar, 'steps');
  assert.ok(replies[0].channelSeq > 0);
  assert.equal(page.items.find((m) => m.text === '正在做第二步').requestId, 'rep-1');
});

test('responder summary: start/complete are idempotent and exclude kind=responder from the prompt', async (t) => {
  const { api } = await setup(t);
  const room = '/v1/channels/lab';
  assert.equal((await api(room + '/collaboration')).summaries.length, 0);

  // Nothing to summarize yet -> NOTHING_TO_SUMMARIZE; bad body -> INVALID.
  await assert.rejects(api(room + '/summaries/responder', 'POST', { requestId: 'rs-empty' }), {
    status: 409,
    message: 'NOTHING_TO_SUMMARIZE',
  });
  await assert.rejects(api(room + '/summaries/responder', 'POST', { requestId: '' }), {
    status: 400,
    message: 'INVALID',
  });
  const direct = (await api('/v1/channels')).items.find((c) => c.kind === 'direct');
  await assert.rejects(api('/v1/channels/' + direct.id + '/summaries/responder', 'POST', { requestId: 'rs-direct' }), {
    status: 400,
    message: 'INVALID',
  });

  // Discussion message + a responder reply that is newer than the discussion.
  await api(room + '/messages', 'POST', { requestId: 'chat-1', text: '先做后端，再做画面' });
  await api(room + '/responder', 'POST', { requestId: 'rep-1', text: '进度：正在写后端', model: 'claude' });

  // Redo with no previous summary -> 400 INVALID.
  await assert.rejects(api(room + '/summaries/responder', 'POST', { requestId: 'rs-redo0', redo: true }), {
    status: 400,
    message: 'INVALID',
  });

  const started = await api(room + '/summaries/responder', 'POST', { requestId: 'rs-1' });
  assert.match(started.roundId, /^[0-9a-f-]{36}$/);
  assert.equal(started.version, 1);
  assert.equal(started.rangeStartSeq, 0);
  assert.ok(started.rangeEndSeq >= 2, 'range end covers the channel sequence');
  assert.ok(started.requestMessageId);
  // The prompt contains the human discussion but never the responder's own reply.
  assert.ok(started.prompt.includes('先做后端，再做画面'));
  assert.ok(!started.prompt.includes('进度：正在写后端'));
  // The trigger message is a summary_request authored by the owner.
  let page = await api(room + '/messages');
  const trigger = page.items.find((m) => m.kind === 'summary_request');
  assert.ok(trigger);
  assert.equal(trigger.id, started.requestMessageId);
  assert.equal(trigger.authorId, 'owner');
  assert.equal(trigger.text, '请回话模型总结这一轮讨论');

  // Replay returns the same plan and inserts no second trigger message.
  const replay = await api(room + '/summaries/responder', 'POST', { requestId: 'rs-1' });
  assert.deepEqual(replay, started);
  page = await api(room + '/messages');
  assert.equal(page.items.filter((m) => m.kind === 'summary_request').length, 1);

  // Complete: validation first.
  const complete = room + '/summaries/' + started.roundId + '/responder-complete';
  await assert.rejects(api(complete, 'POST', { version: 1, body: '   ', provider: 'deepseek' }), {
    status: 400,
    message: 'INVALID',
  });
  await assert.rejects(api(complete, 'POST', { version: 1, body: SUMMARY_BODY, provider: 'steps' }), {
    status: 400,
    message: 'INVALID',
  });
  await assert.rejects(api(complete, 'POST', { version: 2, body: SUMMARY_BODY, provider: 'deepseek' }), {
    status: 404,
    message: 'NOT_FOUND',
  });
  await assert.rejects(
    api(room + '/summaries/00000000-0000-4000-8000-000000000000/responder-complete', 'POST', {
      version: 1,
      body: SUMMARY_BODY,
      provider: 'deepseek',
    }),
    { status: 404, message: 'NOT_FOUND' },
  );
  await assert.rejects(
    api('/v1/channels/' + direct.id + '/summaries/' + started.roundId + '/responder-complete', 'POST', {
      version: 1,
      body: SUMMARY_BODY,
      provider: 'deepseek',
    }),
    { status: 400, message: 'INVALID' },
  );

  // Complete (provider gemini wins the auto chain but the actual one is recorded).
  const done = await api(complete, 'POST', { version: 1, body: SUMMARY_BODY, provider: 'gemini', model: 'gemini-pro' });
  assert.equal(done.kind, 'collaborationChanged');
  // Replay is idempotent: same summary, no duplicate message.
  await api(complete, 'POST', { version: 1, body: SUMMARY_BODY, provider: 'gemini' });

  const panel = await api(room + '/collaboration');
  assert.equal(panel.summaries.length, 1);
  const row = panel.summaries[0];
  assert.equal(row.roundId, started.roundId);
  assert.equal(row.version, 1);
  assert.equal(row.body, SUMMARY_BODY);
  assert.equal(row.authorPartnerId, null);
  assert.equal(row.responder, 'gemini');
  assert.equal(row.rangeStartSeq, started.rangeStartSeq);
  assert.equal(row.rangeEndSeq, started.rangeEndSeq);
  assert.equal(panel.unreadSummaries, 1);

  page = await api(room + '/messages');
  const summaries = page.items.filter((m) => m.kind === 'summary');
  assert.equal(summaries.length, 1);
  assert.equal(summaries[0].id, row.messageId);
  assert.equal(summaries[0].authorId, 'system');
  assert.equal(summaries[0].authorName, '回话模型');
  assert.equal(summaries[0].avatar, 'gemini');
  assert.equal(summaries[0].text, SUMMARY_BODY);

  // The responder summary message never enters the next prompt either.
  await assert.rejects(api(room + '/summaries/responder', 'POST', { requestId: 'rs-none' }), {
    status: 409,
    message: 'NOTHING_TO_SUMMARIZE',
  });

  // New discussion -> new round; the old summary and responder notices stay out of the prompt.
  await api(room + '/messages', 'POST', { requestId: 'chat-2', text: '下一步做画面' });
  // responder off blocks new responder summaries (backend guard for direct callers).
  await api('/v1/teams/lab/responder', 'PUT', { requestId: 'off-1', responder: 'off' });
  await assert.rejects(api(room + '/summaries/responder', 'POST', { requestId: 'rs-off' }), {
    status: 400,
    message: 'INVALID',
  });
  // replaying the old request still answers with the old plan, even while off.
  assert.deepEqual(await api(room + '/summaries/responder', 'POST', { requestId: 'rs-1' }), started);
  await api('/v1/teams/lab/responder', 'PUT', { requestId: 'off-back', responder: 'auto' });
  const second = await api(room + '/summaries/responder', 'POST', { requestId: 'rs-2' });
  assert.notEqual(second.roundId, started.roundId);
  assert.equal(second.version, 1);
  assert.ok(second.rangeStartSeq > 0);
  assert.ok(second.prompt.includes('下一步做画面'));
  // Only kind IN ('text','cron') enters the prompt: previous summaries and responder notices stay out.
  assert.ok(!second.prompt.includes('回话模型总结'));
  assert.ok(!second.prompt.includes('进度：正在写后端'));
  await api(room + '/summaries/' + second.roundId + '/responder-complete', 'POST', {
    version: 1,
    body: '第二轮总结',
    provider: 'deepseek',
  });

  // Redo: same round as the latest summary, version+1, same range, trigger says 重新总结.
  const redo = await api(room + '/summaries/responder', 'POST', { requestId: 'rs-redo', redo: true });
  assert.equal(redo.roundId, second.roundId);
  assert.equal(redo.version, 2);
  assert.equal(redo.rangeStartSeq, second.rangeStartSeq);
  assert.equal(redo.rangeEndSeq, second.rangeEndSeq);
  page = await api(room + '/messages');
  assert.ok(page.items.some((m) => m.kind === 'summary_request' && m.text === '请回话模型重新总结上一份'));
  await api(room + '/summaries/' + redo.roundId + '/responder-complete', 'POST', {
    version: 2,
    body: '第二轮总结（改）',
    provider: 'claude',
  });
  const finalPanel = await api(room + '/collaboration');
  assert.equal(finalPanel.summaries.length, 2);
  assert.equal(finalPanel.summaries[0].roundId, second.roundId);
  assert.equal(finalPanel.summaries[0].version, 2);
  assert.equal(finalPanel.summaries[0].responder, 'claude');
  assert.equal(finalPanel.summaries[0].body, '第二轮总结（改）');
  assert.equal(finalPanel.summaries[0].authorPartnerId, null);
});
