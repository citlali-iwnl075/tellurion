import type { ApiConnectionResult, ApiConnectionTest } from '../../../protocol/local.mjs';

import { apiEndpoint, customId, validKey, type CustomId } from '../../../protocol/apiEndpoint.mjs';

type Failure = 'DISPATCH_OFF' | 'AUTH' | 'TIMEOUT' | 'RATE_LIMITED' | 'NOT_FOUND' | 'NEED_MODEL' | 'BAD_URL' | 'BAD_FORMAT' | 'NETWORK';
const failure = (code: Failure) => ({ ok: false as const, code });
type Probe = { ok: true; data: ApiConnectionResult } | ReturnType<typeof failure>;
const modelName = (s: unknown): s is string => typeof s === 'string' && !!s &&
  Buffer.byteLength(s) <= 256 && !/[\s\p{Cc}]/u.test(s);

// Limit decompressed bytes too. Do not expose error pages, provider messages or arbitrary metadata.
async function readJson(response: Response) {
  const max = 2 * 1024 * 1024;
  const reader = response.body?.getReader();
  if (!reader) return null;
  const parts: Uint8Array[] = [];
  let bytes = 0;
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      bytes += chunk.value.byteLength;
      if (bytes > max) return null;
      parts.push(chunk.value);
    }
    try {
      return JSON.parse(Buffer.concat(parts).toString('utf8'));
    } catch {
      return null;
    }
  } finally {
    void reader.cancel().catch(() => {});
  }
}

export async function testConnection(
  value: unknown,
  lookup: (id: CustomId, url: string) => Promise<string | null>,
  fetcher = fetch,
  allowChat = true,
): Promise<Probe> {
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      Object.keys(value).some(k => !['baseUrl','partnerId','apiKey','model'].includes(k))) return failure('BAD_FORMAT');
  const { baseUrl, partnerId, apiKey, model } = value as ApiConnectionTest;
  const target = apiEndpoint(baseUrl);
  if (!target) return failure('BAD_URL');
  if ((partnerId !== undefined && !customId(partnerId)) || (model && !modelName(model)) ||
      (model !== undefined && typeof model !== 'string')) return failure('BAD_FORMAT');
  if (apiKey !== undefined && !validKey(apiKey)) return failure('AUTH');
  const signal = AbortSignal.timeout(12_000);
  try {
    const key = apiKey ?? (partnerId ? await lookup(partnerId, target.baseUrl) : null);
    if (!key && !target.local) return failure('AUTH');
    const request = async (chat: boolean) => {
      const response = await fetcher(target.baseUrl + (chat ? '/chat/completions' : '/models'), {
        method: chat ? 'POST' : 'GET', signal, redirect: 'error', credentials: 'omit',
        headers: {
          ...(key ? { Authorization: 'Bearer ' + key } : {}),
          ...(chat ? { 'Content-Type': 'application/json' } : {}),
        },
        body: chat ? JSON.stringify({ model, messages: [{ role: 'user', content: 'Reply OK' }], max_tokens: 4 }) : undefined,
      });
      if (!response.ok) void response.body?.cancel().catch(() => {});
      return response;
    };
    let response = await request(false);
    const chat = [404, 405, 501].includes(response.status);
    if (chat) {
      if (!allowChat) return failure('DISPATCH_OFF');
      if (!model) return failure('NEED_MODEL');
      response = await request(true);
    }
    if (!response.ok) {
      if ([401, 403].includes(response.status)) return failure('AUTH');
      if ([408, 504].includes(response.status)) return failure('TIMEOUT');
      if (response.status === 429) return failure('RATE_LIMITED');
      if (response.status === 404) return failure('NOT_FOUND');
      return failure(response.status >= 500 ? 'NETWORK' : 'BAD_FORMAT');
    }
    const json = await readJson(response);
    if (!json || json.error) return failure('BAD_FORMAT');
    if (chat && model) {
      const text = json.choices?.[0]?.message?.content;
      if (typeof text !== 'string' || !text.trim()) return failure('BAD_FORMAT');
      return { ok: true, data: { via: 'chat', models: [model] } };
    }
    if (!Array.isArray(json.data)) return failure('BAD_FORMAT');
    const models = new Set<string>();
    for (const row of json.data) {
      const id: unknown = row?.id;
      if (modelName(id) && id !== key && !(key && key.length >= 8 && id.includes(key))) models.add(id);
    }
    if (!models.size) return failure('BAD_FORMAT');
    return { ok: true, data: { via: 'models', models: [...models] } };
  } catch (err) {
    return failure(signal.aborted || (err instanceof Error && err.name === 'TimeoutError') ? 'TIMEOUT' : 'NETWORK');
  }
}
