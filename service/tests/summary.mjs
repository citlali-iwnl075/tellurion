import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { setTimeout as wait } from 'node:timers/promises';
import { startLocal } from '../../protocol/local.mjs';
import { startDispatch } from '../../protocol/dispatch.mjs';
import { serviceExe } from './support/exe.mjs';

const root = fileURLToPath(new URL('../target/', import.meta.url));
const exe = serviceExe();

const SUMMARY_BODY = '## 结论\n- 已总结\n\n## 还没决定的事\n- 无\n\n## 下一步\n- 继续';
const HEADINGS = ['## 结论', '## 还没决定的事', '## 下一步'];

async function poll(fn, label) {
  for (let i = 0; i < 400; i++) {
    const value = await fn();
    if (value) return value;
    await wait(25);
  }
  throw new Error('timed out waiting for ' + label);
}

// A stub provider that records the summary prompt it is given and answers with a fixed
// three-section summary. Normal replies get a short plain text. The summary answer is
// delayed a little so the busy-state check has a window while the job is in flight
// (longDelayMs is used by the hard-kill/restart test and the remove-partner abort test;
// pidPath, when given, records this stub process id while it sleeps on the summary reply).
function stubSource(capturePath, longDelayMs = 600, pidPath = null) {
  const writePid = pidPath ? `writeFileSync(${JSON.stringify(pidPath)}, String(process.pid));` : '';
  return `
import { writeFileSync } from 'node:fs';
const SUMMARY = ${JSON.stringify(SUMMARY_BODY)};
let raw = '';
for await (const chunk of process.stdin) raw += chunk;
const messages = JSON.parse(raw.slice(raw.indexOf('\\n[') + 1));
const text = messages.at(-1).content;
const isSummary = text.includes('## 还没决定的事');
let reply = '普通回复';
if (isSummary) {
  writeFileSync(${JSON.stringify(capturePath)}, text);
  ${writePid}
  await new Promise((r) => setTimeout(r, ${Number(longDelayMs)}));
  reply = SUMMARY;
}
if (process.argv.includes('exec')) {
  console.log(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: reply } }));
  console.log(JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 5, cached_input_tokens: 1, output_tokens: 3 } }));
} else {
  console.log(JSON.stringify({ result: reply, usage: { input_tokens: 5, cache_read_input_tokens: 1, output_tokens: 3 } }));
}
`;
}

// Minimal raw service client (only for the hard-kill test; startLocal has no kill).
// Starts the real service exe with --demo --dispatch, attaches the real dispatcher
// (protocol/dispatch.mjs) with a stub provider, and lets the test kill the process
// outright while a summary run is `running`.
async function startRaw(dir, stubPath, extraProviders = {}) {
  const child = spawn(exe, [dir, '--demo', '--dispatch'], {
    stdio: ['pipe', 'pipe', 'inherit'],
    windowsHide: true,
  });
  child.stdin.on('error', () => {});
  const lines = createInterface({ input: child.stdout });
  const exited = new Promise((resolve) => child.once('close', resolve));
  const secret = randomBytes(32).toString('hex');
  const firstLine = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('raw service did not start')), 15000);
    lines.once('line', (line) => {
      clearTimeout(timer);
      resolve(line);
    });
    exited.then(() => reject(new Error('raw service exited before starting')));
  });
  child.stdin.write(secret + '\n');
  const { port, protocol } = JSON.parse(await firstLine);
  assert.equal(protocol, 1);
  const host = '127.0.0.1:' + port;
  const session = await fetch('http://' + host + '/v1/session', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + secret },
    redirect: 'error',
  });
  assert.equal(session.status, 200);
  const { token } = await session.json();
  async function request(path, method = 'GET', body) {
    const res = await fetch('http://' + host + path, {
      method,
      headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      redirect: 'error',
      signal: AbortSignal.timeout(15000),
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      const error = new Error(err.code || 'HTTP ' + res.status);
      error.status = res.status;
      throw error;
    }
    return res.json();
  }
  function subscribe(after, onEvent) {
    const ws = new WebSocket('ws://' + host + '/v1/stream');
    ws.addEventListener('open', () => ws.send(JSON.stringify({ token, after })));
    ws.addEventListener('message', (e) => onEvent(JSON.parse(e.data)));
    return ws;
  }
  const { seq } = await request('/v1/health');
  let endDispatch = startDispatch(
    request,
    subscribe,
    dir,
    { codex: { path: stubPath, model: 'test' }, ...extraProviders },
    seq,
    undefined,
    exe,
  );
  return {
    request,
    async kill() {
      try { endDispatch?.(); } catch {}
      endDispatch = undefined;
      child.kill();
      await exited;
      lines.close();
    },
  };
}

async function setup(t) {
  const dir = await mkdtemp(join(root, 'summary-'));
  let client;
  t.after(async () => {
    await client?.stop();
    await rm(dir, { recursive: true, force: true, maxRetries: 5 });
  });
  const capture = join(dir, 'prompt.txt');
  const stubPath = join(dir, 'stub.mjs');
  await writeFile(stubPath, stubSource(capture));
  client = await startLocal(exe, dir, {
    demo: true,
    providers: { codex: { path: stubPath, model: 'test' } },
  });
  return { dir, capture, api: client.request };
}

function assertThreeHeadings(prompt) {
  for (const heading of HEADINGS) {
    const lines = prompt.split('\n').filter((line) => line === heading);
    assert.equal(lines.length, 1, `expected exactly one "${heading}" heading line`);
  }
  assert.equal(prompt.split('\n<讨论记录>\n').length, 2);
  assert.equal(prompt.split('\n</讨论记录>\n').length, 2);
}

test('summary e2e with stub provider: prompt headings, truncation, kinds and read state', async (t) => {
  const { api, capture } = await setup(t);

  // Demo data: one read and one unread summary, living in the home/deepseek private room.
  const list = (await api('/v1/channels')).items;
  const demoRoom = list.find((c) => c.teamId === 'home' && c.kind === 'direct' && c.partnerId === 'deepseek');
  assert.ok(demoRoom, 'demo summary room should exist');
  const demoBase = '/v1/channels/' + demoRoom.id;
  let demoPanel = await api(demoBase + '/collaboration');
  assert.equal(demoPanel.summaries.length, 2);
  assert.equal(demoPanel.summaries[0].roundId, 'demo-r2');
  assert.equal(demoPanel.summaries[0].readAt, null);
  assert.equal(demoPanel.summaries[1].roundId, 'demo-r1');
  assert.ok(demoPanel.summaries[1].readAt > 0);
  assert.equal(demoPanel.unreadSummaries, 1);

  // The team room used below starts clean.
  const room = '/v1/channels/lab';
  const labBefore = await api(room + '/collaboration');
  assert.equal(labBefore.summaries.length, 0);
  assert.equal(labBefore.unreadSummaries, 0);

  // A long discussion message (over the 2000-char single-message cap) goes through codex.
  const longText = '甲的讨论 ' + '长'.repeat(2500) + ' 结尾';
  await api(room + '/messages', 'POST', { requestId: 'disc-1', recipientIds: ['codex'], text: longText });
  await poll(async () => {
    const page = await api(room + '/messages');
    return page.items.some((m) => m.authorId === 'codex' && m.text === '普通回复');
  }, 'normal codex reply');

  const started = await api(room + '/summaries', 'POST', { requestId: 'sum-1', partnerId: 'codex' });
  assert.equal(started.kind, 'collaborationChanged');
  assert.equal(started.channelId, 'lab');
  assert.equal(started.requestId, 'sum-1');
  // While the summary job is still in flight, another one is refused.
  await assert.rejects(
    api(room + '/summaries', 'POST', { requestId: 'sum-busy', partnerId: 'codex' }),
    { status: 409, message: 'SUMMARY_BUSY' },
  );

  const panel = await poll(async () => {
    const p = await api(room + '/collaboration');
    const row = p.summaries[0];
    return row && row.version === 1 && row.messageId ? p : null;
  }, 'summary completion');
  const row = panel.summaries[0];
  assert.equal(panel.summaries.length, 1);
  assert.equal(row.body, SUMMARY_BODY);
  assert.equal(row.authorPartnerId, 'codex');
  assert.ok(row.messageId);
  assert.ok(row.createdAt > 0);
  assert.equal(row.readAt, null);
  assert.equal(row.rangeStartSeq, 0);
  assert.ok(row.rangeEndSeq >= 1);
  assert.equal(panel.unreadSummaries, 1);

  // Messages expose kind: text omits it, trigger is summary_request, reply is summary.
  const page = await api(room + '/messages');
  const trigger = page.items.find((m) => m.kind === 'summary_request');
  assert.ok(trigger);
  assert.equal(trigger.authorId, 'owner');
  assert.equal(trigger.text, '请Codex总结这一轮讨论');
  const summaryMessages = page.items.filter((m) => m.kind === 'summary');
  assert.equal(summaryMessages.length, 1);
  const reply = summaryMessages[0];
  assert.equal(reply.id, row.messageId);
  assert.equal(reply.authorId, 'codex');
  assert.equal(reply.authorName, 'Codex');
  assert.equal(reply.text, SUMMARY_BODY);
  assert.equal(page.items.find((m) => m.text === '普通回复').kind, undefined);

  // The stub received the composed prompt: three headings, fenced record, truncation.
  const prompt = await readFile(capture, 'utf8');
  assertThreeHeadings(prompt);
  assert.ok(prompt.includes('…（已截断）'));
  const longLine = prompt.split('\n').find((line) => line.includes('甲的讨论'));
  assert.ok(longLine, 'long discussion line should be in the prompt');
  assert.match(longLine, /^#\d+ You：/);
  const longBody = longLine.slice(longLine.indexOf('：') + 1);
  assert.equal([...longBody].length, 2000);
  assert.ok(longBody.endsWith('…（已截断）'));
  assert.ok(!longLine.includes('结尾'));
  assert.ok(!prompt.includes(longText));
  const replyLine = prompt.split('\n').find((line) => line.endsWith('：普通回复'));
  assert.ok(replyLine, 'codex reply should be in the prompt');
  // Trigger text and summary messages never enter the prompt.
  assert.ok(!prompt.includes(trigger.text));
  assert.ok(!prompt.includes('只能读自己的团队'));
  assert.ok(!prompt.includes('先做后端，再做画面'));

  // Replaying the same request id returns the same event and writes nothing new.
  const again = await api(room + '/summaries', 'POST', { requestId: 'sum-1', partnerId: 'codex' });
  assert.deepEqual(again, started);
  assert.equal((await api(room + '/collaboration')).summaries.length, 1);
  // Same request id with a different body -> REQUEST_ID_REUSED.
  await assert.rejects(
    api(room + '/summaries', 'POST', { requestId: 'sum-1', partnerId: 'codex', redo: true }),
    { status: 409, message: 'REQUEST_ID_REUSED' },
  );
  // Nothing new since the last summary -> NOTHING_TO_SUMMARIZE, no extra message/run.
  const beforeEmpty = (await api(room + '/messages')).items.length;
  await assert.rejects(
    api(room + '/summaries', 'POST', { requestId: 'sum-empty', partnerId: 'codex' }),
    { status: 409, message: 'NOTHING_TO_SUMMARIZE' },
  );
  assert.equal((await api(room + '/messages')).items.length, beforeEmpty);
  // Validation errors.
  await assert.rejects(
    api(room + '/summaries', 'POST', { requestId: 'sum-bad-1', partnerId: 'claude' }),
    { status: 400, message: 'INVALID' },
  );
  await assert.rejects(
    api('/v1/channels/nope/summaries', 'POST', { requestId: 'sum-bad-2', partnerId: 'codex' }),
    { status: 404, message: 'NOT_FOUND' },
  );
  await assert.rejects(
    api('/v1/channels/direct/summaries', 'POST', { requestId: 'sum-bad-3', partnerId: 'codex' }),
    { status: 400, message: 'INVALID' },
  );

  // Mark read on the new round; replaying the request id returns the same event.
  const readEvent = await api(room + '/summaries/' + row.roundId + '/read', 'POST', { requestId: 'read-1' });
  assert.equal(readEvent.kind, 'collaborationChanged');
  const readAgain = await api(room + '/summaries/' + row.roundId + '/read', 'POST', { requestId: 'read-1' });
  assert.deepEqual(readAgain, readEvent);
  let afterRead = await api(room + '/collaboration');
  assert.equal(afterRead.unreadSummaries, 0);
  assert.ok(afterRead.summaries[0].readAt > 0);
  const readAt = afterRead.summaries[0].readAt;
  // A fresh request id succeeds but does not rewrite read_at.
  await api(room + '/summaries/' + row.roundId + '/read', 'POST', { requestId: 'read-2' });
  afterRead = await api(room + '/collaboration');
  assert.equal(afterRead.summaries[0].readAt, readAt);
  // Reading the demo room's newest round marks the older unread round as well.
  await api(demoBase + '/summaries/demo-r2/read', 'POST', { requestId: 'read-demo' });
  demoPanel = await api(demoBase + '/collaboration');
  assert.equal(demoPanel.unreadSummaries, 0);
  assert.equal(demoPanel.summaries[0].readAt > 0, true);
  // The demo-r1 timestamp was already set and is left untouched.
  assert.equal(demoPanel.summaries[1].readAt, 1765000001500);
  // Unknown round id -> 404.
  await assert.rejects(
    api(room + '/summaries/no-such-round/read', 'POST', { requestId: 'read-3' }),
    { status: 404, message: 'NOT_FOUND' },
  );

  // Redo: same round id, version 2, copied range, works with nothing new to discuss.
  const redo = await api(room + '/summaries', 'POST', { requestId: 'sum-redo', partnerId: 'codex', redo: true });
  assert.equal(redo.kind, 'collaborationChanged');
  const redone = await poll(async () => {
    const p = await api(room + '/collaboration');
    const latest = p.summaries[0];
    return latest.roundId === row.roundId && latest.version === 2 && latest.readAt === null && p;
  }, 'redo completion');
  assert.equal(redone.summaries.filter((s) => s.roundId === row.roundId).length, 1);
  assert.equal(redone.summaries[0].body, SUMMARY_BODY);
  assert.equal(redone.unreadSummaries, 1);
  const redoPrompt = await readFile(capture, 'utf8');
  assertThreeHeadings(redoPrompt);
  assert.ok(redoPrompt.includes('甲的讨论'));
  const page2 = await api(room + '/messages');
  const triggers = page2.items.filter((m) => m.kind === 'summary_request');
  assert.equal(triggers.length, 2);
  assert.equal(triggers[1].text, '请Codex重新总结上一份');
  assert.equal(page2.items.filter((m) => m.kind === 'summary').length, 2);
  // Reading the newest version clears unread again.
  await api(room + '/summaries/' + row.roundId + '/read', 'POST', { requestId: 'read-4' });
  assert.equal((await api(room + '/collaboration')).unreadSummaries, 0);
});

test('summary run killed while running is recovered as interrupted and SUMMARY_BUSY is released', async (t) => {
  const dir = await mkdtemp(join(root, 'summary-kill-'));
  let restarted;
  t.after(async () => {
    await restarted?.stop();
    await rm(dir, { recursive: true, force: true, maxRetries: 5 });
  });
  const capture = join(dir, 'prompt-kill.txt');
  const slowStub = join(dir, 'slow-stub.mjs');
  await writeFile(slowStub, stubSource(capture, 8000));
  const raw = await startRaw(dir, slowStub);
  const room = '/v1/channels/lab';
  try {
    // One discussion message + normal codex reply so there is something to summarize.
    await raw.request(room + '/messages', 'POST', {
      requestId: 'disc-kill-1',
      recipientIds: ['codex'],
      text: '要被中断的讨论',
    });
    await poll(async () => {
      const page = await raw.request(room + '/messages');
      return page.items.some((m) => m.authorId === 'codex' && m.text === '普通回复');
    }, 'normal codex reply before kill');

    await raw.request(room + '/summaries', 'POST', { requestId: 'sum-kill-1', partnerId: 'codex' });
    // Wait until the dispatcher has claimed the summary job: the run is `running` in the service.
    await poll(async () => {
      const lanes = await raw.request(room + '/activities');
      const lane = lanes.find((a) => a.partnerId === 'codex');
      return lane && lane.phase === 'running' && lane.runId ? lane : null;
    }, 'summary run running before kill');
    // While the summary run is running another summary is refused with SUMMARY_BUSY.
    await assert.rejects(
      raw.request(room + '/summaries', 'POST', { requestId: 'sum-busy-2', partnerId: 'codex' }),
      { status: 409, message: 'SUMMARY_BUSY' },
    );
  } finally {
    // Hard kill the service process (no graceful shutdown, no update from the CLI stub).
    await raw.kill();
  }

  // Restart on the same profile: db open runs activity::recover, which must mark the
  // running run + its summary_job as interrupted.
  const fastStub = join(dir, 'fast-stub.mjs');
  await writeFile(fastStub, stubSource(capture, 100));
  restarted = await startLocal(exe, dir, {
    demo: true,
    providers: { codex: { path: fastStub, model: 'test' } },
  });
  const api = restarted.request;

  // The interrupted run wrote no summary message and no round_summary row.
  const panelAfter = await api(room + '/collaboration');
  assert.equal(panelAfter.summaries.length, 0);
  assert.equal(panelAfter.unreadSummaries, 0);
  const laneAfter = (await api(room + '/activities')).find((a) => a.partnerId === 'codex');
  assert.equal(laneAfter.phase, 'interrupted');

  // SUMMARY_BUSY is released: a fresh summary starts right away and completes.
  const started = await api(room + '/summaries', 'POST', { requestId: 'sum-kill-2', partnerId: 'codex' });
  assert.equal(started.kind, 'collaborationChanged');
  const done = await poll(async () => {
    const p = await api(room + '/collaboration');
    const row = p.summaries[0];
    return row && row.version === 1 && row.messageId ? p : null;
  }, 'summary completion after restart');
  assert.equal(done.summaries.length, 1);
  assert.equal(done.summaries[0].body, SUMMARY_BODY);
  assert.equal(done.unreadSummaries, 1);
  const page = await api(room + '/messages');
  assert.equal(page.items.filter((m) => m.kind === 'summary').length, 1);
  assert.equal(page.items.filter((m) => m.kind === 'summary_request').length, 2);
});

function isProcessAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

test('removing the summarizing partner aborts its running stub and releases SUMMARY_BUSY', async (t) => {
  const dir = await mkdtemp(join(root, 'summary-remove-'));
  let raw;
  t.after(async () => {
    await raw?.kill();
    await rm(dir, { recursive: true, force: true, maxRetries: 5 });
  });
  const capture = join(dir, 'prompt-remove.txt');
  const pidFile = join(dir, 'stub.pid');
  const slowStub = join(dir, 'slow-stub.mjs');
  await writeFile(slowStub, stubSource(capture, 8000, pidFile));
  raw = await startRaw(dir, slowStub);
  const room = '/v1/channels/lab';

  // One discussion message + normal codex reply so there is something to summarize.
  await raw.request(room + '/messages', 'POST', {
    requestId: 'disc-remove-1',
    recipientIds: ['codex'],
    text: '要被移除伙伴的讨论',
  });
  await poll(async () => {
    const page = await raw.request(room + '/messages');
    return page.items.some((m) => m.authorId === 'codex' && m.text === '普通回复');
  }, 'normal codex reply before removal');

  await raw.request(room + '/summaries', 'POST', { requestId: 'sum-remove-1', partnerId: 'codex' });
  const runningLane = await poll(async () => {
    const lanes = await raw.request(room + '/activities');
    const lane = lanes.find((a) => a.partnerId === 'codex');
    return lane && lane.phase === 'running' && lane.runId ? lane : null;
  }, 'summary run running before removal');
  // The slow stub is now sleeping inside the summary prompt; it recorded its pid.
  const pid = await poll(async () => {
    try {
      const value = Number((await readFile(pidFile, 'utf8')).trim());
      return value > 0 ? value : null;
    } catch {
      return null;
    }
  }, 'slow stub pid file');
  assert.equal(isProcessAlive(pid), true);

  // Remove codex from lab (claude stays so the member list is not empty).
  const removedAt = Date.now();
  await raw.request('/v1/teams/lab', 'PATCH', { requestId: 'team-remove-codex', memberIds: ['claude'] });

  // dispatch.mjs hears activity.phase === 'interrupted' (same notification path as
  // POST /v1/runs/{id}/interrupt) and aborts the CLI; the job-runner takes the whole
  // process tree down, so the stub must disappear within a few seconds.
  await poll(async () => !isProcessAlive(pid), 'stub process to die after partner removal');
  const died = Date.now() - removedAt;
  assert.ok(died < 5000, `stub process should die within a few seconds, took ${died}ms`);

  // The run row and summary job ended as failed with a clear reason, and the last
  // activity snapshot for codex is the interrupt-like notification (phase=interrupted
  // with the same run id, busy_since cleared) that made dispatch.mjs abort the CLI.
  // The HTTP activities view no longer lists codex because it is no longer in the team.
  const db = new DatabaseSync(join(dir, 'tellurion.sqlite'));
  try {
    const run = db.prepare('SELECT status FROM run WHERE id=?').get(runningLane.runId);
    assert.equal(run.status, 'failed');
    const job = db.prepare('SELECT outcome, failure_reason FROM summary_job WHERE run_id=?').get(runningLane.runId);
    assert.equal(job.outcome, 'failed');
    assert.equal(job.failure_reason, 'partner_removed_from_team');
    const ev = db.prepare("SELECT seq FROM event WHERE channel_id='lab' AND partner_id='codex' AND kind='activityChanged' ORDER BY seq DESC LIMIT 1").get();
    const snap = JSON.parse(db.prepare('SELECT body FROM activity_snapshot WHERE seq=?').get(ev.seq).body);
    assert.equal(snap.phase, 'interrupted');
    assert.equal(snap.steps.at(-1), 'interrupted.removed');
    assert.equal(snap.runId, runningLane.runId);
    assert.equal(snap.busySince, null);
    assert.equal(snap.queued, 0);
  } finally {
    db.close();
  }
  const panel = await raw.request(room + '/collaboration');
  assert.equal(panel.summaries.length, 0);
  assert.equal(panel.unreadSummaries, 0);
  const page = await raw.request(room + '/messages');
  assert.equal(page.items.filter((m) => m.kind === 'summary').length, 0);
  assert.equal(page.items.filter((m) => m.kind === 'summary_request').length, 1);

  // SUMMARY_BUSY is released: adding codex back lets a fresh summary start right away.
  await raw.request('/v1/teams/lab', 'PATCH', { requestId: 'team-add-codex', memberIds: ['claude', 'codex'] });
  const started = await raw.request(room + '/summaries', 'POST', { requestId: 'sum-remove-2', partnerId: 'codex' });
  assert.equal(started.kind, 'collaborationChanged');
  assert.equal(started.channelId, 'lab');
  assert.equal(started.requestId, 'sum-remove-2');
});
