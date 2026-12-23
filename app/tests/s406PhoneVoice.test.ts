// @vitest-environment node
// S406: a phone recording is held in memory, transcribed once and only its text goes back.
import { afterEach, expect, it, vi } from 'vitest';
import { parseVoice, voices, type Listening } from '../src/main/phone/voice';
import { PHONE_CHUNK } from '../src/shared/phone/files';
import { PHONE_VOICE_BYTES, validHeard, type VoiceRequest } from '../src/shared/phone/voice';

const live = () => true;
const spec: VoiceRequest = { direction: 'voice', bytes: PHONE_CHUNK + 2, mime: 'audio/webm;codecs=opus', locale: 'zh-TW' };
const gate = { device: 'd', peer: 'p', check: async () => true };
const first = Buffer.alloc(PHONE_CHUNK, 7).toString('base64');
const last = Buffer.from('ab').toString('base64');
let open: ReturnType<typeof voices> | undefined;
afterEach(() => { open?.close(); open = undefined; vi.restoreAllMocks(); });

function setup(over: Partial<Listening> = {}) {
  const transcribe = vi.fn<Listening['transcribe']>(async () => ({ ok: true, data: { text: ' 帮我看一下测试 ' } }));
  open = voices({ ready: () => true, transcribe, ...over });
  return { box: open, transcribe };
}
async function sendAll(box: ReturnType<typeof voices>) {
  const { token } = await box.begin(gate, spec);
  await box.part({ token, offset: 0, content: first }, 'p', live);
  await box.part({ token, offset: PHONE_CHUNK, content: last }, 'p', live);
  return token;
}

it('accepts only a bounded recording with exactly the known fields', () => {
  expect(parseVoice(spec)).toEqual(spec);
  for (const bad of [{ bytes: 10 }, { bytes: PHONE_VOICE_BYTES + 1 }, { bytes: 1e6 + 0.5 }, { mime: 'video/webm' }, { mime: 'audio/webm;x=../a' },
    { locale: 'toString' }, { direction: 'up' }, { room: 'a'.repeat(24) }]) {
    expect(() => parseVoice({ ...spec, ...bad })).toThrow();
  }
});

it('joins the parts, transcribes once and hands back trimmed text', async () => {
  const { box, transcribe } = setup();
  const { token } = await box.begin(gate, spec);
  await expect(box.heard({ token }, 'p', live)).rejects.toThrow();
  const reply = await box.part({ token, offset: 0, content: first }, 'p', live);
  expect(await box.part({ token, offset: 0, content: first }, 'p', live)).toEqual(reply);
  await box.part({ token, offset: PHONE_CHUNK, content: last }, 'p', live);
  await box.part({ token, offset: PHONE_CHUNK, content: last }, 'p', live);
  await vi.waitFor(async () => expect(await box.heard({ token }, 'p', live)).toEqual({ text: '帮我看一下测试' }));
  expect(transcribe).toHaveBeenCalledTimes(1);
  const [audio, mime, language, locale] = transcribe.mock.calls[0]!;
  expect(audio.length).toBe(spec.bytes);
  expect(Buffer.from(audio.subarray(PHONE_CHUNK)).toString()).toBe('ab');
  expect([mime, language, locale]).toEqual([spec.mime, 'zh', 'zh-TW']);
});

it('refuses other phones, changed bytes, skipped parts and paths', async () => {
  const { box, transcribe } = setup();
  const { token } = await box.begin(gate, spec);
  await expect(box.part({ token, offset: PHONE_CHUNK, content: last }, 'p', live)).rejects.toThrow();
  await expect(box.part({ token, offset: 0, content: first }, 'other', live)).rejects.toThrow();
  await expect(box.part({ token, offset: 0, content: first, path: 'C:/x' }, 'p', live)).rejects.toThrow();
  await box.part({ token, offset: 0, content: first }, 'p', live);
  await expect(box.part({ token, offset: 0, content: Buffer.alloc(PHONE_CHUNK).toString('base64') }, 'p', live)).rejects.toThrow();
  expect(transcribe).not.toHaveBeenCalled();
});

it('stops recognising when the permission is withdrawn, replaced or the link closes', async () => {
  const signals: AbortSignal[] = [];
  const { box } = setup({ transcribe: (_a, _m, _l, _c, signal) => { signals.push(signal); return new Promise(() => {}); } });
  const token = await sendAll(box);
  await vi.waitFor(() => expect(signals).toHaveLength(1));
  expect(await box.heard({ token }, 'p', live)).toEqual({ pending: true });
  await sendAll(box);
  expect(signals[0]!.aborted).toBe(true);
  await expect(box.heard({ token }, 'p', live)).rejects.toThrow();
  await vi.waitFor(() => expect(signals).toHaveLength(2));
  box.clear('d');
  expect(signals[1]!.aborted).toBe(true);
});

it('reports a busy or failing recogniser without its details, and is not offered when it is not set up', async () => {
  const busy = setup({ transcribe: async () => ({ ok: false, code: 'BUSY' }) }).box;
  const a = await sendAll(busy);
  await vi.waitFor(async () => expect(await busy.heard({ token: a }, 'p', live)).toEqual({ failed: 'busy' }));
  busy.close();
  const broken = setup({ transcribe: async () => { throw Error('C:/secret'); } }).box;
  const b = await sendAll(broken);
  await vi.waitFor(async () => expect(await broken.heard({ token: b }, 'p', live)).toEqual({ failed: 'other' }));
  broken.close();
  const off = setup({ ready: () => false }).box;
  expect(off.ready()).toBe(false);
  await expect(off.begin(gate, spec)).rejects.toThrow();
  expect(validHeard({ text: 'a', pending: true })).toBe(false);
});
