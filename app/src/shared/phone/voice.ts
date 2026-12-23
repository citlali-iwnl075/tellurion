// S406: hold to talk on the phone. The computer turns the recording into text and only hands the text back.
export const PHONE_VOICE_SECONDS = 60;
export const PHONE_VOICE_BYTES = 8 * 1024 * 1024;
export const PHONE_VOICE_MIN = 1024;
export type VoiceRequest = { direction: 'voice'; bytes: number; mime: string; locale: 'zh-CN' | 'zh-TW' | 'en' | 'ja' };
export type HeardReply = { pending: true } | { text: string } | { failed: 'busy' | 'other' };

/** Android records WebM/Opus, iOS MP4/AAC. */
export const voiceMime = (mime: unknown): mime is string =>
  typeof mime === 'string' && /^audio\/(?:webm|ogg|mp4)(?:; ?codecs=[a-z0-9.,"-]{1,40})?$/i.test(mime);

export function validHeard(r: unknown): r is HeardReply {
  if (!r || typeof r !== 'object' || Object.keys(r).length !== 1) return false;
  const { pending, text, failed } = r as { pending?: unknown; text?: unknown; failed?: unknown };
  return pending === true || (typeof text === 'string' && text.length <= 4000) || failed === 'busy' || failed === 'other';
}
