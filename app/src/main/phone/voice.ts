import { createHash, randomBytes } from 'node:crypto';
import { PHONE_CHUNK, validTransferId } from '../../shared/phone/files';
import { PHONE_VOICE_BYTES, PHONE_VOICE_MIN, voiceMime, type HeardReply, type VoiceRequest } from '../../shared/phone/voice';

/** What the computer needs to turn a recording into text. Nothing here stores or sends a message. */
export type Listening = {
  ready(): boolean;
  transcribe(audio: Uint8Array, mime: string, language: string, locale: string, signal: AbortSignal): Promise<
    { ok: true; data: { text: string } } | { ok: false; code: string }>;
};

const LIFE = 5 * 60_000;
const LANGUAGE = { 'zh-CN': 'zh', 'zh-TW': 'zh', en: 'en', ja: 'ja' } as const;
const no = (): never => { throw Error('VOICE_UNAVAILABLE'); };

export function parseVoice(input: unknown): VoiceRequest {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return no();
  const q = input as VoiceRequest;
  if (Object.keys(q).sort().join(',') !== 'bytes,direction,locale,mime' || q.direction !== 'voice' ||
      !Object.hasOwn(LANGUAGE, q.locale) || !voiceMime(q.mime) ||
      !Number.isSafeInteger(q.bytes) || q.bytes < PHONE_VOICE_MIN || q.bytes > PHONE_VOICE_BYTES) return no();
  return q;
}

type Gate = { device: string; peer: string; check: () => Promise<boolean> };
type Clip = Gate & {
  token: string; expires: number; spec: VoiceRequest; offset: number; busy: boolean;
  audio?: Buffer; last?: { offset: number; digest: string }; stop: AbortController; reply?: HeardReply;
};

/**
 * S406: a recording from the phone, transcribed by the local Whisper. The bytes stay in memory until
 * the last part arrives (the recogniser then uses its own temp file and deletes it). One per device.
 */
export function voices(listening?: Listening) {
  const clips = new Map<string, Clip>();
  let closed = false;
  const valid = (v: Clip) => !closed && clips.get(v.token) === v && v.expires > Date.now();
  function dispose(v: Clip) {
    clips.delete(v.token);
    v.stop.abort();
    v.audio = undefined;
  }
  function clear(device?: string) {
    for (const v of [...clips.values()]) if (!device || v.device === device) dispose(v);
  }
  const timer = setInterval(() => { for (const v of [...clips.values()]) if (!valid(v)) dispose(v); }, 60_000);
  timer.unref();

  async function begin(gate: Gate, spec: VoiceRequest) {
    if (closed || !listening?.ready() || !await gate.check() || closed) return no();
    clear(gate.device);
    if (clips.size >= 4) return no();
    const v: Clip = { ...gate, spec, token: randomBytes(32).toString('hex'), expires: Date.now() + LIFE,
      offset: 0, busy: false, audio: Buffer.alloc(spec.bytes), stop: new AbortController() };
    clips.set(v.token, v);
    return { token: v.token, bytes: spec.bytes, chunk: PHONE_CHUNK, expiresAt: v.expires };
  }

  async function find(token: unknown, peer: string, live: () => boolean) {
    const v = validTransferId(token) ? clips.get(token) : undefined;
    if (!v || !valid(v) || v.busy || v.peer !== peer || !live()) return no();
    v.busy = true;
    try {
      if (!await v.check()) { dispose(v); return no(); }
      if (!valid(v) || !live()) return no();
      return v;
    } finally { v.busy = false; }
  }

  function listen(v: Clip) {
    const audio = v.audio!;
    v.audio = undefined;
    const { mime, locale } = v.spec;
    void Promise.resolve()
      .then(() => listening!.transcribe(audio, mime, LANGUAGE[locale], locale, v.stop.signal))
      .then(r => r.ok ? { text: r.data.text.trim().slice(0, 4000) } : { failed: r.code === 'BUSY' ? 'busy' as const : 'other' as const },
        () => ({ failed: 'other' as const }))
      .then(reply => { v.reply = reply; });
  }

  async function part(input: Record<string, unknown>, peer: string, live: () => boolean) {
    const { token, offset, content } = input;
    if (Object.keys(input).sort().join(',') !== 'content,offset,token' || typeof offset !== 'number' ||
        !Number.isSafeInteger(offset) || offset < 0 || offset % PHONE_CHUNK || typeof content !== 'string') return no();
    const v = await find(token, peer, live);
    const count = Math.min(PHONE_CHUNK, v.spec.bytes - offset);
    if (count <= 0 || content.length !== 4 * Math.ceil(count / 3)) return no();
    const data = Buffer.from(content, 'base64');
    if (data.length !== count || data.toString('base64') !== content) return no();
    const digest = createHash('sha256').update(data).digest('hex');
    // A lost reply may be answered again, never with other bytes.
    if (v.last?.offset === offset) { if (v.last.digest !== digest) return no(); }
    else {
      if (v.offset !== offset || !v.audio) return no();
      data.copy(v.audio, offset);
      v.last = { offset, digest };
      v.offset += count;
      if (v.offset === v.spec.bytes) listen(v);
    }
    return { offset, digest, next: v.offset, expiresAt: v.expires };
  }

  async function heard(input: Record<string, unknown>, peer: string, live: () => boolean): Promise<HeardReply> {
    if (Object.keys(input).join(',') !== 'token') return no();
    const v = await find(input.token, peer, live);
    if (v.offset !== v.spec.bytes) return no();
    return v.reply ?? { pending: true };
  }

  return { begin, part, heard, clear, ready: () => !closed && !!listening?.ready(),
    has: (token: unknown) => typeof token === 'string' && clips.has(token),
    close() { closed = true; clearInterval(timer); clear(); } };
}
