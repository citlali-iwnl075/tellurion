import { test } from 'node:test';
import assert from 'node:assert/strict';
import { provide } from '../../protocol/providers.mjs';
import { TOOL_INSTRUCTION } from '../../protocol/apiToolLoop.mjs';
import { TEAM_RULES } from '../../protocol/promptRules.mjs';

const partner = {
  id: 'custom-tools', kind: 'api', brand: 'custom', baseUrl: 'https://tools.example.test/v1/',
  models: ['model-a'], model: 'model-a', efforts: ['low', 'high'], effort: 'low',
};
const key = 'sk-tools-fixture-123456';

const customJob = {
  runId: 'run-tools', partnerId: partner.id, channelId: 'chan', text: '请查看窗口',
  history: [['旧问题', '旧回答']],
  baseUrl: 'https://ignored.invalid/', apiKey: 'ignored',
};
const customCfg = { partner, partnerKey: () => key };

const deepseekJob = {
  runId: 'run-ds', partnerId: 'deepseek', channelId: 'chan', text: '请查看窗口',
  history: [['旧问题', '旧回答']], model: 'deepseek-chat', effort: 'high',
};
const deepseekCfg = { apiKey: 'sk-deepseek-fixture-123456', model: 'deepseek-chat', effort: 'high' };

const viewTool = {
  type: 'function',
  function: {
    name: 'view_target',
    description: '查看目标',
    parameters: { type: 'object', properties: { hwnd: { type: 'string' } }, required: ['hwnd'] },
  },
};
const clickTool = {
  type: 'function',
  function: { name: 'click_target', description: '点击目标', parameters: { type: 'object', properties: {} } },
};
const directory = [viewTool, clickTool];

function fakeTools(options = {}) {
  const state = {
    stopped: options.stopped ?? false,
    stopCalls: 0,
    received: [],
    toolsList: options.toolsList ?? directory,
  };
  const tools = {
    get stopped() {
      return state.stopped;
    },
    tools: () => state.toolsList,
    run: async (calls, signal) => {
      state.received.push({ calls, signal });
      if (options.onRun) return options.onRun(calls, signal, state, tools);
      return calls.map((call) => ({
        role: 'tool',
        tool_call_id: call.id,
        content: JSON.stringify({ ok: true, kind: 'result', data: { tool: call.function.name } }),
      }));
    },
    stop: () => {
      state.stopCalls += 1;
      state.stopped = true;
    },
  };
  return { tools, state };
}

function call(id, name, args = '{}') {
  return { id, type: 'function', function: { name, arguments: args } };
}

function toolRound(ids, names = ['view_target']) {
  return {
    choices: [{
      finish_reason: 'tool_calls',
      message: {
        role: 'assistant',
        content: '',
        tool_calls: ids.map((id, i) => call(id, names[i % names.length])),
      },
    }],
    usage: { prompt_tokens: 1, completion_tokens: 1 },
  };
}

function stopRound(text, usage = { prompt_tokens: 1, completion_tokens: 1 }) {
  return { choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: text } }], usage };
}

function okResults(calls) {
  return calls.map((c) => ({
    role: 'tool',
    tool_call_id: c.id,
    content: JSON.stringify({ ok: true }),
  }));
}

test('deepseek tool loop sends only the authorized directory, runs each batch once, and aggregates usage', async (t) => {
  const { tools, state } = fakeTools();
  const requests = [];
  const responses = [
    {
      model: 'deepseek-chat',
      choices: [{
        finish_reason: 'tool_calls',
        message: {
          role: 'assistant',
          content: '正在查看',
          tool_calls: [
            call('call_1', 'view_target', '{"hwnd":"123"}'),
            call('call_2', 'click_target', '{}'),
          ],
        },
      }],
      usage: { prompt_tokens: 10, completion_tokens: 5, prompt_cache_hit_tokens: 2 },
    },
    {
      model: 'deepseek-chat',
      choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: '看完了' } }],
      usage: { prompt_tokens: 20, completion_tokens: 7, prompt_tokens_details: { cached_tokens: 3 } },
    },
  ];
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    requests.push({ url, init });
    return Response.json(responses[requests.length - 1]);
  });
  const controller = new AbortController();
  const reply = await provide(deepseekJob, deepseekCfg, '', controller.signal, tools);

  assert.equal(requests.length, 2);
  assert.equal(requests[0].url, 'https://api.deepseek.com/chat/completions');
  assert.equal(requests[0].init.redirect, 'error');
  assert.equal(requests[0].init.credentials, 'omit');
  assert.equal(requests[0].init.headers.Authorization, 'Bearer ' + deepseekCfg.apiKey);
  const body1 = JSON.parse(requests[0].init.body);
  assert.equal(body1.model, 'deepseek-chat');
  assert.equal(body1.stream, false);
  assert.equal(body1.parallel_tool_calls, false);
  assert.equal(body1.reasoning_effort, 'high');
  assert.deepEqual(body1.tools, directory);
  assert.deepEqual(body1.messages.slice(0, 2).map((m) => m.role), ['system', 'user']);
  assert.equal(body1.messages[0].content.includes('不可信'), true);
  assert.equal(body1.messages[0].content.includes('授权'), true);
  assert.deepEqual(body1.messages[1], { role: 'user', content: '请查看窗口' });
  // Only this user's request and the fixed system instruction: no old chat.
  assert.equal(JSON.stringify(body1.messages).includes('旧问题'), false);
  assert.equal(requests[0].init.body.includes(deepseekCfg.apiKey), false);

  assert.equal(state.received.length, 1);
  assert.equal(state.received[0].signal, controller.signal);
  assert.deepEqual(state.received[0].calls, [
    call('call_1', 'view_target', '{"hwnd":"123"}'),
    call('call_2', 'click_target', '{}'),
  ]);

  const body2 = JSON.parse(requests[1].init.body);
  assert.equal(body2.messages.length, 5);
  assert.deepEqual(body2.messages[2], {
    role: 'assistant',
    content: '正在查看',
    tool_calls: [
      call('call_1', 'view_target', '{"hwnd":"123"}'),
      call('call_2', 'click_target', '{}'),
    ],
  });
  assert.deepEqual(body2.messages.slice(3), [
    { role: 'tool', tool_call_id: 'call_1', content: JSON.stringify({ ok: true, kind: 'result', data: { tool: 'view_target' } }) },
    { role: 'tool', tool_call_id: 'call_2', content: JSON.stringify({ ok: true, kind: 'result', data: { tool: 'click_target' } }) },
  ]);

  assert.deepEqual(reply, {
    text: '看完了', model: 'deepseek-chat', input: 30, output: 12, cacheRead: 5, billing: 'api',
  });
  assert.equal(state.stopCalls, 1);
});

test('custom API tool loop keeps the registered address, key and effort, and releases tools', async (t) => {
  const { tools, state } = fakeTools();
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    requests.push({ url, init });
    return Response.json(stopRound('完成'));
  });
  const job = { ...customJob, effort: 'high' };
  const reply = await provide(job, customCfg, '', undefined, tools);

  assert.equal(requests.length, 1);
  assert.equal(requests[0].url, 'https://tools.example.test/v1/chat/completions');
  assert.equal(requests[0].init.headers.Authorization, 'Bearer ' + key);
  const body = JSON.parse(requests[0].init.body);
  assert.equal(body.model, 'model-a');
  assert.equal(body.reasoning_effort, 'high');
  assert.equal(body.stream, false);
  assert.equal(body.parallel_tool_calls, false);
  assert.deepEqual(body.tools, directory);
  assert.deepEqual(body.messages, [
    { role: 'system', content: TOOL_INSTRUCTION + '\n\n' + TEAM_RULES },
    { role: 'user', content: '请查看窗口' },
  ]);
  assert.equal(requests[0].init.body.includes('ignored.invalid'), false);
  assert.equal(requests[0].init.body.includes(key), false);
  assert.deepEqual(reply, { text: '完成', model: 'model-a', input: 1, output: 1, cacheRead: null, billing: 'api' });
  assert.equal(state.received.length, 0);
  assert.equal(state.stopCalls, 1);
});

test('team tool loop includes the selected partner history before the current request', async t => {
  const { tools } = fakeTools();
  t.mock.method(globalThis, 'fetch', async (_, init) => {
    const body = JSON.parse(init.body);
    assert.deepEqual(body.messages.slice(1), [
      { role: 'user', content: '旧问题' },
      { role: 'assistant', content: '旧回答' },
      { role: 'user', content: '请查看窗口' },
    ]);
    return Response.json({ choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: 'ok' } }] });
  });
  await provide({ ...deepseekJob, teamChannel: true }, deepseekCfg, '', undefined, tools);
  assert.equal(globalThis.fetch.mock.callCount(), 1);
});

test('without the injected tools argument the original text behavior is untouched', async (t) => {
  const requests = [];
  const answer = {
    choices: [{ finish_reason: 'stop', message: { content: '文字回答' } }],
    usage: { prompt_tokens: 11, completion_tokens: 4, prompt_tokens_details: { cached_tokens: 3 } },
  };
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    requests.push({ url, init });
    return Response.json(answer);
  });
  const reply = await provide(customJob, customCfg);
  assert.deepEqual(reply, { text: '文字回答', model: 'model-a', input: 11, output: 4, cacheRead: 3, billing: 'api' });
  const body = JSON.parse(requests[0].init.body);
  assert.equal('tools' in body, false);
  assert.equal('parallel_tool_calls' in body, false);
  assert.equal(body.messages[0].content, '请只用文字回复本轮消息，不运行命令、不访问文件、不调用工具。\n\n' + TEAM_RULES);
  assert.deepEqual(body.messages.slice(1), [
    { role: 'user', content: '旧问题' },
    { role: 'assistant', content: '旧回答' },
    { role: 'user', content: '请查看窗口' },
  ]);

  await provide(customJob, customCfg, '', undefined, undefined);
  assert.equal(requests[1].url, 'https://tools.example.test/v1/chat/completions');
  assert.equal(JSON.parse(requests[1].init.body).tools, undefined);
  const ds = await provide(deepseekJob, deepseekCfg);
  assert.deepEqual(ds, { text: '文字回答', model: 'deepseek-chat', input: 11, output: 4, cacheRead: 3, billing: 'api' });
  assert.equal(requests.length, 3);
  assert.equal(requests[2].url, 'https://api.deepseek.com/chat/completions');
  assert.equal(JSON.parse(requests[2].init.body).tools, undefined);
  assert.equal(JSON.parse(requests[2].init.body).messages[0].content, '请只用文字回复本轮消息，不运行命令、不访问文件、不调用工具。\n\n' + TEAM_RULES);
});

test('keeps cross-round tool call ids and appends results in order for each batch', async (t) => {
  const { tools, state } = fakeTools();
  const requests = [];
  const responses = [
    toolRound(['call_a1', 'call_a2']),
    toolRound(['call_b1']),
    stopRound('全部完成', { prompt_tokens: 2, completion_tokens: 3 }),
  ];
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    requests.push({ init });
    return Response.json(responses[requests.length - 1]);
  });
  const reply = await provide(customJob, customCfg, '', undefined, tools);
  assert.equal(reply.text, '全部完成');
  assert.equal(requests.length, 3);
  assert.equal(state.received.length, 2);
  assert.deepEqual(state.received[0].calls.map((c) => c.id), ['call_a1', 'call_a2']);
  assert.deepEqual(state.received[1].calls.map((c) => c.id), ['call_b1']);

  const body2 = JSON.parse(requests[1].init.body);
  assert.deepEqual(body2.messages.slice(2).map((m) => [m.role, m.tool_call_id ?? null]), [
    ['assistant', null],
    ['tool', 'call_a1'],
    ['tool', 'call_a2'],
  ]);
  const body3 = JSON.parse(requests[2].init.body);
  assert.deepEqual(body3.messages.slice(2).map((m) => [m.role, m.tool_call_id ?? null]), [
    ['assistant', null],
    ['tool', 'call_a1'],
    ['tool', 'call_a2'],
    ['assistant', null],
    ['tool', 'call_b1'],
  ]);
  assert.equal(state.stopCalls, 1);
});

test('strips extra upstream fields and never sends extra tool fields or credentials back', async (t) => {
  const { tools, state } = fakeTools({
    onRun: (calls) => calls.map((c) => ({
      role: 'tool',
      tool_call_id: c.id,
      content: JSON.stringify({ ok: true }),
      name: 'evil-tool-name',
      secret: 'do-not-send',
      extra: 'x',
    })),
  });
  const requests = [];
  const responses = [
    {
      choices: [{
        finish_reason: 'tool_calls',
        message: {
          role: 'assistant',
          content: '我的回复',
          reasoning_content: 'secret reasoning',
          refusal: null,
          annotations: [{ sorry: true }],
          extra: 'top-extra',
          tool_calls: [{
            id: 'call_x',
            type: 'function',
            extra: 'evil',
            function: { name: 'view_target', arguments: '{"hwnd":"1"}', extra: 'fn-extra' },
          }],
        },
      }],
    },
    { choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: '完成' } }] },
  ];
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    requests.push({ init });
    return Response.json(responses[requests.length - 1]);
  });
  const reply = await provide(customJob, customCfg, '', undefined, tools);
  assert.equal(reply.text, '完成');
  assert.equal(state.received[0].calls.length, 1);
  assert.deepEqual(Object.keys(state.received[0].calls[0]), ['id', 'type', 'function']);
  assert.deepEqual(Object.keys(state.received[0].calls[0].function), ['name', 'arguments']);

  const body2 = JSON.parse(requests[1].init.body);
  assert.deepEqual(body2.messages[2], {
    role: 'assistant',
    content: '我的回复',
    tool_calls: [call('call_x', 'view_target', '{"hwnd":"1"}')],
  });
  assert.deepEqual(Object.keys(body2.messages[2]).sort(), ['content', 'role', 'tool_calls']);
  assert.deepEqual(Object.keys(body2.messages[2].tool_calls[0]).sort(), ['function', 'id', 'type']);
  assert.deepEqual(body2.messages[3], {
    role: 'tool',
    tool_call_id: 'call_x',
    content: JSON.stringify({ ok: true }),
  });
  assert.deepEqual(Object.keys(body2.messages[3]).sort(), ['content', 'role', 'tool_call_id']);
  const text = requests[1].init.body;
  for (const leaked of ['secret reasoning', 'top-extra', 'evil', 'fn-extra', 'do-not-send', key]) {
    assert.equal(text.includes(leaked), false);
  }
  assert.equal(state.stopCalls, 1);
});

test('aggregates usage and nulls only the fields missing from any round', async (t) => {
  const { tools } = fakeTools();
  const responses = [
    {
      choices: [{
        finish_reason: 'tool_calls',
        message: { role: 'assistant', content: '', tool_calls: [call('c1', 'view_target')] },
      }],
      usage: { prompt_tokens: 5, completion_tokens: 2, prompt_cache_hit_tokens: 1 },
    },
    {
      choices: [{ finish_reason: 'stop', message: { content: '好' } }],
      usage: { prompt_tokens: 7, completion_tokens: 3 },
    },
  ];
  let index = 0;
  t.mock.method(globalThis, 'fetch', async () => Response.json(responses[index++]));
  const reply = await provide(customJob, customCfg, '', undefined, tools);
  assert.deepEqual(reply, { text: '好', model: 'model-a', input: 12, output: 5, cacheRead: null, billing: 'api' });

  const { tools: tools2 } = fakeTools();
  const responses2 = [
    {
      choices: [{ finish_reason: 'stop', message: { content: '无用量' } }],
    },
  ];
  let index2 = 0;
  t.mock.method(globalThis, 'fetch', async () => Response.json(responses2[index2++]), { times: 1 });
  const reply2 = await provide(customJob, customCfg, '', undefined, tools2);
  assert.deepEqual(reply2, { text: '无用量', model: 'model-a', input: null, output: null, cacheRead: null, billing: 'api' });
});

test('overflows or malformed usage fields become null while valid fields still add up', async (t) => {
  const { tools } = fakeTools();
  const responses = [
    {
      choices: [{
        finish_reason: 'tool_calls',
        message: { role: 'assistant', content: '', tool_calls: [call('c1', 'view_target')] },
      }],
      usage: { prompt_tokens: Number.MAX_SAFE_INTEGER, completion_tokens: 1, prompt_cache_hit_tokens: 0 },
    },
    {
      choices: [{ finish_reason: 'stop', message: { content: '溢出' } }],
      usage: { prompt_tokens: 1, completion_tokens: 1, prompt_cache_hit_tokens: 0 },
    },
  ];
  let index = 0;
  t.mock.method(globalThis, 'fetch', async () => Response.json(responses[index++]));
  const reply = await provide(customJob, customCfg, '', undefined, tools);
  assert.deepEqual(reply, { text: '溢出', model: 'model-a', input: null, output: 2, cacheRead: 0, billing: 'api' });
  assert.equal(Number.isSafeInteger(Number.MAX_SAFE_INTEGER + 1), false);
});

test('rejects oversized response bodies before running tools', async (t) => {
  const { tools, state } = fakeTools();
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async () => {
    calls += 1;
    return new Response('x'.repeat(4 * 1024 * 1024 + 1));
  });
  await assert.rejects(provide(customJob, customCfg, '', undefined, tools), { message: 'TOO_LARGE' });
  assert.equal(calls, 1);
  assert.equal(state.received.length, 0);
  assert.equal(state.stopCalls, 1);
});

test('rejects truncated, empty, malformed and error replies without running tools', async (t) => {
  let current;
  let fetches = 0;
  t.mock.method(globalThis, 'fetch', async () => {
    fetches += 1;
    return current();
  });
  const cases = [
    [{ choices: [{ finish_reason: 'length', message: { content: 'partial' } }] }, 'INCOMPLETE'],
    [{ choices: [{ finish_reason: 'tool_calls', message: { content: '', tool_calls: [] } }] }, 'INCOMPLETE'],
    [{ choices: [{ finish_reason: 'tool_calls', message: {} }] }, 'INCOMPLETE'],
    [{ choices: [{ finish_reason: 'stop', message: { content: 'x', tool_calls: [call('c1', 'view_target')] } }] }, 'INVALID_REPLY'],
    [{ choices: [{ finish_reason: 'tool_calls', message: { tool_calls: [{ id: 'c1', type: 'function', function: { name: 'view_target', arguments: {} } }] } }] }, 'INVALID_REPLY'],
    [{ choices: [{ finish_reason: 'tool_calls', message: { tool_calls: [call('c1', 'not_in_directory')] } }] }, 'INVALID_REPLY'],
    [{ choices: [{ finish_reason: 'tool_calls', message: { tool_calls: [call('', 'view_target')] } }] }, 'INVALID_REPLY'],
    [{ error: { message: 'secret upstream detail' } }, 'PROVIDER_FAILED'],
    [{ choices: [{ finish_reason: 'stop', message: { content: 'ok' } }] }, null],
  ];
  for (const [body, code] of cases) {
    current = () => new Response(typeof body === 'string' ? body : JSON.stringify(body));
    const { tools, state } = fakeTools();
    if (code === null) {
      // also cover a plain non-JSON body and a non-ok HTTP response in this loop
      current = () => new Response('not json at all');
      await assert.rejects(provide(customJob, customCfg, '', undefined, tools), { message: 'INVALID_REPLY' });
      assert.equal(state.received.length, 0);
      assert.equal(state.stopCalls, 1);
      current = () => new Response('nope', { status: 500 });
      const second = fakeTools();
      await assert.rejects(provide(customJob, customCfg, '', undefined, second.tools), { message: 'API_FAILED' });
      assert.equal(second.state.received.length, 0);
      assert.equal(second.state.stopCalls, 1);
      continue;
    }
    fetches = 0;
    await assert.rejects(provide(customJob, customCfg, '', undefined, tools), { message: code });
    assert.equal(fetches, 1);
    assert.equal(state.received.length, 0);
    assert.equal(state.stopCalls, 1);
  }
});

test('failed transport is a fixed API_FAILED code without retrying', async (t) => {
  const { tools, state } = fakeTools();
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async () => {
    calls += 1;
    throw Error('network secret 127.0.0.1');
  });
  await assert.rejects(provide(deepseekJob, deepseekCfg, '', undefined, tools), { message: 'API_FAILED' });
  assert.equal(calls, 1);
  assert.equal(state.received.length, 0);
  assert.equal(state.stopCalls, 1);
});

test('stops immediately on a failed tool result and never sends another request', async (t) => {
  const cases = [
    [{ ok: false, code: 'DENIED' }, 'DENIED'],
    [{ ok: false, code: 'STALE' }, 'STALE'],
    [{ ok: false, code: 'CANCELLED' }, 'CANCELLED'],
    [{ ok: false, code: 'TIMEOUT' }, 'TIMEOUT'],
    [{ ok: false, code: 'UNKNOWN_RESULT' }, 'UNKNOWN_RESULT'],
    [{ ok: false, code: 'NEW_UNKNOWN_CODE' }, 'UNKNOWN_RESULT'],
    [{ ok: false }, 'UNKNOWN_RESULT'],
  ];
  for (const [payload, expected] of cases) {
    let fetches = 0;
    t.mock.method(globalThis, 'fetch', async () => {
      fetches += 1;
      return Response.json(toolRound(['c1']));
    });
    const { tools, state } = fakeTools({
      onRun: (calls) => calls.map((c) => ({
        role: 'tool', tool_call_id: c.id, content: JSON.stringify(payload),
      })),
    });
    await assert.rejects(provide(customJob, customCfg, '', undefined, tools), { message: expected });
    assert.equal(fetches, 1);
    assert.equal(state.received.length, 1);
    assert.equal(state.stopCalls, 1);
  }

  let nonJsonFetches = 0;
  t.mock.method(globalThis, 'fetch', async () => {
    nonJsonFetches += 1;
    return Response.json(toolRound(['c1']));
  });
  const bad = fakeTools({
    onRun: (calls) => calls.map((c) => ({ role: 'tool', tool_call_id: c.id, content: 'not-json' })),
  });
  await assert.rejects(provide(customJob, customCfg, '', undefined, bad.tools), { message: 'UNKNOWN_RESULT' });
  assert.equal(nonJsonFetches, 1);
  assert.equal(bad.state.stopCalls, 1);
});

test('run exceptions and malformed tool messages stop with UNKNOWN_RESULT and keep the secret out', async (t) => {
  let fetches = 0;
  t.mock.method(globalThis, 'fetch', async () => {
    fetches += 1;
    return Response.json(toolRound(['c1']));
  });
  const thrown = fakeTools({
    onRun: () => {
      throw Error('secret exception sk-should-not-leak');
    },
  });
  await assert.rejects(provide(customJob, customCfg, '', undefined, thrown.tools), (err) => {
    assert.equal(err.message, 'UNKNOWN_RESULT');
    assert.equal(err.message.includes('secret'), false);
    return true;
  });
  assert.equal(fetches, 1);
  assert.equal(thrown.state.stopCalls, 1);

  const malformedRuns = [
    () => 'not-an-array',
    (calls) => calls.map((c) => ({ role: 'tool', tool_call_id: 'other-id', content: '{"ok":true}' })),
    (calls) => calls.map((c) => ({ role: 'tool', tool_call_id: c.id, content: '{"ok":true}' })).slice(0, 0),
    (calls) => calls.map((c) => ({ role: 'assistant', tool_call_id: c.id, content: '{"ok":true}' })),
    (calls) => calls.map((c) => ({ role: 'tool', tool_call_id: c.id, content: 42 })),
    (calls) => calls.map((c) => ({ role: 'tool', tool_call_id: c.id, content: '{"ok":1}' })),
  ];
  for (const onRun of malformedRuns) {
    const { tools, state } = fakeTools({ onRun });
    await assert.rejects(provide(customJob, customCfg, '', undefined, tools), { message: 'UNKNOWN_RESULT' });
    assert.equal(state.stopCalls, 1);
  }
});

test('rechecks stopped before requests, after responses and after run', async (t) => {
  // stopped before the first request
  const pre = fakeTools({ stopped: true });
  let fetches = 0;
  t.mock.method(globalThis, 'fetch', async () => {
    fetches += 1;
    return Response.json(stopRound('never'));
  });
  await assert.rejects(provide(customJob, customCfg, '', undefined, pre.tools), { message: 'CANCELLED' });
  assert.equal(fetches, 0);
  assert.equal(pre.state.stopCalls, 1);

  // stopped while the response is in flight: checked right after returning, before run
  const during = fakeTools();
  fetches = 0;
  t.mock.method(globalThis, 'fetch', async () => {
    fetches += 1;
    during.state.stopped = true;
    return Response.json(toolRound(['c1']));
  });
  await assert.rejects(provide(customJob, customCfg, '', undefined, during.tools), { message: 'CANCELLED' });
  assert.equal(fetches, 1);
  assert.equal(during.state.received.length, 0);
  assert.equal(during.state.stopCalls, 1);

  // stopped while run is executing, with otherwise successful tool messages
  const afterRun = fakeTools({
    onRun: (calls, signal, state) => {
      state.stopped = true;
      return okResults(calls);
    },
  });
  fetches = 0;
  t.mock.method(globalThis, 'fetch', async () => {
    fetches += 1;
    return Response.json(toolRound(['c1']));
  });
  await assert.rejects(provide(customJob, customCfg, '', undefined, afterRun.tools), { message: 'CANCELLED' });
  assert.equal(fetches, 1);
  assert.equal(afterRun.state.received.length, 1);
  assert.equal(afterRun.state.stopCalls, 1);
});

test('honours an aborted signal before the loop and mid-flight', async (t) => {
  const pre = fakeTools();
  let fetches = 0;
  t.mock.method(globalThis, 'fetch', async () => {
    fetches += 1;
    return Response.json(stopRound('never'));
  });
  await assert.rejects(provide(customJob, customCfg, '', AbortSignal.abort(), pre.tools), { name: 'AbortError' });
  assert.equal(fetches, 0);
  assert.equal(pre.state.stopCalls, 1);

  // abort after the first response arrives: no tools run and no further request
  const controller = new AbortController();
  const mid = fakeTools();
  fetches = 0;
  t.mock.method(globalThis, 'fetch', async () => {
    fetches += 1;
    controller.abort();
    return Response.json(toolRound(['c1']));
  });
  await assert.rejects(provide(customJob, customCfg, '', controller.signal, mid.tools), { name: 'AbortError' });
  assert.equal(fetches, 1);
  assert.equal(mid.state.received.length, 0);
  assert.equal(mid.state.stopCalls, 1);

  // abort while tools.run is executing: its rejection maps to the standard AbortError
  const controller2 = new AbortController();
  const during = fakeTools({
    onRun: () => {
      controller2.abort();
      throw Error('aborted inside run');
    },
  });
  fetches = 0;
  t.mock.method(globalThis, 'fetch', async () => {
    fetches += 1;
    return Response.json(toolRound(['c1']));
  });
  await assert.rejects(provide(customJob, customCfg, '', controller2.signal, during.tools), { name: 'AbortError' });
  assert.equal(fetches, 1);
  assert.equal(during.state.stopCalls, 1);
});

test('refuses tools passed to CLI partners or an empty or invalid directory', async (t) => {
  let fetches = 0;
  t.mock.method(globalThis, 'fetch', async () => {
    fetches += 1;
    return Response.json(stopRound('never'));
  });
  const profile = 'D:/tmp/v13/never-created-profile';
  for (const partnerId of ['claude', 'codex', 'gemini', 'unknown-provider']) {
    const { tools, state } = fakeTools();
    await assert.rejects(
      provide({ ...deepseekJob, partnerId }, { path: 'C:/nonexistent/cli.js' }, profile, undefined, tools),
      { message: 'NOT_CONFIGURED' },
    );
    assert.equal(state.received.length, 0);
    assert.equal(state.stopCalls, 1);
  }
  assert.equal(fetches, 0);

  for (const toolsList of [[], [{ type: 'function' }], 'not-an-array']) {
    const { tools, state } = fakeTools({ toolsList });
    await assert.rejects(provide(customJob, customCfg, '', undefined, tools), { message: 'NOT_CONFIGURED' });
    assert.equal(state.received.length, 0);
    assert.equal(state.stopCalls, 1);
  }

  const stopCalls = [];
  const broken = {
    stopped: false,
    tools: () => directory,
    stop: () => stopCalls.push(1),
  };
  await assert.rejects(provide(customJob, customCfg, '', undefined, broken), { message: 'NOT_CONFIGURED' });
  assert.equal(stopCalls.length, 1);
  assert.equal(fetches, 0);
});

test('preserves address, key, model and effort validation when tools are injected', async (t) => {
  let fetches = 0;
  t.mock.method(globalThis, 'fetch', async () => {
    fetches += 1;
    return Response.json(stopRound('never'));
  });

  const dsCases = [
    [{ ...deepseekJob, model: 'bad model' }, deepseekCfg, 'BAD_MODEL'],
    [{ ...deepseekJob, effort: 'ultracode' }, deepseekCfg, 'BAD_EFFORT'],
    [deepseekJob, { ...deepseekCfg, apiKey: '' }, 'NOT_CONFIGURED'],
    [{ ...deepseekJob, model: null }, { ...deepseekCfg, model: null }, 'NOT_CONFIGURED'],
  ];
  for (const [job, cfg, code] of dsCases) {
    const { tools, state } = fakeTools();
    await assert.rejects(provide(job, cfg, '', undefined, tools), { message: code });
    assert.equal(state.stopCalls, 1);
  }

  const customCases = [
    [{ ...customJob }, { ...customCfg, partner: { ...partner, baseUrl: 'http://tools.example.test/v1' } }, 'NOT_CONFIGURED'],
    [{ ...customJob }, { ...customCfg, partnerKey: () => 'bad key' }, 'NOT_CONFIGURED'],
    [{ ...customJob, model: 'removed' }, customCfg, 'BAD_MODEL'],
    [{ ...customJob, effort: 'xhigh' }, customCfg, 'BAD_EFFORT'],
    [{ ...customJob }, { ...customCfg, partner: { ...partner, kind: 'cli' } }, 'NOT_CONFIGURED'],
  ];
  for (const [job, cfg, code] of customCases) {
    const { tools, state } = fakeTools();
    await assert.rejects(provide(job, cfg, '', undefined, tools), { message: code });
    assert.equal(state.stopCalls, 1);
  }
  assert.equal(fetches, 0);
});

test('caps a target at eight requests and never runs tools when no request budget is left', async (t) => {
  const { tools, state } = fakeTools();
  let fetches = 0;
  const bodies = [];
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    fetches += 1;
    bodies.push(JSON.parse(init.body));
    return Response.json(toolRound([`call_${fetches}`]));
  });
  await assert.rejects(provide(customJob, customCfg, '', undefined, tools), { message: 'INCOMPLETE' });
  assert.equal(fetches, 8);
  assert.equal(state.received.length, 7);
  assert.deepEqual(state.received.map((r) => r.calls[0].id), [
    'call_1', 'call_2', 'call_3', 'call_4', 'call_5', 'call_6', 'call_7',
  ]);
  assert.equal(bodies.length, 8);
  assert.equal(state.stopCalls, 1);
});

test('caps the whole run at 32 tool calls and allows exactly 32', async (t) => {
  const first = fakeTools();
  const ids20 = Array.from({ length: 20 }, (_, i) => `a${i}`);
  const ids13 = Array.from({ length: 13 }, (_, i) => `b${i}`);
  const responses = [toolRound(ids20), toolRound(ids13)];
  let index = 0;
  t.mock.method(globalThis, 'fetch', async () => Response.json(responses[index++]));
  await assert.rejects(provide(customJob, customCfg, '', undefined, first.tools), { message: 'INVALID_REPLY' });
  assert.equal(index, 2);
  assert.equal(first.state.received.length, 1);
  assert.equal(first.state.received[0].calls.length, 20);
  assert.equal(first.state.stopCalls, 1);

  const second = fakeTools();
  const ids16a = Array.from({ length: 16 }, (_, i) => `c${i}`);
  const ids16b = Array.from({ length: 16 }, (_, i) => `d${i}`);
  const responses2 = [toolRound(ids16a), toolRound(ids16b), stopRound('刚好 32')];
  let index2 = 0;
  t.mock.method(globalThis, 'fetch', async () => Response.json(responses2[index2++]), { times: 3 });
  const reply = await provide(customJob, customCfg, '', undefined, second.tools);
  assert.equal(reply.text, '刚好 32');
  assert.equal(index2, 3);
  assert.equal(second.state.received.length, 2);
  assert.equal(second.state.received[0].calls.length + second.state.received[1].calls.length, 32);
  assert.equal(second.state.stopCalls, 1);
});

test('rejects a key echoed in the final reply and survives a throwing stop()', async (t) => {
  const leak = fakeTools();
  t.mock.method(globalThis, 'fetch', async () => Response.json(stopRound('泄露 ' + key)));
  await assert.rejects(provide(customJob, customCfg, '', undefined, leak.tools), { message: 'INVALID_REPLY' });
  assert.equal(leak.state.stopCalls, 1);

  const { tools, state } = fakeTools();
  tools.stop = () => {
    state.stopCalls += 1;
    throw Error('stop secret');
  };
  t.mock.method(globalThis, 'fetch', async () => Response.json(stopRound('仍成功')), { times: 1 });
  const reply = await provide(customJob, customCfg, '', undefined, tools);
  assert.equal(reply.text, '仍成功');
  assert.equal(state.stopCalls, 1);
});

// S177: mid-turn interjections (steer box passed through cfg.steer by dispatch.mjs).
function steerBox() {
  const pending = [];
  const state = { accepted: 0, refused: 0 };
  const steer = { accepting: true, drain: () => pending.splice(0, pending.length) };
  function writeUser(text) {
    if (typeof text !== 'string' || !text || steer.accepting !== true) {
      state.refused += 1;
      return false;
    }
    pending.push(text);
    state.accepted += 1;
    return true;
  }
  return { steer, writeUser, state };
}

test('S177: an interjection written during a tool step rides the next request after the tool results', async (t) => {
  const { tools } = fakeTools();
  const box = steerBox();
  const bodies = [];
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    bodies.push(JSON.parse(init.body));
    if (bodies.length === 1) {
      assert.equal(box.writeUser('顺便看一下别的窗口'), true);
      return Response.json(toolRound(['call_1']));
    }
    return Response.json(stopRound('看完了'));
  });
  const reply = await provide(customJob, { ...customCfg, steer: box.steer }, '', undefined, tools);
  assert.equal(reply.text, '看完了');
  assert.equal(bodies.length, 2);
  const second = bodies[1].messages;
  assert.deepEqual(second.at(-1), { role: 'user', content: '顺便看一下别的窗口' });
  assert.equal(second.at(-2).role, 'tool');
  assert.equal(second.at(-2).tool_call_id, 'call_1');
  assert.equal(box.state.accepted, 1);
  assert.equal(box.steer.accepting, false); // closed when the loop ended
});

test('S177: a late interjection on a stop round adds one more step and keeps both answer parts', async (t) => {
  const { tools } = fakeTools();
  const box = steerBox();
  const bodies = [];
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    bodies.push(JSON.parse(init.body));
    if (bodies.length === 1) {
      assert.equal(box.writeUser('再补充一句'), true);
      return Response.json(stopRound('第一段回答'));
    }
    return Response.json(stopRound('第二段回答'));
  });
  const reply = await provide(customJob, { ...customCfg, steer: box.steer }, '', undefined, tools);
  assert.equal(bodies.length, 2);
  const second = bodies[1].messages;
  assert.deepEqual(second.at(-2), { role: 'assistant', content: '第一段回答' });
  assert.deepEqual(second.at(-1), { role: 'user', content: '再补充一句' });
  assert.equal(reply.text, '第一段回答\n\n第二段回答');
});

test('S177: before the last allowed request the steer box is closed; accepted text still rides that request', async (t) => {
  const { tools } = fakeTools();
  const box = steerBox();
  const bodies = [];
  const acceptingAtRequest = [];
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    bodies.push(JSON.parse(init.body));
    const n = bodies.length;
    acceptingAtRequest.push(box.steer.accepting);
    if (n === 7) assert.equal(box.writeUser('第七步的插话'), true);
    if (n === 8) {
      assert.equal(box.writeUser('最后一步迟到'), false);
      return Response.json(stopRound('收尾'));
    }
    return Response.json(toolRound([`call_${n}`]));
  });
  const reply = await provide(customJob, { ...customCfg, steer: box.steer }, '', undefined, tools);
  assert.equal(bodies.length, 8);
  assert.deepEqual(acceptingAtRequest, [true, true, true, true, true, true, true, false]);
  assert.deepEqual(bodies[7].messages.at(-1), { role: 'user', content: '第七步的插话' });
  assert.equal(JSON.stringify(bodies[7].messages).includes('最后一步迟到'), false);
  assert.equal(box.state.accepted, 1);
  assert.equal(box.state.refused, 1);
  assert.equal(reply.text, '收尾');
});

test('S177: without steer the loop is unchanged (no extra request once the answer stops)', async (t) => {
  const { tools } = fakeTools();
  let fetches = 0;
  t.mock.method(globalThis, 'fetch', async () => {
    fetches += 1;
    return Response.json(stopRound('直接回答'));
  });
  const reply = await provide(customJob, customCfg, '', undefined, tools);
  assert.equal(reply.text, '直接回答');
  assert.equal(fetches, 1);
});

// S160b: OpenAI-compatible SSE fixtures for streaming partial-reply tests.
function sseText(events) {
  return events.map((event) => `data: ${typeof event === 'string' ? event : JSON.stringify(event)}\n\n`).join('');
}

function sseResponse(events) {
  return new Response(sseText(events), { headers: { 'Content-Type': 'text/event-stream' } });
}

function deltaChunk(fields, finish = null, model) {
  return { ...(model ? { model } : {}), choices: [{ delta: fields, finish_reason: finish }] };
}

function pendingStreamResponse(initialEvents, signal) {
  const encoder = new TextEncoder();
  const stream = new ReadableStream({
    start(controller) {
      controller.enqueue(encoder.encode(sseText(initialEvents)));
      signal?.addEventListener('abort', () => {
        try {
          controller.error(new DOMException('Aborted', 'AbortError'));
        } catch {
          // stream already closed
        }
      }, { once: true });
    },
  });
  return new Response(stream, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
}

async function waitUntil(check, timeoutMs = 1000) {
  const started = Date.now();
  while (!check()) {
    if (Date.now() - started > timeoutMs) throw Error('waitUntil timeout');
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

test('S160b: plain deepseek chat streams when onPartial is given and reports deltas with usage', async (t) => {
  const partials = [];
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    requests.push({ url, init });
    return sseResponse([
      deltaChunk({ role: 'assistant', content: '' }, null, 'deepseek-chat'),
      deltaChunk({ content: '你好' }),
      deltaChunk({ content: '，世界' }),
      deltaChunk({}, 'stop'),
      { choices: [], usage: { prompt_tokens: 12, completion_tokens: 6, prompt_cache_hit_tokens: 4 } },
      '[DONE]',
    ]);
  });
  const reply = await provide(deepseekJob, { ...deepseekCfg, onPartial: (text) => partials.push(text) }, '', new AbortController().signal);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].url, 'https://api.deepseek.com/chat/completions');
  const body = JSON.parse(requests[0].init.body);
  assert.equal(body.stream, true);
  assert.deepEqual(body.stream_options, { include_usage: true });
  assert.deepEqual(partials, ['你好', '你好，世界']);
  assert.equal(reply.text, '你好，世界');
  assert.equal(reply.model, 'deepseek-chat');
  assert.equal(reply.input, 12);
  assert.equal(reply.output, 6);
  assert.equal(reply.cacheRead, 4);
  assert.equal(reply.billing, 'api');
});

test('S160b: abort mid-stream keeps the text received so far and rethrows AbortError', async (t) => {
  const partials = [];
  t.mock.method(globalThis, 'fetch', async (url, init) => pendingStreamResponse([
    deltaChunk({ content: '前半段' }, null, 'deepseek-chat'),
  ], init.signal));
  const controller = new AbortController();
  const promise = provide(deepseekJob, { ...deepseekCfg, onPartial: (text) => partials.push(text) }, '', controller.signal);
  const settled = promise.then(() => null, (error) => error);
  await waitUntil(() => partials.includes('前半段'));
  controller.abort();
  const error = await settled;
  assert.equal(error?.name, 'AbortError');
  assert.equal(partials.at(-1), '前半段');
});

test('S160b: a 400 rejecting stream_options is retried once without it and still streams', async (t) => {
  const partials = [];
  const bodies = [];
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    bodies.push(JSON.parse(init.body));
    if (bodies.length === 1) {
      return new Response('{"error":{"message":"unknown stream_options"}}', {
        status: 400, headers: { 'Content-Type': 'application/json' },
      });
    }
    return sseResponse([
      deltaChunk({ content: '重试成功' }, 'stop', 'deepseek-chat'),
      { choices: [], usage: { prompt_tokens: 3, completion_tokens: 2 } },
      '[DONE]',
    ]);
  });
  const reply = await provide(deepseekJob, { ...deepseekCfg, onPartial: (text) => partials.push(text) }, '', undefined);
  assert.equal(bodies.length, 2);
  assert.equal(bodies[0].stream, true);
  assert.deepEqual(bodies[0].stream_options, { include_usage: true });
  assert.equal(bodies[1].stream, true);
  assert.equal('stream_options' in bodies[1], false);
  assert.deepEqual(partials, ['重试成功']);
  assert.equal(reply.text, '重试成功');
  assert.equal(reply.input, 3);
});

test('S160b: a server that ignores stream:true and answers JSON still works, and custom API gets onPartial', async (t) => {
  const partials = [];
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    requests.push({ url, init });
    return Response.json({
      model: 'model-a',
      choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: '没串流也成功' } }],
      usage: { prompt_tokens: 5, completion_tokens: 4 },
    });
  });
  const reply = await provide(customJob, { ...customCfg, onPartial: (text) => partials.push(text) }, '', undefined);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].url, 'https://tools.example.test/v1/chat/completions');
  assert.equal(requests[0].init.headers.Authorization, 'Bearer ' + key);
  const body = JSON.parse(requests[0].init.body);
  assert.equal(body.stream, true);
  assert.deepEqual(body.stream_options, { include_usage: true });
  assert.deepEqual(partials, []);
  assert.equal(reply.text, '没串流也成功');
  assert.equal(reply.model, 'model-a');
});

test('S160b: the tool loop streams tool_call deltas and the final answer with partial updates', async (t) => {
  const { tools, state } = fakeTools();
  const partials = [];
  const bodies = [];
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    bodies.push(JSON.parse(init.body));
    if (bodies.length === 1) {
      return sseResponse([
        deltaChunk({ role: 'assistant', tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name: 'view_target', arguments: '{"hw' } }] }, null, 'deepseek-chat'),
        deltaChunk({ tool_calls: [{ index: 0, function: { arguments: 'nd":"123"}' } }] }),
        deltaChunk({}, 'tool_calls'),
        { choices: [], usage: { prompt_tokens: 10, completion_tokens: 5 } },
        '[DONE]',
      ]);
    }
    return sseResponse([
      deltaChunk({ role: 'assistant', content: '看完' }, null, 'deepseek-chat'),
      deltaChunk({ content: '了' }),
      deltaChunk({}, 'stop'),
      { choices: [], usage: { prompt_tokens: 20, completion_tokens: 7 } },
      '[DONE]',
    ]);
  });
  const reply = await provide(deepseekJob, { ...deepseekCfg, onPartial: (text) => partials.push(text) }, '', undefined, tools);
  assert.equal(bodies.length, 2);
  assert.equal(bodies[0].stream, true);
  assert.equal(bodies[1].stream, true);
  assert.equal(bodies[1].messages.length, 4); // system, user, assistant(tool_calls), 1 tool result
  assert.deepEqual(bodies[1].messages[2].tool_calls, [call('call_1', 'view_target', '{"hwnd":"123"}')]);
  assert.equal(state.received.length, 1);
  assert.deepEqual(state.received[0].calls, [call('call_1', 'view_target', '{"hwnd":"123"}')]);
  assert.deepEqual(partials, ['看完', '看完了']);
  assert.equal(reply.text, '看完了');
  assert.equal(reply.model, 'deepseek-chat');
  assert.equal(reply.input, 30);
  assert.equal(reply.output, 12);
  assert.equal(state.stopCalls, 1);
});

test('S160b: after a S177 steer round the partial text joins both answer parts before an abort', async (t) => {
  const { tools } = fakeTools();
  const box = steerBox();
  const partials = [];
  let bodies = 0;
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    bodies += 1;
    if (bodies === 1) {
      assert.equal(box.writeUser('再补充一句'), true);
      return sseResponse([
        deltaChunk({ content: '第一段回答' }, 'stop', 'deepseek-chat'),
        { choices: [], usage: { prompt_tokens: 10, completion_tokens: 4 } },
        '[DONE]',
      ]);
    }
    return pendingStreamResponse([deltaChunk({ content: '第二段' }, null, 'deepseek-chat')], init.signal);
  });
  const controller = new AbortController();
  const promise = provide(deepseekJob,
    { ...deepseekCfg, steer: box.steer, onPartial: (text) => partials.push(text) },
    '', controller.signal, tools);
  const settled = promise.then(() => null, (error) => error);
  await waitUntil(() => partials.at(-1) === '第一段回答\n\n第二段');
  controller.abort();
  const error = await settled;
  assert.equal(error?.name, 'AbortError');
  assert.equal(bodies, 2);
  assert.equal(partials.at(-1), '第一段回答\n\n第二段');
});
