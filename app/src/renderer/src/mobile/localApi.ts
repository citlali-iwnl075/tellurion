// S413 (#92): chat with an API service straight from this device, without the computer.
// The key goes to the system keystore through the native bridge and never comes back here;
// conversations stay in this app's own storage.
import type { PhoneBridge } from './link';

export type ApiBridge = PhoneBridge & Required<Pick<PhoneBridge, 'apiKey' | 'apiRequest' | 'apiStop' | 'addListener'>>;
export type LocalService = { baseUrl: string; model: string };
export type LocalMessage = { role: 'user' | 'assistant'; text: string; at: number; cut?: 'stopped' | 'failed' };
export type LocalChat = { id: string; at: number; messages: LocalMessage[] };
export type ChatError = 'offline' | 'key' | 'balance' | 'busy' | 'model' | 'service';

export const DEEPSEEK: LocalService = { baseUrl: 'https://api.deepseek.com', model: 'deepseek-flash' };
const SERVICE = 'tellurion.local.service';
const CHAT = 'tellurion.local.chat.';
const HISTORY_CHARS = 60_000;

export function apiBridge(bridge: PhoneBridge | undefined): ApiBridge | null {
  return bridge?.apiKey && bridge.apiRequest && bridge.apiStop && bridge.addListener ? bridge as ApiBridge : null;
}

/** Same address rules as the native side; undefined when it cannot be used. */
export function cleanBase(input: string): string | undefined {
  const base = input.trim().replace(/\/+$/, '');
  if (base.length > 2048 || !/^https:\/\/[A-Za-z0-9.\-[\]:]+(\/[A-Za-z0-9._~\-/]*)?$/.test(base)) return undefined;
  try {
    const url = new URL(base);
    return url.hostname && !url.username ? base : undefined;
  } catch { return undefined; }
}

export function loadService(): LocalService {
  try {
    const row = JSON.parse(localStorage.getItem(SERVICE) ?? 'null');
    if (typeof row?.model === 'string' && row.model && cleanBase(row.baseUrl) === row.baseUrl) return { baseUrl: row.baseUrl, model: row.model };
  } catch { /* use the default */ }
  return DEEPSEEK;
}
export function saveService(service: LocalService) { localStorage.setItem(SERVICE, JSON.stringify(service)); }

function readChat(key: string): LocalChat | null {
  try {
    const row = JSON.parse(localStorage.getItem(key) ?? 'null') as LocalChat;
    return row && CHAT + row.id === key && Number.isFinite(row.at) && Array.isArray(row.messages) && row.messages.length > 0 &&
      row.messages.every((m) => (m.role === 'user' || m.role === 'assistant') && typeof m.text === 'string') ? row : null;
  } catch { return null; }
}
export function loadChats(): LocalChat[] {
  const keys = Array.from({ length: localStorage.length }, (_, i) => localStorage.key(i)!).filter((k) => k.startsWith(CHAT));
  return keys.flatMap((k) => readChat(k) ?? []).sort((a, b) => b.at - a.at);
}
/** Throws when the device refuses to store it, so the screen can say so. */
export function saveChat(chat: LocalChat) { localStorage.setItem(CHAT + chat.id, JSON.stringify(chat)); }
export function deleteChat(id: string) { localStorage.removeItem(CHAT + id); }

/** The newest messages that fit, always starting with one from the user. */
export function historyFor(messages: readonly LocalMessage[]) {
  const out: { role: LocalMessage['role']; content: string }[] = [];
  let room = HISTORY_CHARS;
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const { role, text } = messages[i];
    if (!text) continue;
    room -= text.length;
    if (room < 0 && out.length > 0) break;
    out.unshift({ role, content: text });
  }
  while (out[0]?.role === 'assistant') out.shift();
  return out;
}

function failure(status: number): ChatError {
  if (status === 401 || status === 403) return 'key';
  if (status === 402) return 'balance';
  if (status === 429) return 'busy';
  if (status === 400 || status === 404 || status === 422) return 'model';
  return 'service';
}
export class LocalChatError extends Error { constructor(readonly kind: ChatError) { super(kind); } }

async function request(bridge: ApiBridge, service: LocalService, body: string | undefined, signal: AbortSignal | undefined, onText: (text: string) => void) {
  const id = crypto.randomUUID();
  const decoder = new TextDecoder();
  const listener = await bridge.addListener('apiChunk', (event) => {
    if (event.id !== id || signal?.aborted) return;
    onText(decoder.decode(Uint8Array.from(atob(event.data), (c) => c.charCodeAt(0)), { stream: true }));
  });
  const stop = () => { void bridge.apiStop({ id }).catch(() => {}); };
  signal?.addEventListener('abort', stop, { once: true });
  try {
    signal?.throwIfAborted();
    const { status } = await bridge.apiRequest({ id, baseUrl: service.baseUrl, ...(body === undefined ? {} : { body }) })
      .catch(() => { throw new LocalChatError('offline'); });
    if (status !== 200) throw new LocalChatError(failure(status));
  } finally {
    signal?.removeEventListener('abort', stop);
    void listener.remove();
  }
}

/** Streams one answer. Resolves with the whole text; a cut stream rejects and keeps what arrived. */
export async function ask(bridge: ApiBridge, service: LocalService, messages: readonly LocalMessage[], signal: AbortSignal, onText: (all: string) => void) {
  let rest = '', text = '', finished = false, broken = false;
  const line = (raw: string) => {
    if (!raw.startsWith('data:')) return;
    const data = raw.slice(5).trim();
    if (data === '[DONE]') { finished = true; return; }
    try {
      const row = JSON.parse(data);
      if (row.error) { broken = true; return; }
      const choice = row.choices?.[0];
      if (typeof choice?.delta?.content === 'string' && choice.delta.content) onText(text += choice.delta.content);
      if (choice?.finish_reason) finished = true;
    } catch { broken = true; }
  };
  await request(bridge, service, JSON.stringify({ model: service.model, stream: true, messages: historyFor(messages) }), signal, (chunk) => {
    const lines = (rest + chunk).split(/\r?\n/);
    rest = lines.pop()!;
    lines.forEach(line);
  });
  if (rest) line(rest);
  if (broken || !finished || !text) throw new LocalChatError('service');
  return text;
}

export async function models(bridge: ApiBridge, service: LocalService): Promise<string[]> {
  let raw = '';
  await request(bridge, service, undefined, undefined, (chunk) => { raw += chunk; });
  try {
    const ids = (JSON.parse(raw).data as { id: unknown }[]).map((m) => m.id);
    return [...new Set(ids.filter((id): id is string => typeof id === 'string' && id.length > 0 && id.length <= 256))].slice(0, 200);
  } catch { throw new LocalChatError('service'); }
}
