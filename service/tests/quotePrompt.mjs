import { test } from 'node:test';
import assert from 'node:assert/strict';
import { provide } from '../../protocol/providers.mjs';
import { userContent } from '../../protocol/apiToolLoop.mjs';

const quote = {
  id: 'm-1', channelSeq: 12, authorName: '小克', text: '引文第一句', truncated: false,
};
const longQuote = {
  id: 'm-2', channelSeq: 7, authorName: '小鲸鱼',
  text: `${'长'.repeat(10)}…（引文过长，已截断，原文共 900 字）`, truncated: true,
};

test('userContent puts the quote in front of the message text and leaves plain messages alone', () => {
  assert.equal(userContent({ text: '正文' }), '正文');
  assert.equal(userContent({ text: '正文', quote: null }), '正文');
  assert.equal(
    userContent({ text: '回覆你', quote }),
    '[引用 小克 的讯息 #12]\n引文第一句\n[/引用]\n\n回覆你',
  );
  const marked = userContent({ text: '回覆你', quote: longQuote });
  assert.ok(marked.startsWith('[引用 小鲸鱼 的讯息 #7]\n'));
  assert.ok(marked.includes('…（引文过长，已截断，原文共 900 字）\n[/引用]\n\n回覆你'));
});

test('plain API sends the quote as the user turn, after history', async (t) => {
  const partner = {
    id: 'custom-quote', kind: 'api', brand: 'moonshot', baseUrl: 'https://example.org/v1/',
    models: ['test'], model: 'test', efforts: ['high'], effort: 'high',
  };
  const cfg = { partner, partnerKey: () => 'fixture-only' };
  const job = {
    runId: 'r', partnerId: partner.id, channelId: 'c', text: '回覆你',
    history: [['更早的问题', '更早的回答']], quote,
    baseUrl: 'https://ignored.invalid/', apiKey: 'not-a-credential',
  };
  const bodies = [];
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    bodies.push(JSON.parse(init.body));
    return Response.json({ choices: [{ finish_reason: 'stop', message: { content: 'done' } }], usage: {} });
  });

  await provide(job, cfg);
  assert.deepEqual(bodies[0].messages.slice(1), [
    { role: 'user', content: '更早的问题' },
    { role: 'assistant', content: '更早的回答' },
    { role: 'user', content: '[引用 小克 的讯息 #12]\n引文第一句\n[/引用]\n\n回覆你' },
  ]);

  await provide({ ...job, quote: undefined }, cfg);
  assert.deepEqual(bodies[1].messages.slice(1).at(-1), { role: 'user', content: '回覆你' });
});

test('tool loop sends the quote as the user turn without old chat', async (t) => {
  const cfg = { apiKey: 'sk-deepseek-fixture-123456', model: 'deepseek-chat', effort: 'high' };
  const job = {
    runId: 'run-ds', partnerId: 'deepseek', channelId: 'chan', text: '请查看窗口',
    history: [['旧问题', '旧回答']], quote, model: 'deepseek-chat', effort: 'high',
  };
  const tools = {
    stopped: false,
    tools: () => [{ type: 'function', function: { name: 'view_target', description: '查看目标', parameters: { type: 'object', properties: {} } } }],
    run: async (calls) => calls.map((call) => ({ role: 'tool', tool_call_id: call.id, content: '{}' })),
    stop: () => {},
  };
  const bodies = [];
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    bodies.push(JSON.parse(init.body));
    return Response.json({
      model: 'deepseek-chat',
      choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: '看完了' } }],
      usage: { prompt_tokens: 5, completion_tokens: 2 },
    });
  });

  const reply = await provide(job, cfg, '', undefined, tools);
  assert.equal(reply.text, '看完了');
  assert.deepEqual(bodies[0].messages[1], {
    role: 'user',
    content: '[引用 小克 的讯息 #12]\n引文第一句\n[/引用]\n\n请查看窗口',
  });
  assert.equal(JSON.stringify(bodies[0].messages).includes('旧问题'), false);
});

test('selected quote uses only the supplied excerpt with or without files', () => {
  for (const attachments of [[], [{ kind: 'text', name: 'a.txt', excerpt: 'file' }]]) {
    const prompt = userContent({ text: '正文', quote: { ...quote, text: '不要传开头', excerpt: '选中一句' }, attachments });
    assert.match(prompt, /引用其中一段/);
    assert.match(prompt, /选中一句/);
    assert.doesNotMatch(prompt, /不要传开头/);
  }
});
