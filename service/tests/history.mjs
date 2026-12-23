// S1 历史与事件测试：只新建这个档，使用当前测试执行档起独立 demo。
// 运行（仓库根）：node --test service/tests/history.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { dirname, join, resolve } from 'node:path';
import { startLocal } from '../../protocol/local.mjs';
import { serviceExe } from './support/exe.mjs';

const target = fileURLToPath(new URL('../target/', import.meta.url));
const bin = serviceExe();

async function sandbox() {
  const dir = await mkdtemp(join(target, 'history-测试-'));
  const cleanup = async () => {
    if (dirname(dir) === resolve(target)) {
      await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  };
  return { dir, cleanup };
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function waitFor(check, timeoutMs, message) {
  const started = Date.now();
  return new Promise((resolve, reject) => {
    const tick = () => {
      if (check()) return resolve();
      if (Date.now() - started > timeoutMs) return reject(Error(message));
      setTimeout(tick, 5);
    };
    tick();
  });
}

function collectStream(client, after, count, timeoutMs = 8000) {
  return new Promise((resolve, reject) => {
    const rows = [];
    let done = false;
    const finish = (fn, value) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      fn(value);
    };
    const ws = client.subscribe(after, event => {
      rows.push(event);
      if (rows.length === count) {
        finish(resolve, rows);
        ws.close();
      }
    });
    const timer = setTimeout(() => {
      finish(reject, Error(`stream timed out after=${after}: ${rows.length}/${count} events`));
      ws.close();
    }, timeoutMs);
    ws.addEventListener('close', e => finish(reject, Error(`stream closed ${e.code} after=${after}: ${rows.length}/${count}`)));
    ws.addEventListener('error', () => finish(reject, Error(`stream failed after=${after}`)));
  });
}

// 1) 三频道交错写入、往回分页、新讯息不渗入旧页、相同 request id 并发重送只产生一个事件。
test('interleaved channels paginate backwards without gaps, duplicates or cross-channel messages', { timeout: 240000 }, async t => {
  const { dir, cleanup } = await sandbox();
  let client;
  t.after(async () => {
    try {
      await client?.stop();
    } finally {
      await cleanup();
    }
  });
  client = await startLocal(bin, dir, { demo: true });
  const api = client.request;

  const channels = ['general', 'lab', 'direct'];
  const COUNT = 203;
  const textOf = (channel, i) => `频道 ${channel} 🌊 第 ${i} 条\n第二行 · ${channel} · ${i}`;

  for (let i = 0; i < COUNT; i++) {
    for (const channel of channels) {
      const event = await api(`/v1/channels/${channel}/messages`, 'POST', {
        text: textOf(channel, i),
        requestId: `interleave-${channel}-${i}`,
      });
      assert.equal(event.kind, 'messageCreated', `write ${channel} #${i}`);
      assert.equal(event.message.text, textOf(channel, i));
      assert.equal(event.message.channelId, channel);
    }
  }

  // 只准往回翻：不认 after 之类的向前参数。
  await assert.rejects(
    api('/v1/channels/general/messages?after=0'),
    e => e.status === 400 && e.message === 'INVALID',
    'forward cursor must be rejected',
  );

  // 逐页校验：每页 items.length 必须正好是 min(limit, 剩余条数)；
  // 还有余量时 nextBefore 必须是该页最早的 channelSeq，最后一页必须是 null。
  async function paginateStrict(channel, limit, expectedText, where, firstPage) {
    const total = expectedText.length;
    let page = firstPage ?? await api(`/v1/channels/${channel}/messages?limit=${limit}`);
    let remaining = total;
    let pageNo = 0;
    let all = [];
    while (true) {
      pageNo++;
      assert.ok(pageNo < 1000, `${where}: pagination loop guard`);
      const want = Math.min(limit, remaining);
      assert.equal(page.items.length, want, `${where} page ${pageNo}: items.length (remaining ${remaining}, limit ${limit})`);
      assert.ok(page.items.every(m => m.channelId === channel), `${where} page ${pageNo}: cross-channel message`);
      assert.ok(
        page.items.every((m, i) => i === 0 || m.channelSeq > page.items[i - 1].channelSeq),
        `${where} page ${pageNo}: channelSeq must be strictly ascending`,
      );
      all = page.items.concat(all);
      remaining -= page.items.length;
      if (remaining > 0) {
        assert.equal(
          page.nextBefore,
          page.items[0].channelSeq,
          `${where} page ${pageNo}: nextBefore must equal this page's earliest channelSeq`,
        );
        assert.equal(typeof page.nextBefore, 'number', `${where} page ${pageNo}: nextBefore type`);
        page = await api(`/v1/channels/${channel}/messages?limit=${limit}&before=${page.nextBefore}`);
      } else {
        assert.equal(page.nextBefore, null, `${where} last page ${pageNo}: nextBefore must be null`);
        break;
      }
    }
    assert.equal(pageNo, Math.ceil(total / limit), `${where}: page count`);
    assert.equal(all.length, total, `${where}: count`);
    assert.equal(new Set(all.map(m => m.id)).size, total, `${where}: duplicate ids`);
    assert.equal(new Set(all.map(m => m.channelSeq)).size, total, `${where}: duplicate channelSeq`);
    assert.deepEqual(all.map(m => m.text), expectedText, `${where}: text order`);
    assert.equal(new Set(all.map(m => m.requestId)).size, total, `${where}: requestId leaked`);
    return all;
  }

  for (const channel of channels) {
    const expectedText = Array.from({ length: COUNT }, (_, i) => textOf(channel, i));
    for (const limit of [1, 7, 50, 100]) {
      await paginateStrict(channel, limit, expectedText, `${channel} limit=${limit}`);
    }
  }

  // 翻完第一屏后插入一笔新讯息：旧页（含已拿到的第一屏）都不能出现它，原 203 条的完整顺序仍要逐页核对。
  const head = await api('/v1/channels/general/messages?limit=20');
  const fresh = '第一屏之后才写的新讯息 📌\n不可以在旧页出现';
  const added = await api('/v1/channels/general/messages', 'POST', { text: fresh, requestId: 'after-head' });
  assert.equal(added.message.text, fresh);
  const generalExpected = Array.from({ length: COUNT }, (_, i) => textOf('general', i));
  const old = await paginateStrict('general', 20, generalExpected, 'general after-head limit=20', head);
  assert.equal(old.length, COUNT, 'old pages keep exactly the pre-existing count');
  assert.ok(!old.some(m => m.text === fresh), 'new message leaked into older pages');
  const newHead = await api('/v1/channels/general/messages?limit=20');
  assert.equal(newHead.items.at(-1).text, fresh, 'newest page sees the new message');

  // 相同 request id 并发重送只产生一个事件。
  const seqBefore = (await api('/v1/health')).seq;
  const body = { text: '并发重送只算一次 🔁', requestId: 'concurrent-resend-1' };
  const replies = await Promise.all(Array.from({ length: 6 }, () => api('/v1/channels/general/messages', 'POST', body)));
  for (const r of replies) assert.deepEqual(r, replies[0], 'concurrent resend must return the same event');
  assert.equal((await api('/v1/health')).seq, seqBefore + 1, 'concurrent resend must append exactly one event');
  const added_events = await api(`/v1/events?after=${seqBefore}&limit=64`);
  assert.equal(added_events.items.length, 1, 'only one event after concurrent resend');
  assert.equal(added_events.items[0].kind, 'messageCreated');
  assert.equal(added_events.items[0].id, replies[0].id);
  const stored = await api('/v1/channels/general/messages?limit=7');
  assert.equal(stored.items.filter(m => m.requestId === 'concurrent-resend-1').length, 1, 'only one stored message');
});

// 2) 草稿版本冲突、送出清草稿的三种情形、空草稿反复保存 revision 仍每次 +1。
test('draft revision conflicts and the exact text+revision rule for clearing on send', { timeout: 30000 }, async t => {
  const { dir, cleanup } = await sandbox();
  let client;
  t.after(async () => {
    try {
      await client?.stop();
    } finally {
      await cleanup();
    }
  });
  client = await startLocal(bin, dir, { demo: true });
  const api = client.request;
  const draftPath = '/v1/channels/general/draft';
  const messagesPath = '/v1/channels/general/messages';

  // 两个客户端同时对同一草稿用同一个 expectedRevision 改：恰一个成功、另一个 REVISION_CONFLICT。
  const race = await Promise.allSettled([
    api(draftPath, 'PUT', { requestId: 'race-a', text: '甲 🅰️', expectedRevision: 0 }),
    api(draftPath, 'PUT', { requestId: 'race-b', text: '乙 🅱️', expectedRevision: 0 }),
  ]);
  const won = race.filter(r => r.status === 'fulfilled');
  const lost = race.filter(r => r.status === 'rejected');
  assert.equal(won.length, 1, 'exactly one draft writer wins');
  assert.equal(lost.length, 1, 'exactly one draft writer conflicts');
  assert.equal(lost[0].reason.message, 'REVISION_CONFLICT');
  assert.equal(lost[0].reason.status, 409);
  assert.equal(won[0].value.kind, 'draftChanged');
  assert.equal(won[0].value.version, 1);
  const winnerText = won[0].value.requestId === 'race-a' ? '甲 🅰️' : '乙 🅱️';
  let draft = await api(draftPath);
  assert.equal(draft.revision, 1);
  assert.equal(draft.text, winnerText);

  // 情形一：版本对，但送出的文字与草稿不同 → 草稿不清。
  const revA = draft.revision;
  const sentDifferent = await api(messagesPath, 'POST', {
    text: '跟草稿不一样的文字 ✍️',
    draftRevision: revA,
    requestId: 'send-different-text',
  });
  assert.equal(sentDifferent.message.text, '跟草稿不一样的文字 ✍️');
  draft = await api(draftPath);
  assert.equal(draft.revision, revA, 'mismatched text must not touch the draft');
  assert.equal(draft.text, winnerText);

  // 情形二：文字同，但版本旧 → 草稿不清（即使旧版本对应的文字曾经一样）。
  const resaved = await api(draftPath, 'PUT', { requestId: 'same-text-newer', text: winnerText, expectedRevision: revA });
  assert.equal(resaved.version, revA + 1, 'saving same text still bumps revision');
  const newerRev = resaved.version;
  const sentOldRev = await api(messagesPath, 'POST', {
    text: winnerText,
    draftRevision: revA,
    requestId: 'send-old-revision',
  });
  assert.equal(sentOldRev.kind, 'messageCreated');
  draft = await api(draftPath);
  assert.equal(draft.revision, newerRev, 'old revision must not clear the draft');
  assert.equal(draft.text, winnerText);

  // 情形三：版本与文字都对 → 草稿清空，并多一个 draftChanged 事件。
  const seqBeforeClear = (await api('/v1/health')).seq;
  const sentExact = await api(messagesPath, 'POST', {
    text: winnerText,
    draftRevision: newerRev,
    requestId: 'send-exact',
  });
  assert.equal(sentExact.kind, 'messageCreated');
  draft = await api(draftPath);
  assert.equal(draft.text, '', 'draft cleared');
  assert.equal(draft.revision, newerRev + 1, 'clearing bumps revision');
  assert.equal((await api('/v1/health')).seq, seqBeforeClear + 2, 'send with clear appends message + draftChanged');
  const clearEvents = await api(`/v1/events?after=${seqBeforeClear}&limit=64`);
  assert.deepEqual(clearEvents.items.map(e => e.kind), ['messageCreated', 'draftChanged']);

  // 空草稿对空字串反复保存：revision 仍每次 +1。
  draft = await api(draftPath);
  assert.equal(draft.text, '');
  const rev0 = draft.revision;
  const firstEmpty = await api(draftPath, 'PUT', { requestId: 'empty-1', text: '', expectedRevision: rev0 });
  assert.equal(firstEmpty.version, rev0 + 1);
  const secondEmpty = await api(draftPath, 'PUT', { requestId: 'empty-2', text: '', expectedRevision: rev0 + 1 });
  assert.equal(secondEmpty.version, rev0 + 2);
  draft = await api(draftPath);
  assert.equal(draft.text, '');
  assert.equal(draft.revision, rev0 + 2);
});

// 3) 同一位伙伴在两个团队各自改两次 override；清单一栏、另一栏显式送原值；默认值/另团队不动；重启后还在；非成员 404。
test('team overrides stay isolated per team, keep partner defaults and survive restart', { timeout: 30000 }, async t => {
  const { dir, cleanup } = await sandbox();
  let client;
  t.after(async () => {
    try {
      await client?.stop();
    } finally {
      await cleanup();
    }
  });
  client = await startLocal(bin, dir, { demo: true });
  let api = client.request;

  const home = '/v1/teams/home/overrides/codex';
  const lab = '/v1/teams/lab/overrides/codex';
  const partnersBefore = (await api('/v1/partners')).items;
  const homeOther = await api('/v1/teams/home/overrides/claude');
  assert.deepEqual(homeOther, { teamId: 'home', partnerId: 'claude', model: null, effort: null, revision: 0 });

  let draftHome = await api(home);
  assert.deepEqual(draftHome, { teamId: 'home', partnerId: 'codex', model: null, effort: null, revision: 0 });
  let labState = await api(lab);
  assert.deepEqual(labState, { teamId: 'lab', partnerId: 'codex', model: null, effort: null, revision: 0 });

  // home/codex 第一次：两栏都设值。
  const h1 = await api(home, 'PUT', { requestId: 'home-codex-1', model: 'gpt-5', effort: 'high', expectedRevision: 0 });
  assert.equal(h1.kind, 'overrideChanged');
  assert.equal(h1.version, 1);
  assert.deepEqual(await api(home), { teamId: 'home', partnerId: 'codex', model: 'gpt-5', effort: 'high', revision: 1 });
  assert.deepEqual(await api(lab), labState, 'lab must not change with home');

  // home/codex 第二次：清掉 model，effort 显式送原值。
  const h2 = await api(home, 'PUT', { requestId: 'home-codex-2', model: null, effort: 'high', expectedRevision: 1 });
  assert.equal(h2.version, 2);
  assert.deepEqual(await api(home), { teamId: 'home', partnerId: 'codex', model: null, effort: 'high', revision: 2 }, 'clear single field, keep explicit original value');

  // lab/codex 第一次：设值。
  const l1 = await api(lab, 'PUT', { requestId: 'lab-codex-1', model: 'lab-model', effort: 'low', expectedRevision: 0 });
  assert.equal(l1.version, 1);
  assert.deepEqual(await api(home), { teamId: 'home', partnerId: 'codex', model: null, effort: 'high', revision: 2 }, 'home must not change with lab');

  // lab/codex 第二次：清掉 effort，model 显式送原值。
  const l2 = await api(lab, 'PUT', { requestId: 'lab-codex-2', model: 'lab-model', effort: null, expectedRevision: 1 });
  assert.equal(l2.version, 2);
  assert.deepEqual(await api(lab), { teamId: 'lab', partnerId: 'codex', model: 'lab-model', effort: null, revision: 2 }, 'clear effort, keep explicit model');
  assert.deepEqual(await api(home), { teamId: 'home', partnerId: 'codex', model: null, effort: 'high', revision: 2 });

  // 伙伴默认值没变，同团队另一位伙伴也没变。
  assert.deepEqual((await api('/v1/partners')).items, partnersBefore, 'partner defaults must not change');
  assert.deepEqual(await api('/v1/teams/home/overrides/claude'), homeOther, 'other partner in same team untouched');

  // 非成员（lab 里没有 gemini）回 404。
  await assert.rejects(api('/v1/teams/lab/overrides/gemini'), e => e.status === 404, 'non-member GET must be 404');
  await assert.rejects(
    api('/v1/teams/lab/overrides/gemini', 'PUT', { requestId: 'lab-gemini-1', model: 'x', effort: null, expectedRevision: 0 }),
    e => e.status === 404,
    'non-member PUT must be 404',
  );

  // 重启后 override 与默认值都还在。
  const homeBeforeRestart = await api(home);
  const labBeforeRestart = await api(lab);
  await client.stop();
  client = await startLocal(bin, dir);
  api = client.request;
  assert.deepEqual(await api(home), homeBeforeRestart, 'home override survives restart');
  assert.deepEqual(await api(lab), labBeforeRestart, 'lab override survives restart');
  assert.equal((await api(home)).effort, 'high');
  assert.equal((await api(lab)).model, 'lab-model');
  assert.deepEqual((await api('/v1/partners')).items, partnersBefore, 'partner defaults survive restart');
});

// 4) 每个断点用 HTTP（limit=1、64）与 WebSocket 补进度，比对事件 ID 与 seq 顺序；游标等于水位时先等、加一笔后立刻收到。
test('event catch-up matches over HTTP and WebSocket at each breakpoint and stays live at the watermark', { timeout: 120000 }, async t => {
  const { dir, cleanup } = await sandbox();
  let client;
  t.after(async () => {
    try {
      await client?.stop();
    } finally {
      await cleanup();
    }
  });
  client = await startLocal(bin, dir, { demo: true });
  const api = client.request;

  const write = (i, channel) => api(`/v1/channels/${channel}/messages`, 'POST', {
    text: `事件补进度 ${channel} #${i}\n表情 🧭`,
    requestId: `events-${channel}-${i}`,
  });

  // 逐页校验：每页 items.length 必须正好是 min(limit, 剩余笔数)，seq 从 cursor+1 连续递增。
  async function backlog(after, limit, watermark, label) {
    const rows = [];
    let cursor = after;
    let pageNo = 0;
    while (cursor < watermark) {
      if (++pageNo > 5000) throw Error(`${label}: backlog loop guard after=${after} limit=${limit}`);
      const remaining = watermark - cursor;
      const page = await api(`/v1/events?after=${cursor}&limit=${limit}`);
      const want = Math.min(limit, remaining);
      assert.equal(
        page.items.length,
        want,
        `${label} page ${pageNo}: items.length (remaining ${remaining}, limit ${limit})`,
      );
      page.items.forEach((e, i) => {
        assert.equal(e.seq, cursor + 1 + i, `${label} page ${pageNo}: seq at index ${i}`);
      });
      rows.push(...page.items);
      cursor = page.items.at(-1).seq;
    }
    assert.equal(pageNo, Math.ceil((watermark - after) / limit), `${label}: page count`);
    return rows;
  }

  function checkOrder(rows, from, to, label) {
    assert.equal(rows.length, to - from, `${label}: expected ${to - from} events`);
    rows.forEach((e, i) => {
      assert.equal(e.seq, from + 1 + i, `${label}: seq at index ${i}`);
      assert.equal(typeof e.id, 'string', `${label}: event id type`);
      assert.ok(e.id.length > 0, `${label}: event id empty`);
    });
    assert.equal(new Set(rows.map(e => e.id)).size, rows.length, `${label}: duplicate event ids`);
  }

  // 断点一
  for (let i = 0; i < 12; i++) await write(i, 'general');
  const wm1 = (await api('/v1/health')).seq;
  assert.equal(wm1, 12, 'one message equals one event without draft');

  // 断点二（超过 64 笔，逼出 limit=64 的第二页）
  for (let i = 12; i < 72; i++) await write(i, i % 2 ? 'lab' : 'general');
  const draftText = '事件流草稿内容 📝\n第二行';
  const saved = await api('/v1/channels/general/draft', 'PUT', { requestId: 'events-draft-1', text: draftText, expectedRevision: 0 });
  assert.equal(saved.kind, 'draftChanged');
  const sentDraft = await api('/v1/channels/general/messages', 'POST', {
    text: draftText,
    draftRevision: saved.version,
    requestId: 'events-draft-send',
  });
  assert.equal(sentDraft.kind, 'messageCreated');
  const ov = await api('/v1/teams/home/overrides/codex', 'PUT', { requestId: 'events-override-1', model: 'm-1', effort: 'high', expectedRevision: 0 });
  assert.equal(ov.kind, 'overrideChanged');
  const wm2 = (await api('/v1/health')).seq;
  assert.equal(wm2, wm1 + 60 + 1 + 2 + 1, 'breakpoint two event count');
  assert.ok(wm2 > 64, 'need more than one 64-event page, got ' + wm2);

  // 断点三（最终水位）
  for (let i = 72; i < 88; i++) await write(i, i % 2 ? 'general' : 'lab');
  await api('/v1/channels/lab/draft', 'PUT', { requestId: 'events-draft-lab', text: 'lab 草稿 🧪', expectedRevision: 0 });
  await api('/v1/teams/lab/overrides/codex', 'PUT', { requestId: 'events-override-lab', model: 'm-lab', effort: 'low', expectedRevision: 0 });
  const wm3 = (await api('/v1/health')).seq;
  assert.equal(wm3, wm2 + 16 + 1 + 1, 'breakpoint three event count');

  for (const from of [0, wm1, wm2]) {
    const byOne = await backlog(from, 1, wm3, `HTTP limit=1 after=${from}`);
    checkOrder(byOne, from, wm3, `HTTP limit=1 after=${from}`);
    const byBatch = await backlog(from, 64, wm3, `HTTP limit=64 after=${from}`);
    checkOrder(byBatch, from, wm3, `HTTP limit=64 after=${from}`);
    assert.deepEqual(byBatch, byOne, `HTTP limit=64 must equal limit=1 after=${from}`);
    const streamed = await collectStream(client, from, wm3 - from);
    checkOrder(streamed, from, wm3, `WebSocket after=${from}`);
    assert.deepEqual(streamed, byOne, `WebSocket replay must equal HTTP after=${from}`);
  }

  // 游标等于当前水位：没有旧事件可补。
  assert.equal((await api(`/v1/events?after=${wm3}`)).items.length, 0, 'watermark has no backlog');

  // 游标等于当前水位：先等（不能收到旧事件），加一笔后立刻收到。
  const live = [];
  const ws = client.subscribe(wm3, e => live.push(e));
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(Error('live stream did not open')), 5000);
    ws.addEventListener('open', () => { clearTimeout(timer); resolve(); }, { once: true });
    ws.addEventListener('error', () => { clearTimeout(timer); reject(Error('live stream failed')); }, { once: true });
  });
  await sleep(400);
  assert.equal(live.length, 0, 'cursor equal to watermark must wait, not replay old events');

  const started = Date.now();
  const arrived = waitFor(() => live.length > 0, 3000, 'live event not delivered within 3s');
  const sent = await api('/v1/channels/general/messages', 'POST', {
    text: '游标等于水位后新增的一笔 🌊',
    requestId: 'events-live-1',
  });
  await arrived;
  const latency = Date.now() - started;
  ws.close();
  assert.equal(live.length, 1, 'exactly one live event');
  assert.equal(live[0].seq, wm3 + 1, 'live event is the next seq');
  assert.equal(live[0].id, sent.id, 'live event id matches the send response');
  assert.equal(live[0].kind, 'messageCreated');
  assert.equal(live[0].message.text, '游标等于水位后新增的一笔 🌊');
  assert.deepEqual(live[0], sent, 'live payload equals the HTTP send response');
  assert.equal((await api('/v1/health')).seq, wm3 + 1, 'watermark advances by one');
  assert.ok(latency < 2000, `live delivery took ${latency}ms`);
});
