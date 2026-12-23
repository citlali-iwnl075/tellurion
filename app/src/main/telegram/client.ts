// S417: Telegram Bot API 的最小客户端。
// - 只用全局 fetch（可注入），网址固定 https://api.telegram.org，redirect 一律用 'error'。
// - token 放在网址里，所以这里所有失败都只回固定代码；返回值、错误对象、日志都不带网址、token
//   或底层错误原文（不抛错、不保存 response 对象）。
// - 回应大小上限 1 MB（含长轮询）。

export const TELEGRAM_API_BASE = 'https://api.telegram.org';
export const TELEGRAM_POLL_TIMEOUT_SEC = 25;
export const TELEGRAM_ALLOWED_UPDATES: readonly string[] = ['message', 'callback_query'];
/** A sleeping laptop or a dead route must not leave a request hanging forever. */
export const TELEGRAM_POLL_DEADLINE_MS = 40_000;
export const TELEGRAM_CALL_DEADLINE_MS = 15_000;
export const MAX_RESPONSE_BYTES = 1024 * 1024;
/** Telegram 对 sendMessage 的文字上限。 */
export const MAX_SEND_TEXT = 4096;

export type TelegramErrorCode = 'UNAUTHORIZED' | 'RATE_LIMITED' | 'OFFLINE' | 'BAD_REPLY' | 'CONFLICT';

export type TelegramResult<T> =
  | { ok: true; data: T }
  | { ok: false; code: TelegramErrorCode; retryAfter?: number; aborted?: true };

export interface TelegramBotInfo {
  id: number;
  isBot: boolean;
  username: string | null;
  firstName: string | null;
}

/** 已经归一化、只留下配对／桥接会用到的字段的消息。 */
export interface TelegramMessage {
  messageId: number;
  chatId: number;
  chatType: string;
  userId: number | null;
  userIsBot: boolean;
  displayName: string;
  text: string | null;
  date: number;
  /** 转发的消息（forward_origin / forward_from / forward_from_chat / forward_sender_name 任一存在）。 */
  isForwarded: boolean;
  /** 以频道或匿名管理员身分发出（sender_chat 存在）。 */
  hasSenderChat: boolean;
}

export interface TelegramCallbackQuery {
  callbackQueryId: string;
  userId: number;
  userIsBot: boolean;
  chatId: number | null;
  chatType: string | null;
  messageId: number | null;
  data: string | null;
}

export type TelegramUpdate =
  | { updateId: number; message: TelegramMessage }
  | { updateId: number; callbackQuery: TelegramCallbackQuery }
  | { updateId: number; message?: undefined; callbackQuery?: undefined };

export interface TelegramSendButton {
  text: string;
  callbackData: string;
}

export interface TelegramSendInput {
  chatId: number;
  text: string;
  inlineButtons?: TelegramSendButton[];
  signal?: AbortSignal;
}

export interface TelegramUpdatesInput {
  offset?: number;
  signal?: AbortSignal;
}

export interface TelegramClient {
  getMe(signal?: AbortSignal): Promise<TelegramResult<TelegramBotInfo>>;
  getUpdates(input?: TelegramUpdatesInput): Promise<TelegramResult<TelegramUpdate[]>>;
  sendMessage(input: TelegramSendInput): Promise<TelegramResult<{ messageId: number }>>;
  answerCallbackQuery(input: { callbackQueryId: string; signal?: AbortSignal }): Promise<TelegramResult<true>>;
}

export interface TelegramClientOptions {
  token: string;
  /** 可注入；默认 globalThis.fetch。 */
  fetch?: typeof fetch;
  /** 可注入；默认 1 MiB。 */
  maxResponseBytes?: number;
}

const TOKEN_PATTERN = /^[A-Za-z0-9:_-]{1,256}$/;

/** 合法的 bot token 只含数字、冒号、字母数字与 _-；不合法就不发请求。 */
export function isValidTelegramToken(token: unknown): token is string {
  return typeof token === 'string' && TOKEN_PATTERN.test(token);
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function intOf(v: unknown): number | null {
  return typeof v === 'number' && Number.isSafeInteger(v) ? v : null;
}

function strOf(v: unknown): string | null {
  return typeof v === 'string' ? v : null;
}

interface RawUser {
  id: number;
  isBot: boolean;
  firstName: string;
  lastName: string;
  username: string | null;
}

function parseUser(v: unknown): RawUser | null {
  if (!isRecord(v)) return null;
  const id = intOf(v.id);
  if (id === null) return null;
  return {
    id,
    isBot: v.is_bot === true,
    firstName: strOf(v.first_name) ?? '',
    lastName: strOf(v.last_name) ?? '',
    username: strOf(v.username),
  };
}

function parseBotInfo(v: unknown): TelegramBotInfo | null {
  if (!isRecord(v)) return null;
  const id = intOf(v.id);
  if (id === null) return null;
  return {
    id,
    isBot: v.is_bot === true,
    username: strOf(v.username),
    firstName: strOf(v.first_name),
  };
}

function parseMessage(v: unknown): TelegramMessage | null {
  if (!isRecord(v)) return null;
  const messageId = intOf(v.message_id);
  const date = intOf(v.date);
  const chat = v.chat;
  if (messageId === null || date === null || !isRecord(chat)) return null;
  const chatId = intOf(chat.id);
  const chatType = strOf(chat.type);
  if (chatId === null || chatType === null) return null;
  let from: RawUser | null = null;
  if (v.from !== undefined && v.from !== null) {
    from = parseUser(v.from);
    if (!from) return null;
  }
  const displayName = from
    ? `${from.firstName} ${from.lastName}`.trim() || from.username || ''
    : (strOf(chat.title) ?? '').trim();
  const isForwarded =
    (v.forward_origin !== undefined && v.forward_origin !== null) ||
    (v.forward_from !== undefined && v.forward_from !== null) ||
    (v.forward_from_chat !== undefined && v.forward_from_chat !== null) ||
    strOf(v.forward_sender_name) !== null;
  return {
    messageId,
    chatId,
    chatType,
    userId: from ? from.id : null,
    userIsBot: from ? from.isBot : false,
    displayName,
    text: strOf(v.text),
    date,
    isForwarded,
    hasSenderChat: v.sender_chat !== undefined && v.sender_chat !== null,
  };
}

function parseCallbackQuery(v: unknown): TelegramCallbackQuery | null {
  if (!isRecord(v)) return null;
  const id = strOf(v.id);
  if (!id) return null;
  const from = parseUser(v.from);
  if (!from) return null;
  let chatId: number | null = null;
  let chatType: string | null = null;
  let messageId: number | null = null;
  if (v.message !== undefined && v.message !== null) {
    const msg = parseMessage(v.message);
    if (!msg) return null;
    chatId = msg.chatId;
    chatType = msg.chatType;
    messageId = msg.messageId;
  }
  return {
    callbackQueryId: id,
    userId: from.id,
    userIsBot: from.isBot,
    chatId,
    chatType,
    messageId,
    data: strOf(v.data),
  };
}

function parseUpdates(v: unknown): TelegramUpdate[] | null {
  if (!Array.isArray(v)) return null;
  const out: TelegramUpdate[] = [];
  for (const item of v) {
    const updateId = isRecord(item) ? intOf(item.update_id) : null;
    // Without an id there is nothing to acknowledge: skip it, the next id moves the offset past it.
    if (!isRecord(item) || updateId === null) continue;
    if (item.message !== undefined && item.message !== null) {
      const message = parseMessage(item.message);
      // One malformed update must still be acknowledged, or polling would fetch it forever.
      out.push(message ? { updateId, message } : { updateId });
      continue;
    }
    if (item.callback_query !== undefined && item.callback_query !== null) {
      const callbackQuery = parseCallbackQuery(item.callback_query);
      out.push(callbackQuery ? { updateId, callbackQuery } : { updateId });
      continue;
    }
    // 其它类型的 update（理论上不会来，因为 allowed_updates 只要两种）：照样回报，让 bridge 推进 offset。
    out.push({ updateId });
  }
  return out;
}

type BodyRead = { ok: true; value: unknown } | { ok: false; reason: 'TOO_LARGE' | 'READ_FAILED' | 'BAD_JSON' };

async function readJsonLimited(res: Response, limit: number): Promise<BodyRead> {
  const lenHeader = res.headers?.get?.('content-length');
  if (lenHeader) {
    const n = Number(lenHeader);
    if (Number.isFinite(n) && n > limit) {
      try {
        await res.body?.cancel?.();
      } catch {
        /* ignore */
      }
      return { ok: false, reason: 'TOO_LARGE' };
    }
  }
  let buf: Uint8Array;
  if (res.body && typeof res.body.getReader === 'function') {
    const reader = res.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value) continue;
        total += value.byteLength;
        if (total > limit) {
          try {
            await reader.cancel();
          } catch {
            /* ignore */
          }
          return { ok: false, reason: 'TOO_LARGE' };
        }
        chunks.push(value);
      }
    } catch {
      return { ok: false, reason: 'READ_FAILED' };
    }
    buf = new Uint8Array(total);
    let off = 0;
    for (const c of chunks) {
      buf.set(c, off);
      off += c.byteLength;
    }
  } else {
    let text: string;
    try {
      text = await res.text();
    } catch {
      return { ok: false, reason: 'READ_FAILED' };
    }
    buf = new TextEncoder().encode(text);
    if (buf.byteLength > limit) return { ok: false, reason: 'TOO_LARGE' };
  }
  try {
    return { ok: true, value: JSON.parse(new TextDecoder().decode(buf)) as unknown };
  } catch {
    return { ok: false, reason: 'BAD_JSON' };
  }
}

function retryAfterOf(body: unknown): number {
  if (isRecord(body) && isRecord(body.parameters)) {
    const ra = body.parameters.retry_after;
    if (typeof ra === 'number' && Number.isFinite(ra) && ra >= 0) return Math.ceil(ra);
  }
  return 1;
}

export function createTelegramClient(options: TelegramClientOptions): TelegramClient {
  const fetchImpl: typeof fetch = options.fetch ?? ((...args) => globalThis.fetch(...args));
  const limit = options.maxResponseBytes ?? MAX_RESPONSE_BYTES;
  const token = typeof options.token === 'string' ? options.token : '';
  const tokenOk = isValidTelegramToken(token);

  async function call<T>(
    method: string,
    params: Record<string, unknown>,
    parse: (result: unknown) => T | null,
    signal?: AbortSignal,
  ): Promise<TelegramResult<T>> {
    if (!tokenOk) return { ok: false, code: 'UNAUTHORIZED' };
    const url = `${TELEGRAM_API_BASE}/bot${token}/${method}`;
    const deadline = AbortSignal.timeout(method === 'getUpdates' ? TELEGRAM_POLL_DEADLINE_MS : TELEGRAM_CALL_DEADLINE_MS);
    let res: Response;
    try {
      res = await fetchImpl(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(params),
        redirect: 'error',
        signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
      });
    } catch {
      if (signal?.aborted) return { ok: false, code: 'OFFLINE', aborted: true };
      return { ok: false, code: 'OFFLINE' };
    }
    try {
      if (res.status === 401) {
        try {
          await res.body?.cancel?.();
        } catch {
          /* ignore */
        }
        return { ok: false, code: 'UNAUTHORIZED' };
      }
      if (res.status === 409) {
        try {
          await res.body?.cancel?.();
        } catch {
          /* ignore */
        }
        return { ok: false, code: 'CONFLICT' };
      }
      const read = await readJsonLimited(res, limit);
      const aborted = signal?.aborted === true;
      if (!read.ok) {
        if (read.reason === 'READ_FAILED') {
          return aborted ? { ok: false, code: 'OFFLINE', aborted: true } : { ok: false, code: 'OFFLINE' };
        }
        if (res.status === 429) return { ok: false, code: 'RATE_LIMITED', retryAfter: 1 };
        return { ok: false, code: 'BAD_REPLY' };
      }
      const body = read.value;
      if (res.status === 429) return { ok: false, code: 'RATE_LIMITED', retryAfter: retryAfterOf(body) };
      if (res.status < 200 || res.status >= 300) {
        if (res.status >= 500) return { ok: false, code: 'OFFLINE' };
        return { ok: false, code: 'BAD_REPLY' };
      }
      if (!isRecord(body) || body.ok !== true) return { ok: false, code: 'BAD_REPLY' };
      const data = parse(body.result);
      if (data === null) return { ok: false, code: 'BAD_REPLY' };
      return { ok: true, data };
    } catch {
      return aborted2(signal, 'BAD_REPLY');
    }
  }

  return {
    getMe(signal) {
      return call('getMe', {}, parseBotInfo, signal);
    },

    getUpdates(input) {
      const offset = input?.offset ?? 0;
      if (!Number.isSafeInteger(offset) || offset < 0) return Promise.resolve({ ok: false, code: 'BAD_REPLY' });
      return call(
        'getUpdates',
        { offset, timeout: TELEGRAM_POLL_TIMEOUT_SEC, allowed_updates: [...TELEGRAM_ALLOWED_UPDATES] },
        parseUpdates,
        input?.signal,
      );
    },

    sendMessage(input) {
      if (!Number.isSafeInteger(input.chatId) || input.chatId === 0) {
        return Promise.resolve({ ok: false, code: 'BAD_REPLY' });
      }
      if (typeof input.text !== 'string' || input.text.length === 0 || input.text.length > MAX_SEND_TEXT) {
        return Promise.resolve({ ok: false, code: 'BAD_REPLY' });
      }
      const params: Record<string, unknown> = { chat_id: input.chatId, text: input.text };
      if (input.inlineButtons && input.inlineButtons.length > 0) {
        if (input.inlineButtons.length > 100) return Promise.resolve({ ok: false, code: 'BAD_REPLY' });
        const rows: { text: string; callback_data: string }[][] = [];
        for (const b of input.inlineButtons) {
          if (typeof b.text !== 'string' || b.text.length === 0 || b.text.length > 64) {
            return Promise.resolve({ ok: false, code: 'BAD_REPLY' });
          }
          if (typeof b.callbackData !== 'string' || b.callbackData.length === 0 || b.callbackData.length > 64) {
            return Promise.resolve({ ok: false, code: 'BAD_REPLY' });
          }
          rows.push([{ text: b.text, callback_data: b.callbackData }]);
        }
        params.reply_markup = { inline_keyboard: rows };
      }
      return call(
        'sendMessage',
        params,
        (result) => {
          if (!isRecord(result)) return null;
          const messageId = intOf(result.message_id);
          return messageId === null ? null : { messageId };
        },
        input.signal,
      );
    },

    answerCallbackQuery(input) {
      if (typeof input.callbackQueryId !== 'string' || input.callbackQueryId.length === 0 || input.callbackQueryId.length > 128) {
        return Promise.resolve({ ok: false, code: 'BAD_REPLY' });
      }
      return call('answerCallbackQuery', { callback_query_id: input.callbackQueryId }, (result) => (result === true ? true : null), input.signal);
    },
  };
}

function aborted2(signal: AbortSignal | undefined, code: TelegramErrorCode): TelegramResult<never> {
  return signal?.aborted ? { ok: false, code, aborted: true } : { ok: false, code };
}
