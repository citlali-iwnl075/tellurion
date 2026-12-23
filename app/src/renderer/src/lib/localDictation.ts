import { host } from './host';
import type { LocalModelsBridge } from '../../../shared/localModels';
import type { Result } from './service';

export function localMic(language: string) {
  if (language !== 'zh') return;
  const bridge = (host() as { localModels?: LocalModelsBridge } | undefined)?.localModels;
  if (!bridge?.transcribe) return;
  return bridge.status().then(r => r.ok && r.data.phase === 'ready' ? bridge : undefined)
    .catch(() => undefined);
}

/** 30 seconds at 16 kHz, the most one request may carry. */
export const MAX_SAMPLES = 480000;

export async function decodeMono(audio: Uint8Array): Promise<Float32Array> {
  const ctx = new OfflineAudioContext(1, 1, 16000);
  const decoded = await ctx.decodeAudioData(new Uint8Array(audio).buffer);
  return decoded.getChannelData(0);
}

export function monoWav(audio: Float32Array) {
  if (!audio.length || audio.length > MAX_SAMPLES) throw Error('INVALID');
  const buffer = new ArrayBuffer(44 + audio.length * 2);
  const data = new DataView(buffer);
  const tag = (offset: number, text: string) => new Uint8Array(buffer, offset, text.length).set(new TextEncoder().encode(text));
  tag(0, 'RIFF');
  data.setUint32(4, buffer.byteLength - 8, true);
  tag(8, 'WAVEfmt ');
  data.setUint32(16, 16, true);
  data.setUint16(20, 1, true);
  data.setUint16(22, 1, true);
  data.setUint32(24, 16000, true);
  data.setUint32(28, 32000, true);
  data.setUint16(32, 2, true);
  data.setUint16(34, 16, true);
  tag(36, 'data');
  data.setUint32(40, audio.length * 2, true);
  audio.forEach((v, i) => data.setInt16(44 + i * 2, Math.max(-32768, Math.min(32767, Math.round(v * 32768))), true));
  return buffer;
}

export async function localDictation(bridge: LocalModelsBridge, audio: Uint8Array, alive: () => boolean): Promise<Result<{ text: string }>> {
  const samples = await decodeMono(audio);
  const parts = [];
  for (let i = 0; i < samples.length; i += MAX_SAMPLES) {
    if (!alive()) return { ok: false, code: 'CANCELLED' };
    const reply = await bridge.transcribe(monoWav(samples.subarray(i, i + MAX_SAMPLES)));
    if (!reply.ok) return reply;
    parts.push(reply.data);
  }
  return { ok: true, data: { text: parts.join(' ') } };
}
