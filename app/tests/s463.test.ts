// @vitest-environment node
import { describe, it, expect, vi, afterEach } from 'vitest';
import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdtemp, mkdir, rm, writeFile, utimes } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { engines, speech } from '../src/main/localModels/catalog';
import { checkInstall, unpack } from '../src/main/localModels/installed';
import { monoWav } from '../src/renderer/src/lib/localDictation';
import { Session } from '../src/main/localModels/session';
import { Runtime, completeAnswer, dictate, pcm } from '../src/main/localModels/runtime';

afterEach(() => { vi.useRealTimers(); });

const signal = new AbortController().signal;
function setup() {
  const stop = vi.fn(async () => {});
  const startText = vi.fn(async () => {});
  const chat = vi.fn(async () => 'ok');
  const choose = vi.fn(async (): Promise<'cuda'|'cpu'> => 'cuda');
  const check = vi.fn(async () => ({}));
  const session = new Session({
    check, choose, changed: vi.fn(), file: 'x.gguf',
    make: () => ({ startText, chat, stop, alive: () => true, transcribe: async () => '听写' } as unknown as Runtime),
  });
  return { session, stop, startText, chat, choose, check, ask: () => session.chat([], 10, signal) };
}
describe('ready without a resident model', () => {
  it('validating and dictating do not load an LLM', async () => {
    const { session, startText, check } = setup();
    await session.validate();
    expect(await session.transcribe(Buffer.alloc(0), signal)).toBe('听写');
    expect(startText).not.toHaveBeenCalled();
    expect(check).toHaveBeenCalledTimes(2);
    await session.stop();
  });
  it('coalesces concurrent loads, waits for all answers, then releases and rechecks hardware', async () => {
    vi.useFakeTimers();
    const { ask, stop, chat, choose, startText, session } = setup();
    let finish!: (v: string) => void;
    chat.mockImplementationOnce(() => new Promise<string>(resolve => { finish = resolve; }));
    const first = ask();
    await ask();
    expect(startText).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(310000);
    expect(stop).not.toHaveBeenCalled();
    finish('done');
    await first;
    await vi.advanceTimersByTimeAsync(299999);
    expect(stop).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(stop).toHaveBeenCalledTimes(1);
    choose.mockResolvedValueOnce('cpu');
    await ask();
    expect(startText).toHaveBeenLastCalledWith('cpu', 'x.gguf', expect.anything(), false);
    expect(choose).toHaveBeenCalledTimes(2);
    await session.stop();
    await expect(ask()).rejects.toThrow();
  });
  it('does not launch after a failed check or after closing during rehydration', async () => {
    const { session, ask, check, startText } = setup();
    check.mockRejectedValueOnce(Error('CHECKSUM'));
    await expect(ask()).rejects.toThrow('CHECKSUM');
    const pending = ask();
    await session.stop();
    await expect(pending).rejects.toThrow();
    expect(startText).not.toHaveBeenCalled();
  });
});
it('only returns complete sentences after token or character truncation', () => {
  expect(completeAnswer('已经完成。还在处', true, 200)).toBe('已经完成。');
  expect(completeAnswer('状态未知', true, 200)).toBe('');
  expect(completeAnswer('OK. Version 1.23', true, 200)).toBe('OK.');
  expect(completeAnswer('好。接着说。', false, 4)).toBe('好。');
});
it('reads extended PCM and padded chunks but rejects invalid lengths and duplicate audio', () => {
  const wav = Buffer.from('524946462800000057415645666d74201200000001000100803e0000007d000002001000000064617461020000000000', 'hex');
  expect(pcm(wav)).toBe(true);
  function insert(extra: Buffer) {
    const b = Buffer.concat([wav.subarray(0, 38), extra, wav.subarray(38)]);
    b.writeUInt32LE(b.length - 8, 4);
    return b;
  }
  expect(pcm(insert(Buffer.from('4a554e4b010000000000', 'hex')))).toBe(true);
  expect(pcm(insert(wav.subarray(38)))).toBe(false);
  expect(pcm(insert(wav.subarray(12, 38)))).toBe(false);
  wav.writeUInt32LE(0xffffffff, 42);
  expect(pcm(wav)).toBe(false);
});

it.runIf(process.platform === 'win32')('reuses extracted files until a weight changes or a library appears', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'cache-'));
  const model = { file: randomUUID(), bytes: 4, sha: 'test', url: '' };
  try {
    const source = join(dir, 'source');
    await mkdir(source);
    for (const [zip, bin] of [[speech[0].file, 'whisper-cli.exe'], [engines.cpu[0].file, 'llama-server.exe']]) {
      await writeFile(join(source, bin), 'fake');
      execFileSync(join(process.env.SystemRoot!, 'System32', 'tar.exe'), ['-cf', join(dir, zip), '-C', source, bin], { windowsHide: true });
    }
    await writeFile(join(dir, model.file), 'demo');
    const cache = await unpack(dir, [model], 'cpu', signal);
    const check = () => checkInstall(dir, cache, [model], 'cpu');
    expect((await check()).cpu).toContain('llama-server.exe');
    const extra = join(dir, cache.folder, 'cpu', 'extra.dll');
    await writeFile(extra, 'fake');
    await expect(check()).rejects.toThrow('CHECKSUM');
    await rm(extra);
    await check();
    await utimes(join(dir, model.file), 123, 123);
    await expect(check()).rejects.toThrow('CHECKSUM');
  } finally { await rm(dir, { recursive: true, force: true }); }
});

it('falls back to small on device failure, never on cancellation', async () => {
  const run = vi.fn(async (gpu: boolean) => { if (gpu) throw Error('driver'); return 'small'; });
  expect(await dictate(true, signal, run)).toBe('small');
  expect(run.mock.calls).toEqual([[true], [false]]);
  run.mockClear();
  expect(await dictate(false, signal, run)).toBe('small');
  expect(run.mock.calls).toEqual([[false]]);
  const controller = new AbortController();
  const aborted = vi.fn(async () => { controller.abort(); throw Error('stop'); });
  await expect(dictate(true, controller.signal, aborted)).rejects.toThrow();
  expect(aborted).toHaveBeenCalledTimes(1);
});

it('writes bounded 16-bit PCM for composer microphone clips', () => {
  const data = Buffer.from(monoWav(new Float32Array([-1, 0, 1])));
  expect(pcm(data)).toBe(true);
  expect(data.readInt16LE(44)).toBe(-32768);
  expect(data.readInt16LE(48)).toBe(32767);
  expect(() => monoWav(new Float32Array(480001))).toThrow();
});
