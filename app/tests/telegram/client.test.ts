// @vitest-environment node
import { describe, expect, it } from 'vitest';
import {
  MAX_RESPONSE_BYTES,
  MAX_SEND_TEXT,
  TELEGRAM_ALLOWED_UPDATES,
  TELEGRAM_API_BASE,
  TELEGRAM_POLL_TIMEOUT_SEC,
  createTelegramClient,
  isValidTelegramToken,
  type TelegramMessage,
  type TelegramResult,
  type TelegramUpdate,
} from '../../src/main/telegram/client';

function messageOf(update: TelegramUpdate): TelegramMessage | undefined {
  return 'message' in update ? update.message : undefined;
}

// Obviously fake token; nothing here talks to the real Telegram.
const TOKEN = '123456:AAFakeTokenForTestsOnly_abc';
const HOST = 'api.telegram.org';
const ALLOWED_ERROR_KEYS = new Set(['ok', 'code', 'retryAfter', 'aborted']);

interface SeenCall {
  url: string;
  init: RequestInit;
}

function makeFetch(handler: (url: string, init: RequestInit) => Response | Promise<Response>) {
  const calls: SeenCall[] = [];
  const fn = (async (input: unknown, init?: RequestInit) => {
    const url = String(input);
    const resolved = init ?? {};
    calls.push({ url, init: resolved });
    return handler(url, resolved);
  }) as unknown as typeof fetch;
  return { fetch: fn, calls };
}

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });
}

function bodyOf(init: RequestInit): Record<string, unknown> {
  return JSON.parse(String(init.body)) as Record<string, unknown>;
}

function clientWith(handler: (url: string, init: RequestInit) => Response | Promise<Response>, maxResponseBytes?: number) {
  const f = makeFetch(handler);
  const client = createTelegramClient({ token: TOKEN, fetch: f.fetch, maxResponseBytes });
  return { client, calls: f.calls };
}

function opaque(result: unknown): string {
  return JSON.stringify(result);
}

function expectNoSecrets(result: unknown): void {
  const text = opaque(result);
  expect(text).not.toContain(TOKEN);
  expect(text).not.toContain('AAFakeToken');
  expect(text).not.toContain(HOST);
  expect(text).not.toContain('http');
  expect(text).not.toContain('bot' + TOKEN.slice(0, 6));
  if (result && typeof result === 'object') {
    for (const key of Object.keys(result as Record<string, unknown>)) {
      expect(ALLOWED_ERROR_KEYS.has(key)).toBe(true);
    }
  }
}

describe('telegram client constants', () => {
  it('pins the API base, poll timeout, allowed updates and response cap', () => {
    expect(TELEGRAM_API_BASE).toBe('https://api.telegram.org');
    expect(TELEGRAM_POLL_TIMEOUT_SEC).toBe(25);
    expect(TELEGRAM_ALLOWED_UPDATES).toEqual(['message', 'callback_query']);
    expect(MAX_RESPONSE_BYTES).toBe(1024 * 1024);
    expect(MAX_SEND_TEXT).toBe(4096);
  });

  it('validates token shape', () => {
    expect(isValidTelegramToken(TOKEN)).toBe(true);
    expect(isValidTelegramToken('')).toBe(false);
    expect(isValidTelegramToken('has space')).toBe(false);
    expect(isValidTelegramToken('slash/inside')).toBe(false);
    expect(isValidTelegramToken('a'.repeat(257))).toBe(false);
    expect(isValidTelegramToken(123 as unknown as string)).toBe(false);
  });
});

describe('telegram client getMe', () => {
  it('posts to <base>/bot<token>/getMe with JSON headers and redirect:error', async () => {
    const { client, calls } = clientWith(() =>
      jsonResponse({ ok: true, result: { id: 42, is_bot: true, first_name: 'Tell', username: 'tell_bot' } }),
    );
    const res = await client.getMe();
    expect(res).toEqual({ ok: true, data: { id: 42, isBot: true, username: 'tell_bot', firstName: 'Tell' } });
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe(`${TELEGRAM_API_BASE}/bot${TOKEN}/getMe`);
    expect(calls[0].init.method).toBe('POST');
    expect(calls[0].init.redirect).toBe('error');
    expect((calls[0].init.headers as Record<string, string>)['content-type']).toBe('application/json');
  });

  it('rejects a malformed token locally without calling fetch', async () => {
    let called = 0;
    const client = createTelegramClient({
      token: 'bad token with spaces',
      fetch: (async () => {
        called += 1;
        return jsonResponse({ ok: true, result: {} });
      }) as unknown as typeof fetch,
    });
    const res = await client.getMe();
    expect(res).toEqual({ ok: false, code: 'UNAUTHORIZED' });
    expect(called).toBe(0);
    expectNoSecrets(res);
  });

  it('maps a 401 to UNAUTHORIZED', async () => {
    const { client } = clientWith(() => jsonResponse({ ok: false, error_code: 401, description: 'Unauthorized' }, 401));
    const res = await client.getMe();
    expect(res).toEqual({ ok: false, code: 'UNAUTHORIZED' });
    expectNoSecrets(res);
  });

  it('maps a 409 to CONFLICT', async () => {
    const { client } = clientWith(() =>
      jsonResponse({ ok: false, error_code: 409, description: 'terminated by other getUpdates request' }, 409),
    );
    const res = await client.getUpdates({});
    expect(res).toEqual({ ok: false, code: 'CONFLICT' });
    expectNoSecrets(res);
  });

  it('maps a bad getMe payload to BAD_REPLY', async () => {
    const { client } = clientWith(() => jsonResponse({ ok: true, result: { id: 'nope' } }));
    const res = await client.getMe();
    expect(res).toEqual({ ok: false, code: 'BAD_REPLY' });
    expectNoSecrets(res);
  });
});

describe('telegram client getUpdates', () => {
  it('sends long-poll timeout 25s and only message + callback_query updates', async () => {
    const { client, calls } = clientWith(() => jsonResponse({ ok: true, result: [] }));
    const res = await client.getUpdates({ offset: 7 });
    expect(res).toEqual({ ok: true, data: [] });
    expect(calls[0].url).toBe(`${TELEGRAM_API_BASE}/bot${TOKEN}/getUpdates`);
    const body = bodyOf(calls[0].init);
    expect(body.timeout).toBe(25);
    expect(body.allowed_updates).toEqual(['message', 'callback_query']);
    expect(body.offset).toBe(7);
  });

  it('defaults offset to 0 and still pins timeout/allowed_updates', async () => {
    const { client, calls } = clientWith(() => jsonResponse({ ok: true, result: [] }));
    await client.getUpdates();
    const body = bodyOf(calls[0].init);
    expect(body.offset).toBe(0);
    expect(body.timeout).toBe(25);
    expect(body.allowed_updates).toEqual(['message', 'callback_query']);
  });

  it('rejects a negative or non-integer offset without calling fetch', async () => {
    const { client, calls } = clientWith(() => jsonResponse({ ok: true, result: [] }));
    expect(await client.getUpdates({ offset: -1 })).toEqual({ ok: false, code: 'BAD_REPLY' });
    expect(await client.getUpdates({ offset: 1.5 })).toEqual({ ok: false, code: 'BAD_REPLY' });
    expect(await client.getUpdates({ offset: Number.NaN })).toEqual({ ok: false, code: 'BAD_REPLY' });
    expect(calls).toHaveLength(0);
  });

  it('parses private messages, callbacks, forwards and unknown update kinds', async () => {
    const { client } = clientWith(() =>
      jsonResponse({
        ok: true,
        result: [
          {
            update_id: 100,
            message: {
              message_id: 9,
              date: 1700000000,
              chat: { id: 111, type: 'private', title: 'ignored title' },
              from: { id: 222, is_bot: false, first_name: 'Alice', last_name: 'Lee', username: 'alice' },
              text: 'hello',
            },
          },
          {
            update_id: 101,
            message: {
              message_id: 10,
              date: 1700000001,
              chat: { id: -1001, type: 'supergroup', title: 'Group' },
              from: { id: 333, is_bot: true, first_name: 'Bot' },
              text: 'from bot',
            },
          },
          {
            update_id: 102,
            message: {
              message_id: 11,
              date: 1700000002,
              chat: { id: 111, type: 'private' },
              from: { id: 222, is_bot: false, first_name: 'Alice' },
              text: 'fw',
              forward_origin: { type: 'user' },
            },
          },
          {
            update_id: 103,
            message: {
              message_id: 12,
              date: 1700000003,
              chat: { id: -1002, type: 'channel', title: 'Chan' },
              sender_chat: { id: -1002, type: 'channel', title: 'Chan' },
              text: 'as channel',
            },
          },
          {
            update_id: 104,
            callback_query: {
              id: 'cq-9',
              from: { id: 222, is_bot: false, first_name: 'Alice' },
              message: { message_id: 55, date: 1700000004, chat: { id: 111, type: 'private' } },
              data: 'btn-abc',
            },
          },
          { update_id: 105, edited_message: { message_id: 13, chat: { id: 111, type: 'private' } } },
        ],
      }),
    );
    const res = await client.getUpdates({ offset: 100 });
    if (!res.ok) throw new Error('expected ok');
    expect(res.data).toHaveLength(6);
    expect(res.data[0]).toEqual({
      updateId: 100,
      message: {
        messageId: 9,
        chatId: 111,
        chatType: 'private',
        userId: 222,
        userIsBot: false,
        displayName: 'Alice Lee',
        text: 'hello',
        date: 1700000000,
        isForwarded: false,
        hasSenderChat: false,
      },
    });
    expect(res.data[1]).toEqual({
      updateId: 101,
      message: {
        messageId: 10,
        chatId: -1001,
        chatType: 'supergroup',
        userId: 333,
        userIsBot: true,
        displayName: 'Bot',
        text: 'from bot',
        date: 1700000001,
        isForwarded: false,
        hasSenderChat: false,
      },
    });
    const fw = messageOf(res.data[2]);
    expect(fw?.isForwarded).toBe(true);
    const senderChat = messageOf(res.data[3]);
    expect(senderChat?.hasSenderChat).toBe(true);
    expect(senderChat?.userId).toBeNull();
    expect(res.data[4]).toEqual({
      updateId: 104,
      callbackQuery: {
        callbackQueryId: 'cq-9',
        userId: 222,
        userIsBot: false,
        chatId: 111,
        chatType: 'private',
        messageId: 55,
        data: 'btn-abc',
      },
    });
    // Unknown update kinds are kept (without details) so the offset can still advance.
    expect(res.data[5]).toEqual({ updateId: 105 });
  });

  it('falls back to chat title when no display name is available', async () => {
    const { client } = clientWith(() =>
      jsonResponse({
        ok: true,
        result: [
          {
            update_id: 1,
            message: {
              message_id: 2,
              date: 3,
              chat: { id: -1001, type: 'group', title: 'Team' },
            },
          },
        ],
      }),
    );
    const res = await client.getUpdates({});
    if (!res.ok) throw new Error('expected ok');
    const m = messageOf(res.data[0]);
    expect(m?.displayName).toBe('Team');
    expect(m?.text).toBeNull();
    expect(m?.userId).toBeNull();
  });

  it('keeps the id of an unparsable update, so polling can move past it', async () => {
    const { client } = clientWith(() =>
      jsonResponse({ ok: true, result: [{ update_id: 1, message: { message_id: 2, chat: { id: 1, type: 'private' } } }, { update_id: 2, callback_query: {} }, 'junk'] }),
    );
    const res = await client.getUpdates({});
    expect(res).toEqual({ ok: true, data: [{ updateId: 1 }, { updateId: 2 }] });
  });

  it('gives up on a request that never answers', async () => {
    const real = AbortSignal.timeout;
    const deadlines: number[] = [];
    AbortSignal.timeout = (ms) => {
      deadlines.push(ms);
      return AbortSignal.abort();
    };
    try {
      const { client } = clientWith(((_url: string, init: RequestInit) => {
        if (init.signal?.aborted) throw new Error('aborted');
        return jsonResponse({ ok: true, result: [] });
      }) as never);
      expect(await client.getUpdates({ signal: new AbortController().signal })).toEqual({ ok: false, code: 'OFFLINE' });
      expect(await client.getMe()).toEqual({ ok: false, code: 'OFFLINE' });
      expect(deadlines).toEqual([40_000, 15_000]);
    } finally {
      AbortSignal.timeout = real;
    }
  });

  it('maps 429 to RATE_LIMITED with retryFrom parameters and defaults to 1', async () => {
    const first = clientWith(() =>
      jsonResponse({ ok: false, error_code: 429, description: 'Too Many Requests', parameters: { retry_after: 7 } }, 429),
    );
    expect(await first.client.getUpdates({})).toEqual({ ok: false, code: 'RATE_LIMITED', retryAfter: 7 });

    const second = clientWith(() => jsonResponse({ ok: false, error_code: 429 }, 429));
    expect(await second.client.getUpdates({})).toEqual({ ok: false, code: 'RATE_LIMITED', retryAfter: 1 });

    const weird = clientWith(() =>
      jsonResponse({ ok: false, error_code: 429, parameters: { retry_after: 'soon' } }, 429),
    );
    expect(await weird.client.getUpdates({})).toEqual({ ok: false, code: 'RATE_LIMITED', retryAfter: 1 });
  });
});

describe('telegram client failure mapping', () => {
  it('maps a thrown fetch to OFFLINE and flags aborts', async () => {
    const failing = makeFetch(() => {
      throw new TypeError('fetch failed: ' + TOKEN);
    });
    const client = createTelegramClient({ token: TOKEN, fetch: failing.fetch });
    const res = await client.getMe();
    expect(res).toEqual({ ok: false, code: 'OFFLINE' });
    expectNoSecrets(res);

    const controller = new AbortController();
    controller.abort();
    const aborted = makeFetch(() => {
      throw new DOMException('aborted', 'AbortError');
    });
    const client2 = createTelegramClient({ token: TOKEN, fetch: aborted.fetch });
    const res2 = await client2.getUpdates({ signal: controller.signal });
    expect(res2).toEqual({ ok: false, code: 'OFFLINE', aborted: true });
    expectNoSecrets(res2);
  });

  it('maps redirect rejections (redirect:error) to OFFLINE', async () => {
    const f = makeFetch((_url, init) => {
      if (init.redirect !== 'error') throw new Error('expected redirect:error');
      throw new TypeError('unexpected redirect');
    });
    const client = createTelegramClient({ token: TOKEN, fetch: f.fetch });
    const res = await client.sendMessage({ chatId: 111, text: 'hi' });
    expect(res).toEqual({ ok: false, code: 'OFFLINE' });
    expectNoSecrets(res);
  });

  it('maps 5xx to OFFLINE and other non-2xx to BAD_REPLY', async () => {
    const bad = clientWith(() => jsonResponse({ ok: false, error_code: 502 }, 502));
    expect(await bad.client.getMe()).toEqual({ ok: false, code: 'OFFLINE' });
    const bad2 = clientWith(() => jsonResponse({ ok: false, error_code: 400, description: 'bad ' + TOKEN }, 400));
    expect(await bad2.client.getMe()).toEqual({ ok: false, code: 'BAD_REPLY' });
    interface Res {
      r: TelegramResult<unknown>;
    }
    const seen: Res = { r: await bad2.client.getMe() };
    expectNoSecrets(seen.r);
  });

  it('maps bad JSON, ok:false and structurally wrong results to BAD_REPLY', async () => {
    const notJson = clientWith(() => new Response('<html>' + TOKEN + '</html>', { status: 200 }));
    expect(await notJson.client.getMe()).toEqual({ ok: false, code: 'BAD_REPLY' });

    const okFalse = clientWith(() => jsonResponse({ ok: false, result: { id: 1 } }));
    expect(await okFalse.client.getMe()).toEqual({ ok: false, code: 'BAD_REPLY' });

    const noResult = clientWith(() => jsonResponse({ ok: true }));
    expect(await noResult.client.getMe()).toEqual({ ok: false, code: 'BAD_REPLY' });

    const arrayResult = clientWith(() => jsonResponse({ ok: true, result: { id: 1 } }));
    expect(await arrayResult.client.getUpdates({})).toEqual({ ok: false, code: 'BAD_REPLY' });
  });

  it('rejects responses over the 1 MB cap (streaming body) with BAD_REPLY', async () => {
    const huge = JSON.stringify({ ok: true, result: { pad: 'a'.repeat(MAX_RESPONSE_BYTES) } });
    expect(huge.length).toBeGreaterThan(MAX_RESPONSE_BYTES);
    const { client } = clientWith(() => new Response(huge, { status: 200 }));
    const res = await client.getUpdates({});
    expect(res).toEqual({ ok: false, code: 'BAD_REPLY' });
    expectNoSecrets(res);
  });

  it('rejects an over-cap Content-Length before reading, and a 429 that is too big stays RATE_LIMITED', async () => {
    let reads = 0;
    const fakeRes = {
      status: 200,
      headers: new Headers({ 'content-length': String(MAX_RESPONSE_BYTES + 1) }),
      body: {
        getReader() {
          reads += 1;
          throw new Error('should not read');
        },
      },
      text: async () => {
        reads += 1;
        return '';
      },
    } as unknown as Response;
    const { client } = clientWith(() => fakeRes);
    expect(await client.getUpdates({})).toEqual({ ok: false, code: 'BAD_REPLY' });
    expect(reads).toBe(0);

    const tooBig429 = {
      status: 429,
      headers: new Headers({ 'content-length': String(MAX_RESPONSE_BYTES + 1) }),
      body: null,
      text: async () => '',
    } as unknown as Response;
    const c429 = clientWith(() => tooBig429);
    expect(await c429.client.getUpdates({})).toEqual({ ok: false, code: 'RATE_LIMITED', retryAfter: 1 });
  });

  it('handles a custom cap and body-less responses via text()', async () => {
    const small = {
      status: 200,
      headers: new Headers(),
      body: null,
      text: async () => JSON.stringify({ ok: true, result: { id: 5, is_bot: true, first_name: 'T' } }),
    } as unknown as Response;
    const okClient = clientWith(() => small, 4096);
    expect(await okClient.client.getMe()).toEqual({
      ok: true,
      data: { id: 5, isBot: true, username: null, firstName: 'T' },
    });

    const big = {
      status: 200,
      headers: new Headers(),
      body: null,
      text: async () => 'x'.repeat(200),
    } as unknown as Response;
    const capped = clientWith(() => big, 100);
    expect(await capped.client.getMe()).toEqual({ ok: false, code: 'BAD_REPLY' });
  });
});

describe('telegram client sendMessage', () => {
  it('sends plain text without parse_mode and returns messageId', async () => {
    const { client, calls } = clientWith(() =>
      jsonResponse({ ok: true, result: { message_id: 777, date: 1, chat: { id: 111, type: 'private' } } }),
    );
    const res = await client.sendMessage({ chatId: 111, text: '*not markdown*' });
    expect(res).toEqual({ ok: true, data: { messageId: 777 } });
    const body = bodyOf(calls[0].init);
    expect(body.chat_id).toBe(111);
    expect(body.text).toBe('*not markdown*');
    expect('parse_mode' in body).toBe(false);
    expect('reply_markup' in body).toBe(false);
  });

  it('puts each inline button on its own row and uses callback_data', async () => {
    const { client, calls } = clientWith(() =>
      jsonResponse({ ok: true, result: { message_id: 778, date: 1, chat: { id: 111, type: 'private' } } }),
    );
    const res = await client.sendMessage({
      chatId: 111,
      text: 'pick',
      inlineButtons: [
        { text: 'A', callbackData: 'id-a' },
        { text: 'B', callbackData: 'id-b' },
      ],
    });
    expect(res).toEqual({ ok: true, data: { messageId: 778 } });
    const body = bodyOf(calls[0].init) as { reply_markup: { inline_keyboard: unknown } };
    expect(body.reply_markup).toEqual({
      inline_keyboard: [[{ text: 'A', callback_data: 'id-a' }], [{ text: 'B', callback_data: 'id-b' }]],
    });
    expect('parse_mode' in body).toBe(false);
  });

  it('validates arguments locally and never calls fetch on bad input', async () => {
    const { client, calls } = clientWith(() => jsonResponse({ ok: true, result: { message_id: 1 } }));
    expect(await client.sendMessage({ chatId: 0, text: 'x' })).toEqual({ ok: false, code: 'BAD_REPLY' });
    expect(await client.sendMessage({ chatId: 1.5, text: 'x' })).toEqual({ ok: false, code: 'BAD_REPLY' });
    expect(await client.sendMessage({ chatId: 111, text: '' })).toEqual({ ok: false, code: 'BAD_REPLY' });
    expect(await client.sendMessage({ chatId: 111, text: 'a'.repeat(MAX_SEND_TEXT + 1) })).toEqual({
      ok: false,
      code: 'BAD_REPLY',
    });
    expect(
      await client.sendMessage({ chatId: 111, text: 'x', inlineButtons: [{ text: 'a'.repeat(65), callbackData: 'id' }] }),
    ).toEqual({ ok: false, code: 'BAD_REPLY' });
    expect(
      await client.sendMessage({ chatId: 111, text: 'x', inlineButtons: [{ text: 'a', callbackData: '' }] }),
    ).toEqual({ ok: false, code: 'BAD_REPLY' });
    expect(
      await client.sendMessage({ chatId: 111, text: 'x', inlineButtons: [{ text: 'a', callbackData: 'c'.repeat(65) }] }),
    ).toEqual({ ok: false, code: 'BAD_REPLY' });
    const tooMany = Array.from({ length: 101 }, (_, i) => ({ text: `b${i}`, callbackData: `id-${i}` }));
    expect(await client.sendMessage({ chatId: 111, text: 'x', inlineButtons: tooMany })).toEqual({
      ok: false,
      code: 'BAD_REPLY',
    });
    expect(calls).toHaveLength(0);
    // Boundary: exactly 4096 chars and exactly 100 buttons are accepted.
    expect(await client.sendMessage({ chatId: 111, text: 'a'.repeat(MAX_SEND_TEXT) })).toEqual({
      ok: true,
      data: { messageId: 1 },
    });
    const hundred = tooMany.slice(0, 100);
    expect(await client.sendMessage({ chatId: 111, text: 'x', inlineButtons: hundred }).then((r) => r.ok)).toBe(true);
  });

  it('maps a sendMessage 429 with retry_after', async () => {
    const { client } = clientWith(() =>
      jsonResponse({ ok: false, error_code: 429, parameters: { retry_after: 12 } }, 429),
    );
    const res = await client.sendMessage({ chatId: 111, text: 'hi' });
    expect(res).toEqual({ ok: false, code: 'RATE_LIMITED', retryAfter: 12 });
    expectNoSecrets(res);
  });

  it('maps a 200 with ok:true but no message_id to BAD_REPLY', async () => {
    const { client } = clientWith(() => jsonResponse({ ok: true, result: { date: 1 } }));
    expect(await client.sendMessage({ chatId: 111, text: 'hi' })).toEqual({ ok: false, code: 'BAD_REPLY' });
  });
});

describe('telegram client answerCallbackQuery', () => {
  it('posts the id and expects result === true', async () => {
    const { client, calls } = clientWith(() => jsonResponse({ ok: true, result: true }));
    expect(await client.answerCallbackQuery({ callbackQueryId: 'cq-1' })).toEqual({ ok: true, data: true });
    expect(calls[0].url).toBe(`${TELEGRAM_API_BASE}/bot${TOKEN}/answerCallbackQuery`);
    expect(bodyOf(calls[0].init)).toEqual({ callback_query_id: 'cq-1' });
  });

  it('validates the id locally and rejects non-true results', async () => {
    const { client, calls } = clientWith(() => jsonResponse({ ok: true, result: true }));
    expect(await client.answerCallbackQuery({ callbackQueryId: '' })).toEqual({ ok: false, code: 'BAD_REPLY' });
    expect(await client.answerCallbackQuery({ callbackQueryId: 'c'.repeat(129) })).toEqual({
      ok: false,
      code: 'BAD_REPLY',
    });
    expect(calls).toHaveLength(0);

    const notTrue = clientWith(() => jsonResponse({ ok: true, result: 'true' }));
    expect(await notTrue.client.answerCallbackQuery({ callbackQueryId: 'cq-1' })).toEqual({
      ok: false,
      code: 'BAD_REPLY',
    });
  });
});

describe('telegram client never leaks the token or url', () => {
  it('keeps every error result opaque across all failure modes', async () => {
    const scenarios: Array<() => Response | Promise<Response>> = [
      () => jsonResponse({ ok: false, description: TOKEN }, 401),
      () => jsonResponse({ ok: false, description: TOKEN }, 409),
      () => jsonResponse({ ok: false, description: TOKEN, parameters: { retry_after: 3 } }, 429),
      () => jsonResponse({ ok: false, description: 'bad ' + TOKEN }, 400),
      () => jsonResponse({ ok: false, description: TOKEN }, 500),
      () => new Response(TOKEN, { status: 200 }),
      () => {
        throw new Error('network down for ' + `${TELEGRAM_API_BASE}/bot${TOKEN}/getMe`);
      },
    ];
    for (const scenario of scenarios) {
      const { client } = clientWith(scenario);
      const results = [
        await client.getMe(),
        await client.getUpdates({}),
        await client.sendMessage({ chatId: 1, text: 'hi' }),
        await client.answerCallbackQuery({ callbackQueryId: 'cq' }),
      ];
      for (const r of results) expectNoSecrets(r);
    }
  });
});
