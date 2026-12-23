// S160b: OpenAI-compatible /chat/completions request shared by the plain API path (providers.mjs)
// and the tool loop (apiToolLoop.mjs).
//
// When `onPartial` is a function the request is sent with stream:true (+ stream_options.include_usage)
// so a run interrupted mid-answer can still hand over the text received so far (onPartial(text) is
// called after every content delta with the full text accumulated so far). Without `onPartial` the
// request stays non-streaming, exactly like before.
//
// SSE replies are folded back into one chat.completion-shaped JSON string so both callers keep
// their existing validation (parseReply / the tool loop's finish_reason and message checks). A
// plain JSON body (server ignored stream:true or non-streaming mode) is returned unchanged.

const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;

const isRecord = (value) => typeof value === 'object' && value !== null && !Array.isArray(value);

async function cancelBody(res) {
  try {
    await res?.body?.cancel();
  } catch {
    // ignore cancel errors; the request already failed or is being retried
  }
}

async function post(baseUrl, headers, body, signal, beforeRequest) {
  // Re-check the destination and permissions even on a compatibility retry.
  if (beforeRequest) await beforeRequest(baseUrl);
  return fetch(baseUrl + '/chat/completions', {
    method: 'POST',
    signal,
    redirect: 'error',
    credentials: 'omit',
    headers,
    body: JSON.stringify(body),
  });
}

async function readText(res) {
  const chunks = [];
  let size = 0;
  for await (const data of res.body) {
    size += data.length ?? data.byteLength ?? 0;
    if (size > MAX_RESPONSE_BYTES) throw Error('TOO_LARGE');
    chunks.push(Buffer.from(data));
  }
  return Buffer.concat(chunks).toString('utf8');
}

async function readSse(res, onPartial) {
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let size = 0;
  let text = '';
  let finish = null;
  let model;
  let usage = null;
  let sawDone = false;
  const calls = new Map();

  const applyLine = (rawLine) => {
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
    if (!line || line.startsWith(':')) return;
    if (!line.startsWith('data:')) return;
    const payload = line.slice(5).trim();
    if (!payload) return;
    if (payload === '[DONE]') {
      sawDone = true;
      return;
    }
    let chunk;
    try {
      chunk = JSON.parse(payload);
    } catch {
      throw Error('INVALID_REPLY');
    }
    if (!isRecord(chunk)) throw Error('INVALID_REPLY');
    if (chunk.error || chunk.is_error) throw Error('PROVIDER_FAILED');
    if (typeof chunk.model === 'string' && chunk.model) model = chunk.model;
    if (isRecord(chunk.usage)) usage = chunk.usage;
    const choice = Array.isArray(chunk.choices) ? chunk.choices[0] : undefined;
    if (!isRecord(choice)) return;
    if (typeof choice.finish_reason === 'string' && choice.finish_reason) finish = choice.finish_reason;
    const delta = isRecord(choice.delta) ? choice.delta : null;
    if (!delta) return;
    if (typeof delta.content === 'string' && delta.content.length > 0) {
      text += delta.content;
      if (typeof onPartial === 'function') {
        try {
          onPartial(text);
        } catch {
          // partial updates are best effort; never break the stream because of a caller error
        }
      }
    }
    if (Array.isArray(delta.tool_calls)) {
      for (const part of delta.tool_calls) {
        if (!isRecord(part)) continue;
        const index = Number.isInteger(part.index) ? part.index : 0;
        let call = calls.get(index);
        if (!call) {
          call = { id: '', type: 'function', function: { name: '', arguments: '' } };
          calls.set(index, call);
        }
        if (!call.id && typeof part.id === 'string' && part.id) call.id = part.id;
        if (typeof part.type === 'string' && part.type) call.type = part.type;
        const fn = isRecord(part.function) ? part.function : null;
        if (fn) {
          if (!call.function.name && typeof fn.name === 'string' && fn.name) call.function.name = fn.name;
          if (typeof fn.arguments === 'string' && fn.arguments) call.function.arguments += fn.arguments;
        }
      }
    }
  };

  try {
    while (!sawDone) {
      const { value, done } = await reader.read();
      if (done) break;
      if (!value) continue;
      size += value.byteLength ?? value.length ?? 0;
      if (size > MAX_RESPONSE_BYTES) throw Error('TOO_LARGE');
      buffer += decoder.decode(value, { stream: true });
      let cut;
      while (!sawDone && (cut = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, cut);
        buffer = buffer.slice(cut + 1);
        applyLine(line);
      }
    }
    if (!sawDone && buffer.length > 0) {
      buffer += decoder.decode();
      applyLine(buffer);
    }
  } finally {
    try {
      await reader.cancel();
    } catch {
      // stream already closed or errored
    }
  }

  const message = { role: 'assistant', content: text };
  if (calls.size > 0) {
    message.tool_calls = [...calls.entries()].sort((a, b) => a[0] - b[0]).map(([, call]) => call);
  }
  return JSON.stringify({
    ...(model ? { model } : {}),
    choices: [{ finish_reason: finish, message }],
    ...(usage ? { usage } : {}),
  });
}

export async function openaiChatReply({ baseUrl, headers, body, signal, onPartial, beforeRequest }) {
  const streaming = typeof onPartial === 'function';
  let res;
  if (!streaming) {
    res = await post(baseUrl, headers, { ...body, stream: false }, signal, beforeRequest);
  } else {
    res = await post(baseUrl, headers, { ...body, stream: true, stream_options: { include_usage: true } }, signal, beforeRequest);
    if (res.status === 400) {
      // Some OpenAI-compatible servers reject stream_options; retry once without it (still streaming).
      await cancelBody(res);
      res = await post(baseUrl, headers, { ...body, stream: true }, signal, beforeRequest);
    }
  }
  if (!res.ok || !res.body) {
    await cancelBody(res);
    throw res.status===401 ? Object.assign(Error('API_FAILED'),{signedOut:true}) : Error('API_FAILED');
  }
  const contentType = String(res.headers?.get?.('content-type') ?? '').toLowerCase();
  if (streaming && contentType.includes('text/event-stream')) return await readSse(res, onPartial);
  return await readText(res);
}
