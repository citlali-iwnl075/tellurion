import { call, startTransfer, type Binding, type PhoneBridge } from './link';
import { PHONE_CHUNK, validTransferId } from '../../../shared/phone/files';
import { PHONE_VOICE_BYTES, PHONE_VOICE_MIN, validHeard, voiceMime, type VoiceRequest } from '../../../shared/phone/voice';

export type Clip = { audio: Uint8Array; mime: string };
export class VoiceError extends Error {
  constructor(readonly reason: 'short' | 'busy' | 'other') { super(reason); }
}

const WAIT = 1200;
const LIMIT = 4 * 60_000;

function base64(bytes: Uint8Array) {
  let s = '';
  for (let i = 0; i < bytes.length; i += 8192) s += String.fromCharCode(...bytes.subarray(i, i + 8192));
  return btoa(s);
}

/** Sends one recording to the paired computer and waits for its text. Nothing is posted to a team. */
export async function speechToText(bridge: PhoneBridge, target: Binding, clip: Clip, locale: VoiceRequest['locale'],
  active: () => boolean, pause = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))) {
  const { audio, mime } = clip;
  if (audio.length < PHONE_VOICE_MIN) throw new VoiceError('short');
  if (audio.length > PHONE_VOICE_BYTES || !voiceMime(mime)) throw new VoiceError('other');
  const handle = await startTransfer(bridge, target, { direction: 'voice', bytes: audio.length, mime, locale }, active);
  if (!validTransferId(handle?.token) || handle.chunk !== PHONE_CHUNK || handle.bytes !== audio.length) throw new VoiceError('other');
  for (let offset = 0; offset < audio.length; offset += PHONE_CHUNK) {
    const data = audio.subarray(offset, offset + PHONE_CHUNK);
    const reply = await call(bridge, target, active, { op: 'part', token: handle.token, offset, content: base64(data) });
    if (reply?.offset !== offset || reply.next !== offset + data.length) throw new VoiceError('other');
  }
  const end = Date.now() + LIMIT;
  while (Date.now() < end) {
    const reply: unknown = await call(bridge, target, active, { op: 'heard', token: handle.token });
    if (!validHeard(reply)) throw new VoiceError('other');
    if ('text' in reply) {
      if (!reply.text) throw new VoiceError('short');
      return reply.text;
    }
    if ('failed' in reply) throw new VoiceError(reply.failed);
    await pause(WAIT);
  }
  throw new VoiceError('other');
}
