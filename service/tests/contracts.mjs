// S2 协议边界测试：只新建这个档，测试环境与 S1 相同（独立 demo、service/target 下唯一资料夹、结束清理）。
// 运行（仓库根）：node --test service/tests/contracts.mjs
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { dirname, join, resolve } from 'node:path';
import { startLocal } from '../../protocol/local.mjs';
import { serviceExe } from './support/exe.mjs';

const target = fileURLToPath(new URL('../target/', import.meta.url));
const bin = serviceExe();

async function sandbox() {
  const dir = await mkdtemp(join(target, 'contracts-测试-'));
  const cleanup = async () => {
    if (dirname(dir) === resolve(target)) {
      await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  };
  return { dir, cleanup };
}

// 透过 local.mjs 的 fetch 抓下每个非 2xx 的原始响应，用来确认错误回应只有 code、不回显正文。
const realFetch = globalThis.fetch;
let lastFailure = null;
globalThis.fetch = async (input, init) => {
  const res = await realFetch(input, init);
  if (!res.ok) {
    lastFailure = { status: res.status, body: await res.clone().text() };
  }
  return res;
};
// 整个档案跑完一定要把 fetch 还原，并把抓到的错误回应清掉。
after(() => {
  globalThis.fetch = realFetch;
  lastFailure = null;
});

/**
 * 断言一个请求被拒绝：状态、错误码、原始回应只有 {"code": ...}、不回显 marker、水位不变。
 */
async function expectError(api, promise, { status, code, noEcho, seqBefore }, label) {
  lastFailure = null;
  let error = null;
  try {
    await promise;
  } catch (e) {
    error = e;
  }
  assert.ok(error, `${label}: 应该被拒绝`);
  assert.equal(error.status, status, `${label}: HTTP 状态`);
  assert.equal(error.message, code, `${label}: 错误码`);
  assert.ok(lastFailure, `${label}: 应抓到原始错误回应`);
  assert.equal(lastFailure.status, status, `${label}: 原始状态`);
  assert.deepEqual(JSON.parse(lastFailure.body), { code }, `${label}: 原始错误回应只能有 code`);
  if (noEcho !== undefined) {
    assert.ok(!lastFailure.body.includes(noEcho), `${label}: 错误回应回显了正文`);
    assert.ok(!error.message.includes(noEcho), `${label}: 错误讯息回显了正文`);
  }
  const seqAfter = (await api('/v1/health')).seq;
  assert.equal(seqAfter, seqBefore, `${label}: 被拒绝时水位不能动`);
}

/** 写入成功的结果必须与同 seq 的事件完全等值。 */
async function writeEvent(api, path, method, body) {
  const reply = await api(path, method, body);
  assert.equal(typeof reply.seq, 'number', 'event seq');
  const page = await api(`/v1/events?after=${reply.seq - 1}&limit=1`);
  assert.equal(page.items.length, 1, `event seq ${reply.seq} should be readable`);
  assert.equal(page.items[0].seq, reply.seq);
  assert.deepEqual(reply, page.items[0], `写入结果必须与 seq ${reply.seq} 的事件等值`);
  return reply;
}

async function healthSeq(api) {
  return (await api('/v1/health')).seq;
}

// A. requestId 边界与复用规则。
test('requestId boundaries and reuse rules', { timeout: 60000 }, async t => {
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
  const sendPath = '/v1/channels/general/messages';

  await t.test('不合法的 requestId 回 400 INVALID 且不回显正文', async () => {
    const rows = [
      ['空串', ''],
      ['129 字节', 'a'.repeat(129)],
      ['含空格', 'bad key'],
      ['含斜线', 'bad/key'],
      ['含点号', 'bad.key'],
      ['非 ASCII', '编号一'],
    ];
    for (const [label, key] of rows) {
      const marker = `ECHO-${label}-不要回显`;
      const seqBefore = await healthSeq(api);
      await expectError(
        api,
        api(sendPath, 'POST', { requestId: key, text: `${marker} 正文` }),
        { status: 400, code: 'INVALID', noEcho: marker, seqBefore },
        `requestId ${label}`,
      );
    }
  });

  await t.test('S391 凭原编号只读核对本频道的桌面消息，不触发第二次派工', async () => {
    const key = 'check-original-391';
    const lookup = sendPath + '/by-request/' + key;
    assert.equal(await api(lookup), null);
    const sent = await api(sendPath, 'POST', { requestId: key, text: '核对回执' });
    const seq = await healthSeq(api);
    assert.deepEqual(await api(lookup), sent);
    assert.equal(await api('/v1/channels/lab/messages/by-request/' + key), null);
    assert.equal(await api(lookup + '-other'), null);
    assert.equal(await healthSeq(api), seq);
  });

  await t.test('合法字符与长度 1 / 128 字节成功', async () => {
    const rows = [
      ['1 字节', 'a'],
      ['合法字符集 A-Za-z0-9_-', 'AZaz09_-'],
      ['128 字节', 'a'.repeat(128)],
    ];
    for (const [label, key] of rows) {
      const reply = await writeEvent(api, sendPath, 'POST', { requestId: key, text: `合法 requestId：${label}` });
      assert.equal(reply.kind, 'messageCreated');
      assert.equal(reply.requestId, key);
    }
  });

  await t.test('同一编号同频道同参数重试回原事件', async () => {
    const body = { requestId: 'retry-same-1', text: '重试回原事件 ♻️' };
    const first = await writeEvent(api, sendPath, 'POST', body);
    const seqBefore = await healthSeq(api);
    const again = await api(sendPath, 'POST', body);
    assert.deepEqual(again, first, '同参数重试必须回原事件');
    assert.equal(await healthSeq(api), seqBefore, '重试不能新增事件');
  });

  await t.test('不同频道复用编号回 REQUEST_ID_REUSED（正文完全相同）', async () => {
    const body = { requestId: 'reuse-cross-channel', text: '先在 general 用这个编号' };
    await writeEvent(api, sendPath, 'POST', body);
    const seqBefore = await healthSeq(api);
    await expectError(
      api,
      api('/v1/channels/lab/messages', 'POST', { ...body }),
      { status: 409, code: 'REQUEST_ID_REUSED', noEcho: body.text, seqBefore },
      '不同频道同编号同正文',
    );
  });

  await t.test('同频道同编号只改正文回 REQUEST_ID_REUSED', async () => {
    const body = { requestId: 'reuse-same-channel-new-text', text: '第一次用这个编号送的正文' };
    await writeEvent(api, sendPath, 'POST', body);
    const seqBefore = await healthSeq(api);
    const changed = '同编号但正文换成这一句';
    await expectError(
      api,
      api(sendPath, 'POST', { requestId: body.requestId, text: changed }),
      { status: 409, code: 'REQUEST_ID_REUSED', noEcho: changed, seqBefore },
      '同频道同编号只改正文',
    );
  });

  await t.test('不同操作复用编号回 REQUEST_ID_REUSED', async () => {
    const key = 'reuse-cross-op';
    await writeEvent(api, sendPath, 'POST', { requestId: key, text: '先用编号送讯息' });
    let seqBefore = await healthSeq(api);
    await expectError(
      api,
      api('/v1/channels/general/draft', 'PUT', { requestId: key, text: '草稿复用编号', expectedRevision: 0 }),
      { status: 409, code: 'REQUEST_ID_REUSED', noEcho: '草稿复用编号', seqBefore },
      'send → draft 复用编号',
    );
    seqBefore = await healthSeq(api);
    await expectError(
      api,
      api('/v1/teams/home/overrides/codex', 'PUT', { requestId: key, model: 'gpt-5', effort: null, expectedRevision: 0 }),
      { status: 409, code: 'REQUEST_ID_REUSED', seqBefore },
      'send → override 复用编号',
    );
    const draftKey = 'reuse-draft-op';
    await writeEvent(api, '/v1/channels/lab/draft', 'PUT', { requestId: draftKey, text: 'lab 草稿', expectedRevision: 0 });
    seqBefore = await healthSeq(api);
    await expectError(
      api,
      api('/v1/channels/lab/messages', 'POST', { requestId: draftKey, text: 'draft 编号拿去送讯息' }),
      { status: 409, code: 'REQUEST_ID_REUSED', seqBefore },
      'draft → send 复用编号',
    );
  });

  await t.test('重启后以原参数重试回原事件', async () => {
    const body = { requestId: 'restart-replay-1', text: '重启后重试仍回原事件 🔁' };
    const first = await writeEvent(api, sendPath, 'POST', body);
    const seqBefore = await healthSeq(api);
    await client.stop();
    client = await startLocal(bin, dir);
    api = client.request;
    const again = await api(sendPath, 'POST', body);
    assert.deepEqual(again, first, '重启后同参数重试必须回原事件');
    assert.equal(await healthSeq(api), seqBefore, '重启后重试不能新增事件');
  });
});

// B. 消息正文与 JSON 大小边界。
test('message payload validation and size limits', { timeout: 60000 }, async t => {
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
  const sendPath = '/v1/channels/general/messages';

  await t.test('纯空白消息被拒绝', async () => {
    for (const [key, label, text] of [
      ['blank-space-newline', '空格与换行', '   \n\t  '],
      ['blank-fullwidth', '全角空白', '\u3000\u3000'],
    ]) {
      const seqBefore = await healthSeq(api);
      await expectError(
        api,
        api(sendPath, 'POST', { requestId: key, text }),
        { status: 400, code: 'INVALID', seqBefore },
        `纯空白消息（${label}）`,
      );
    }
  });

  await t.test('未知作者字段被拒绝', async () => {
    const marker = '作者字段回显检查-AUTHOR';
    const seqBefore = await healthSeq(api);
    await expectError(
      api,
      api(sendPath, 'POST', { requestId: 'unknown-author', text: marker, authorId: 'someone-else' }),
      { status: 400, code: 'INVALID', noEcho: marker, seqBefore },
      '未知作者字段',
    );
  });

  await t.test('缺 text 被拒绝', async () => {
    const seqBefore = await healthSeq(api);
    await expectError(
      api,
      api(sendPath, 'POST', { requestId: 'missing-text' }),
      { status: 400, code: 'INVALID', seqBefore },
      '缺 text',
    );
  });

  await t.test('UTF-8 正好 65536 字节成功（含多字节字符）', async () => {
    // '中' 是 3 字节 × 21844 = 65532，加 4 字节的 🌊 正好 65536 字节；字符数（UTF-16 码元）只有 21846，区分按字节与按字符计数。
    const text = '中'.repeat(21844) + '🌊';
    assert.equal(Buffer.byteLength(text, 'utf8'), 65536);
    assert.equal(text.length, 21846, 'JS 字符数（UTF-16 码元）明显少于字节数，区分按字符与按字节计数');
    const reply = await writeEvent(api, sendPath, 'POST', { requestId: 'max-text-ok', text });
    assert.equal(reply.kind, 'messageCreated');
    assert.equal(Buffer.byteLength(reply.message.text, 'utf8'), 65536, '回读的正文必须仍是 65536 UTF-8 字节');
    assert.equal(reply.message.text, text, '回读的正文必须与原文完全一致');
  });

  await t.test('UTF-8 多一字节（65537）被拒绝（含多字节字符）', async () => {
    const text = '中'.repeat(21844) + '🌊' + 'x';
    assert.equal(Buffer.byteLength(text, 'utf8'), 65537);
    assert.equal(text.length, 21847);
    const seqBefore = await healthSeq(api);
    await expectError(
      api,
      api(sendPath, 'POST', { requestId: 'max-text-too-long', text }),
      { status: 400, code: 'INVALID', seqBefore },
      '65537 字节',
    );
  });

  await t.test('超 400 KiB JSON 回 413 TOO_LARGE 且不回显', async () => {
    const marker = 'ECHO-OVERSIZE-不要回显';
    const text = marker + 'x'.repeat(420 * 1024);
    const body = JSON.stringify({ requestId: 'oversize-json', text });
    assert.ok(Buffer.byteLength(body, 'utf8') > 400 * 1024, '测试的 JSON 必须超过 400 KiB');
    const seqBefore = await healthSeq(api);
    await expectError(
      api,
      api(sendPath, 'POST', { requestId: 'oversize-json', text }),
      { status: 413, code: 'TOO_LARGE', noEcho: marker, seqBefore },
      '超 400 KiB JSON',
    );
  });
});

// C. 分页 / 事件查询边界、空频道与缺失频道。
test('history and event query boundaries, empty and missing channels', { timeout: 60000 }, async t => {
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

  await t.test('空频道成功回空数组，缺失频道 404', async () => {
    const empty = await api('/v1/channels/general/messages');
    assert.deepEqual(empty.items, [], '空频道应回空数组');
    assert.equal(empty.nextBefore, null);
    const noEvents = await api('/v1/events?after=0');
    assert.deepEqual(noEvents.items, [], '还没写入时事件应为空数组');

    lastFailure = null;
    await assert.rejects(api('/v1/channels/no-such-channel/messages'), e => e.status === 404 && e.message === 'NOT_FOUND');
    assert.deepEqual(JSON.parse(lastFailure.body), { code: 'NOT_FOUND' }, '缺失频道错误回应只能有 code');
    await assert.rejects(api('/v1/channels/no-such-channel/draft'), e => e.status === 404 && e.message === 'NOT_FOUND');

    const marker = '缺失频道不回显-MISSING';
    const seqBefore = await healthSeq(api);
    await expectError(
      api,
      api('/v1/channels/no-such-channel/messages', 'POST', { requestId: 'missing-channel-send', text: marker }),
      { status: 404, code: 'NOT_FOUND', noEcho: marker, seqBefore },
      '缺失频道送讯息',
    );
  });

  await t.test('先写入三笔供查询边界使用', async () => {
    for (let i = 1; i <= 3; i++) {
      const reply = await writeEvent(api, '/v1/channels/general/messages', 'POST', {
        requestId: `query-seed-${i}`,
        text: `查询边界种子 #${i}`,
      });
      assert.equal(reply.kind, 'messageCreated');
    }
    assert.equal(await healthSeq(api), 3);
  });

  await t.test('消息 limit 边界 0 / 1 / 100 / 101', async () => {
    let seqBefore = await healthSeq(api);
    await expectError(api, api('/v1/channels/general/messages?limit=0'), { status: 400, code: 'INVALID', seqBefore }, '消息 limit=0');

    const one = await api('/v1/channels/general/messages?limit=1');
    assert.equal(one.items.length, 1);
    assert.equal(one.items[0].text, '查询边界种子 #3', 'limit=1 先回最新一笔');
    assert.equal(one.nextBefore, 3);

    const hundred = await api('/v1/channels/general/messages?limit=100');
    assert.equal(hundred.items.length, 3);
    assert.equal(hundred.nextBefore, null);
    assert.deepEqual(hundred.items.map(m => m.text), ['查询边界种子 #1', '查询边界种子 #2', '查询边界种子 #3']);

    await expectError(api, api('/v1/channels/general/messages?limit=101'), { status: 400, code: 'INVALID', seqBefore }, '消息 limit=101');
  });

  await t.test('消息 before 边界 0 / 1 / 负数 / 非整数', async () => {
    const seqBefore = await healthSeq(api);
    await expectError(api, api('/v1/channels/general/messages?before=0'), { status: 400, code: 'INVALID', seqBefore }, 'before=0');
    await expectError(api, api('/v1/channels/general/messages?before=-5'), { status: 400, code: 'INVALID', seqBefore }, 'before=-5');
    await expectError(api, api('/v1/channels/general/messages?before=abc'), { status: 400, code: 'INVALID', seqBefore }, 'before=abc');
    await expectError(api, api('/v1/channels/general/messages?limit=abc'), { status: 400, code: 'INVALID', seqBefore }, 'limit=abc');
    await expectError(api, api('/v1/channels/general/messages?after=1'), { status: 400, code: 'INVALID', seqBefore }, '消息不认 after');

    const atOne = await api('/v1/channels/general/messages?before=1');
    assert.deepEqual(atOne.items, [], 'before=1 没有更旧的消息');
    assert.equal(atOne.nextBefore, null);
    const beforeThree = await api('/v1/channels/general/messages?before=3');
    assert.deepEqual(beforeThree.items.map(m => m.text), ['查询边界种子 #1', '查询边界种子 #2']);
  });

  await t.test('事件 after / limit 边界', async () => {
    const seqBefore = await healthSeq(api); // 3
    await expectError(api, api('/v1/events?after=-1'), { status: 400, code: 'INVALID', seqBefore }, 'events after=-1');
    await expectError(api, api('/v1/events'), { status: 400, code: 'INVALID', seqBefore }, 'events 缺 after');
    await expectError(api, api('/v1/events?after=abc'), { status: 400, code: 'INVALID', seqBefore }, 'events after=abc');
    await expectError(api, api('/v1/events?after=0&limit=0'), { status: 400, code: 'INVALID', seqBefore }, 'events limit=0');
    await expectError(api, api('/v1/events?after=0&limit=65'), { status: 400, code: 'INVALID', seqBefore }, 'events limit=65');
    await expectError(api, api('/v1/events?after=4&limit=1'), { status: 409, code: 'RESET_CURSOR', seqBefore }, 'events after 超过水位');

    const all = await api('/v1/events?after=0&limit=64');
    assert.equal(all.items.length, 3);
    assert.deepEqual(all.items.map(e => e.seq), [1, 2, 3]);
    const first = await api('/v1/events?after=0&limit=1');
    assert.equal(first.items.length, 1);
    assert.equal(first.items[0].seq, 1);
    const atWatermark = await api('/v1/events?after=3&limit=64');
    assert.deepEqual(atWatermark.items, [], 'after=水位时成功回空数组');
  });
});

// D. 每种写入的事件内容：与同 seq 事件等值，草稿正文不进事件，override 带团队伙伴，message 带作者快照与来源设备。
test('event payload shapes for draft, override and message writes', { timeout: 60000 }, async t => {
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
  const marker = 'DRAFT-BODY-MUST-NOT-LEAK-7Q';
  const draftText = `草稿正文 ${marker} 📝\n第二行`;

  await t.test('draftChanged 不含草稿正文，且与同 seq 事件等值', async () => {
    const reply = await writeEvent(api, '/v1/channels/general/draft', 'PUT', {
      requestId: 'shape-draft-1',
      text: draftText,
      expectedRevision: 0,
    });
    assert.equal(reply.kind, 'draftChanged');
    assert.equal(reply.channelId, 'general');
    assert.equal(reply.entityId, 'general');
    assert.equal(reply.partnerId, null);
    assert.equal(reply.version, 1);
    assert.equal(reply.deviceId, 'desktop');
    assert.equal(reply.requestId, 'shape-draft-1');
    assert.equal(reply.message, null);
    const raw = JSON.stringify(reply);
    assert.ok(!raw.includes(marker), 'draftChanged 事件不能含草稿正文');
    assert.ok(!raw.includes('草稿正文'), 'draftChanged 事件不能含草稿正文');
    assert.ok(!('text' in reply), 'draftChanged 事件不能有 text 栏位');
    assert.ok(!('draft' in reply), 'draftChanged 事件不能有 draft 栏位');
    // 草稿本身仍读得到（正文只存在草稿里）。
    const draft = await api('/v1/channels/general/draft');
    assert.equal(draft.text, draftText);
    assert.equal(draft.revision, 1);
  });

  await t.test('overrideChanged 含团队与伙伴，且与同 seq 事件等值', async () => {
    const reply = await writeEvent(api, '/v1/teams/home/overrides/codex', 'PUT', {
      requestId: 'shape-override-1',
      model: 'gpt-5',
      effort: 'high',
      expectedRevision: 0,
    });
    assert.equal(reply.kind, 'overrideChanged');
    assert.equal(reply.entityId, 'home', 'overrideChanged 要带团队');
    assert.equal(reply.partnerId, 'codex', 'overrideChanged 要带伙伴');
    assert.equal(reply.channelId, null);
    assert.equal(reply.channelSeq, null);
    assert.equal(reply.version, 1);
    assert.equal(reply.requestId, 'shape-override-1');
    assert.equal(reply.message, null);
  });

  await t.test('messageCreated 含作者快照与来源设备，且与同 seq 事件等值', async () => {
    const text = '事件形状检查 ✍️\n作者与设备快照';
    const reply = await writeEvent(api, '/v1/channels/general/messages', 'POST', {
      requestId: 'shape-message-1',
      text,
    });
    assert.equal(reply.kind, 'messageCreated');
    assert.equal(reply.channelId, 'general');
    assert.equal(typeof reply.channelSeq, 'number');
    assert.equal(reply.entityId, reply.message.id);
    assert.equal(reply.partnerId, null);
    assert.equal(reply.version, 1);
    assert.equal(reply.requestId, 'shape-message-1');
    assert.equal(reply.deviceId, 'desktop', '事件来源设备');
    const m = reply.message;
    assert.equal(m.channelId, 'general');
    assert.equal(m.text, text);
    assert.equal(m.requestId, 'shape-message-1');
    assert.equal(m.authorId, 'owner', '作者快照 id');
    assert.equal(m.authorName, 'You', '作者快照名称');
    assert.equal(m.avatar, 'owner', '作者快照头像');
    assert.equal(m.deviceId, 'desktop', '讯息来源设备');
    assert.equal(typeof m.createdAt, 'number');
    assert.ok(m.createdAt > 0, 'createdAt');
    assert.equal(typeof reply.createdAt, 'number');
  });

  await t.test('带草稿清空的送出：回传事件与同 seq 事件等值，草稿事件不含正文', async () => {
    // 送出的文字必须正好等于草稿正文，才会清掉草稿。
    const sent = await writeEvent(api, '/v1/channels/general/messages', 'POST', {
      requestId: 'shape-send-clears-draft',
      text: draftText,
      draftRevision: 1,
    });
    assert.equal(sent.kind, 'messageCreated');
    assert.equal(sent.message.text, draftText);
    // 清草稿产生下一笔 draftChanged：同样不带正文。
    const page = await api(`/v1/events?after=${sent.seq}&limit=1`);
    assert.equal(page.items.length, 1, '清草稿应产生一笔 draftChanged');
    const cleared = page.items[0];
    assert.equal(cleared.kind, 'draftChanged');
    assert.equal(cleared.channelId, 'general');
    assert.equal(cleared.version, 2);
    assert.equal(cleared.requestId, null);
    assert.ok(!JSON.stringify(cleared).includes(marker), '清草稿事件不能含草稿正文');
    assert.ok(!JSON.stringify(cleared).includes('草稿正文'), '清草稿事件不能含草稿正文');
    const draft = await api('/v1/channels/general/draft');
    assert.equal(draft.text, '');
    assert.equal(draft.revision, 2);
  });
});
