// @vitest-environment node
import { describe, expect, it } from 'vitest';
import {
  createFileProgressThrottle,
  createFileTranscribeHost,
  FILE_PROGRESS_INTERVAL_MS,
  FILE_TRANSCRIBE_MAX_PROMPT_CHARS,
  FileTranscribeError,
  formatSrtTimestamp,
  formatTranscript,
  formatTranscriptSrt,
  formatTranscriptTxt,
  STT_FILE_EXTENSIONS,
  STT_MAX_TRANSCRIBE_FILE_BYTES,
  type FileTranscribeProgress,
  type FileTranscribeResult,
} from '../../src/main/stt/fileTranscribe';
import type {
  WhisperChild,
  WhisperSegment,
  WhisperSpawn,
  WhisperSpawnOptions,
} from '../../src/main/stt/whisperHost';

const PYTHON = 'C:\\fake\\venv\\Scripts\\python.exe';
const WORKER = 'C:\\fake\\app\\src\\main\\stt\\whisper_worker.py';
const MODEL = 'D:\\fake\\model';
const MEDIA = 'D:\\media\\会议 录音.mp3';

type Listener = (...args: unknown[]) => void;

class FakeStream {
  encoding = '';
  listeners = new Map<string, Listener[]>();

  setEncoding(encoding: string): unknown {
    this.encoding = encoding;
    return this;
  }

  on(event: string, listener: Listener): unknown {
    const list = this.listeners.get(event) ?? [];
    list.push(listener);
    this.listeners.set(event, list);
    return this;
  }

  emit(event: string, ...args: unknown[]): void {
    for (const listener of [...(this.listeners.get(event) ?? [])]) listener(...args);
  }
}

class FakeWritable extends FakeStream {
  written: Array<{ chunk: string; callback?: (error?: Error | null) => void }> = [];

  write(chunk: string, callback?: (error?: Error | null) => void): unknown {
    this.written.push({ chunk, callback });
    return true;
  }
}

class FakeChild {
  stdin = new FakeWritable();
  stdout = new FakeStream();
  stderr = new FakeStream();
  listeners = new Map<string, Listener[]>();
  killCalls = 0;

  on(event: string, listener: Listener): unknown {
    const list = this.listeners.get(event) ?? [];
    list.push(listener);
    this.listeners.set(event, list);
    return this;
  }

  emit(event: string, ...args: unknown[]): void {
    for (const listener of [...(this.listeners.get(event) ?? [])]) listener(...args);
  }

  kill(): boolean {
    this.killCalls += 1;
    return true;
  }

  send(message: unknown): void {
    const line = typeof message === 'string' ? message : JSON.stringify(message);
    this.stdout.emit('data', `${line}\n`);
  }
}

interface SpawnRecord {
  program: string;
  args: readonly string[];
  options: WhisperSpawnOptions;
  child: FakeChild;
}

function makeSpawn(): { spawn: WhisperSpawn; records: SpawnRecord[] } {
  const records: SpawnRecord[] = [];
  const spawn: WhisperSpawn = (program, args, options) => {
    const child = new FakeChild();
    records.push({ program, args, options, child });
    return child as unknown as WhisperChild;
  };
  return { spawn, records };
}

function makeHost(extra: { requestTimeoutMs?: number } = {}) {
  const spawnHarness = makeSpawn();
  const host = createFileTranscribeHost({
    spawn: spawnHarness.spawn,
    pythonPath: PYTHON,
    workerPath: WORKER,
    modelPath: MODEL,
    ...extra,
  });
  return { host, records: spawnHarness.records };
}

function flushMicrotasks(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

describe('formatTranscript / formatSrtTimestamp', () => {
  it('formatSrtTimestamp 输出 HH:MM:SS,mmm，含超过 1 小时与毫秒进位', () => {
    expect(formatSrtTimestamp(0)).toBe('00:00:00,000');
    expect(formatSrtTimestamp(1)).toBe('00:00:01,000');
    expect(formatSrtTimestamp(1.5)).toBe('00:00:01,500');
    expect(formatSrtTimestamp(59.9996)).toBe('00:01:00,000');
    expect(formatSrtTimestamp(3599.9999)).toBe('01:00:00,000');
    expect(formatSrtTimestamp(3723.456)).toBe('01:02:03,456');
    expect(formatSrtTimestamp(360000.001)).toBe('100:00:00,001');
    expect(formatSrtTimestamp(-5)).toBe('00:00:00,000');
  });

  it('txt：每段一行、去掉前后空白、略过空白段、结尾换行', () => {
    const segments: WhisperSegment[] = [
      { start: 0, end: 1, text: ' 第一段 ' },
      { start: 1, end: 2, text: '   ' },
      { start: 2, end: 3, text: '第二段\n' },
    ];
    expect(formatTranscriptTxt(segments)).toBe('第一段\n第二段\n');
    expect(formatTranscriptTxt([])).toBe('');
  });

  it('srt：编号、时间行、空行分隔与结尾换行', () => {
    const segments: WhisperSegment[] = [
      { start: 0, end: 1.0004, text: ' 第一段 ' },
      { start: 59.9996, end: 3723.456, text: '第二段' },
    ];
    expect(formatTranscript({ segments }, 'srt')).toBe(
      [
        '1',
        '00:00:00,000 --> 00:00:01,000',
        '第一段',
        '',
        '2',
        '00:01:00,000 --> 01:02:03,456',
        '第二段',
        '',
      ].join('\n')
    );
    expect(formatTranscript({ segments }, 'txt')).toBe('第一段\n第二段\n');
    expect(formatTranscriptSrt([])).toBe('');
  });

  it('常数：扩展名白名单与 2 GB 上限', () => {
    expect(STT_FILE_EXTENSIONS).toEqual([
      'mp3',
      'm4a',
      'wav',
      'flac',
      'ogg',
      'opus',
      'webm',
      'mp4',
      'mov',
      'mkv',
    ]);
    expect(STT_MAX_TRANSCRIBE_FILE_BYTES).toBe(2 * 1024 * 1024 * 1024);
    expect(FILE_PROGRESS_INTERVAL_MS).toBe(300);
  });
});

describe('createFileProgressThrottle', () => {
  it('第一次立即发送，间隔内合并，到达间隔发送最新值，flush 补送', () => {
    let now = 1000;
    const sent: FileTranscribeProgress[] = [];
    const throttle = createFileProgressThrottle(
      (progress) => sent.push(progress),
      () => now,
      300
    );
    throttle.push({ done: 1, total: 10, segments: 1 });
    expect(sent).toEqual([{ done: 1, total: 10, segments: 1 }]);

    now += 100;
    throttle.push({ done: 2, total: 10, segments: 2 });
    now += 199;
    throttle.push({ done: 3, total: 10, segments: 3 });
    expect(sent).toHaveLength(1);

    now += 1; // exactly 300 ms after the first emit
    throttle.push({ done: 4, total: 10, segments: 4 });
    expect(sent).toEqual([
      { done: 1, total: 10, segments: 1 },
      { done: 4, total: 10, segments: 4 },
    ]);

    now += 150;
    throttle.push({ done: 5, total: 10, segments: 5 });
    expect(sent).toHaveLength(2);
    throttle.flush();
    expect(sent).toEqual([
      { done: 1, total: 10, segments: 1 },
      { done: 4, total: 10, segments: 4 },
      { done: 5, total: 10, segments: 5 },
    ]);
    throttle.flush();
    expect(sent).toHaveLength(3);
  });

  it('没有待发送值时 flush 不发事件；数据为副本', () => {
    const sent: FileTranscribeProgress[] = [];
    const throttle = createFileProgressThrottle((p) => sent.push(p), () => 0, 300);
    throttle.flush();
    expect(sent).toEqual([]);
    const progress = { done: 1, total: 2, segments: 1 };
    throttle.push(progress);
    progress.done = 99;
    expect(sent).toEqual([{ done: 1, total: 2, segments: 1 }]);
  });
});

describe('createFileTranscribeHost', () => {
  it('发送 {type:"file"} 请求，逐行解析 segment/done，回报进度与结果并结束 worker', async () => {
    const { host, records } = makeHost();
    const progress: FileTranscribeProgress[] = [];
    const pending = host.transcribe({
      path: MEDIA,
      language: ' zh ',
      onProgress: (value) => progress.push(value),
    });
    await Promise.resolve();

    expect(records).toHaveLength(1);
    const { program, args, options, child } = records[0];
    expect(program).toBe(PYTHON);
    expect(args).toEqual([WORKER, '--model', MODEL]);
    expect(options).toEqual({ windowsHide: true, shell: false, stdio: ['pipe', 'pipe', 'pipe'] });
    expect(child.stdout.encoding).toBe('utf8');
    expect(host.snapshot()).toEqual({ running: true, busy: true, spawns: 1 });
    expect(child.stdin.written).toHaveLength(1);
    expect(JSON.parse(child.stdin.written[0].chunk)).toEqual({
      id: 1,
      type: 'file',
      path: MEDIA,
      language: 'zh',
    });
    expect(child.stdin.written[0].chunk.endsWith('\n')).toBe(true);

    const segment1 = { id: 1, type: 'segment', start: 0, end: 1.5, text: ' 你好', duration: 4.25 };
    const segment2 = { id: 1, type: 'segment', start: 1.5, end: 4.25, text: '世界', duration: 4.25 };
    const done = { id: 1, type: 'done', language: 'zh', duration: 4.25 };

    // Stale ids, unknown ids, blank lines and non-JSON lines are ignored.
    child.stdout.emit('data', 'not json\n');
    child.send({ ...segment1, id: 99 });
    child.stdout.emit('data', '\n');
    child.stdout.emit('data', JSON.stringify(segment1).slice(0, 12));
    child.stdout.emit('data', `${JSON.stringify(segment1).slice(12)}\n`);
    expect(progress).toEqual([{ done: 1.5, total: 4.25, segments: 1 }]);

    child.send(segment2);
    child.send(done);
    const result = await pending;
    expect(result).toEqual<FileTranscribeResult>({
      name: '会议 录音',
      language: 'zh',
      durationSec: 4.25,
      segments: [
        { start: 0, end: 1.5, text: ' 你好' },
        { start: 1.5, end: 4.25, text: '世界' },
      ],
    });
    expect(progress).toEqual([
      { done: 1.5, total: 4.25, segments: 1 },
      { done: 4.25, total: 4.25, segments: 2 },
      { done: 4.25, total: 4.25, segments: 2 },
    ]);
    expect(child.killCalls).toBe(1);
    expect(host.snapshot()).toEqual({ running: false, busy: false, spawns: 1 });
  });

  it('可选 prompt 会 trim 后写进 file 请求；缺省不写；空白、非字符串、过长回 INVALID', async () => {
    const { host, records } = makeHost();
    const pending = host.transcribe({ path: MEDIA, prompt: '  以下是普通话的句子，请使用简体中文。 ' });
    await Promise.resolve();
    expect(records).toHaveLength(1);
    expect(JSON.parse(records[0].child.stdin.written[0].chunk)).toEqual({
      id: 1,
      type: 'file',
      path: MEDIA,
      prompt: '以下是普通话的句子，请使用简体中文。',
    });
    records[0].child.send({ id: 1, type: 'done', language: 'zh', duration: 1 });
    await expect(pending).resolves.toMatchObject({ language: 'zh' });

    // Next job without prompt: the protocol line has no prompt key.
    const second = host.transcribe({ path: 'D:\\media\\b.wav' });
    await Promise.resolve();
    expect(records).toHaveLength(2);
    expect(JSON.parse(records[1].child.stdin.written[0].chunk)).toEqual({
      id: 2,
      type: 'file',
      path: 'D:\\media\\b.wav',
    });
    records[1].child.send({ id: 2, type: 'done', language: 'zh', duration: 1 });
    await second;

    // Boundary: max length is accepted.
    const maxPrompt = '字'.repeat(FILE_TRANSCRIBE_MAX_PROMPT_CHARS);
    const third = host.transcribe({ path: MEDIA, prompt: maxPrompt });
    await Promise.resolve();
    expect(records).toHaveLength(3);
    expect(JSON.parse(records[2].child.stdin.written[0].chunk).prompt).toBe(maxPrompt);
    records[2].child.send({ id: 3, type: 'done', language: 'zh', duration: 1 });
    await third;

    await expect(host.transcribe({ path: MEDIA, prompt: '   ' })).rejects.toMatchObject({ code: 'INVALID' });
    await expect(
      host.transcribe({ path: MEDIA, prompt: 42 as unknown as string })
    ).rejects.toMatchObject({ code: 'INVALID' });
    await expect(
      host.transcribe({ path: MEDIA, prompt: '字'.repeat(FILE_TRANSCRIBE_MAX_PROMPT_CHARS + 1) })
    ).rejects.toMatchObject({ code: 'INVALID' });
    expect(records).toHaveLength(3);
  });

  it('每次工作都开新的 worker（id 递增），可连续转写', async () => {
    const { host, records } = makeHost();
    const first = host.transcribe({ path: MEDIA });
    await Promise.resolve();
    records[0].child.send({ id: 1, type: 'done', language: null, duration: 0 });
    await expect(first).resolves.toEqual({
      name: '会议 录音',
      language: null,
      durationSec: 0,
      segments: [],
    });

    const second = host.transcribe({ path: 'D:\\media\\b.wav' });
    await Promise.resolve();
    expect(records).toHaveLength(2);
    expect(JSON.parse(records[1].child.stdin.written[0].chunk)).toEqual({
      id: 2,
      type: 'file',
      path: 'D:\\media\\b.wav',
    });
    records[1].child.send({ id: 2, type: 'done', language: 'en', duration: 1 });
    await expect(second).resolves.toEqual({
      name: 'b',
      language: 'en',
      durationSec: 1,
      segments: [],
    });
    expect(host.snapshot().spawns).toBe(2);
  });

  it('worker error 行回 WORKER_ERROR；不合法协议回 PROTOCOL；都结束 worker', async () => {
    {
      const { host, records } = makeHost();
      const pending = host.transcribe({ path: MEDIA });
      await Promise.resolve();
      records[0].child.send({ id: 1, error: 'TRANSCRIPTION_FAILED' });
      await expect(pending).rejects.toMatchObject({ code: 'WORKER_ERROR' });
      expect(records[0].child.killCalls).toBe(1);
    }
    const badLines: unknown[] = [
      { id: 1, type: 'segment', start: 0, end: 1, duration: 1 }, // missing text
      { id: 1, type: 'segment', start: 2, end: 1, text: 'x', duration: 2 },
      { id: 1, type: 'segment', start: 0, end: 1, text: 'x', duration: -1 },
      { id: 1, type: 'done', language: '', duration: 1 },
      { id: 1, type: 'done', language: 'zh', duration: -1 },
      { id: 1, type: 'mystery' },
      { id: 1, error: '' },
    ];
    for (const line of badLines) {
      const { host, records } = makeHost();
      const pending = host.transcribe({ path: MEDIA });
      await Promise.resolve();
      records[0].child.send(line);
      await expect(pending).rejects.toMatchObject({ code: 'PROTOCOL' });
      expect(records[0].child.killCalls).toBe(1);
    }
  });

  it('worker 提早退出／关闭 stdout 回 PROCESS_EXIT', async () => {
    {
      const { host, records } = makeHost();
      const pending = host.transcribe({ path: MEDIA });
      await Promise.resolve();
      records[0].child.emit('exit', 1);
      await expect(pending).rejects.toMatchObject({ code: 'PROCESS_EXIT' });
    }
    {
      const { host, records } = makeHost();
      const pending = host.transcribe({ path: MEDIA });
      await Promise.resolve();
      records[0].child.stdout.emit('end');
      await expect(pending).rejects.toMatchObject({ code: 'PROCESS_EXIT' });
    }
    {
      const { host, records } = makeHost();
      const pending = host.transcribe({ path: MEDIA });
      await Promise.resolve();
      records[0].child.stdin.emit('error', new Error('EPIPE'));
      await expect(pending).rejects.toMatchObject({ code: 'PROCESS_EXIT' });
    }
  });

  it('spawn 抛错回 PROCESS_EXIT；下一次可重新开 worker', async () => {
    let attempts = 0;
    let child: FakeChild | null = null;
    const spawn: WhisperSpawn = () => {
      attempts += 1;
      if (attempts === 1) throw new Error('ENOENT');
      child = new FakeChild();
      return child as unknown as WhisperChild;
    };
    const host = createFileTranscribeHost({
      spawn,
      pythonPath: PYTHON,
      workerPath: WORKER,
      modelPath: MODEL,
    });
    await expect(host.transcribe({ path: MEDIA })).rejects.toMatchObject({
      code: 'PROCESS_EXIT',
    });
    const pending = host.transcribe({ path: MEDIA });
    await Promise.resolve();
    expect(attempts).toBe(2);
    (child as unknown as FakeChild).send({ id: 2, type: 'done', language: null, duration: 0 });
    await expect(pending).resolves.toMatchObject({ name: '会议 录音' });
  });

  it('不合法请求与路径回 INVALID 且不启动 worker；构造参数也检查', async () => {
    const { host, records } = makeHost();
    await expect(host.transcribe({ path: 'relative.mp3' })).rejects.toMatchObject({
      code: 'INVALID',
    });
    await expect(host.transcribe({ path: 'C:\\a\\b:c.mp3' })).rejects.toMatchObject({
      code: 'INVALID',
    });
    await expect(
      host.transcribe({ path: MEDIA, language: '   ' })
    ).rejects.toMatchObject({ code: 'INVALID' });
    await expect(
      host.transcribe({ path: MEDIA, onProgress: 'nope' as unknown as (p: FileTranscribeProgress) => void })
    ).rejects.toMatchObject({ code: 'INVALID' });
    await expect(host.transcribe(null as unknown as { path: string })).rejects.toMatchObject({
      code: 'INVALID',
    });
    expect(records).toHaveLength(0);

    expect(() =>
      createFileTranscribeHost({
        spawn: 'nope' as unknown as WhisperSpawn,
        pythonPath: PYTHON,
        workerPath: WORKER,
        modelPath: MODEL,
      })
    ).toThrow(FileTranscribeError);
    expect(() =>
      createFileTranscribeHost({
        spawn: makeSpawn().spawn,
        pythonPath: 'relative\\python.exe',
        workerPath: WORKER,
        modelPath: MODEL,
      })
    ).toThrow(FileTranscribeError);
    expect(() =>
      createFileTranscribeHost({
        spawn: makeSpawn().spawn,
        pythonPath: PYTHON,
        workerPath: WORKER,
        modelPath: MODEL,
        requestTimeoutMs: 0,
      })
    ).toThrow(FileTranscribeError);
  });

  it('signal 取消：已取消的 signal 不开 worker；进行中 abort 会 kill worker，之后可再转写', async () => {
    const { host, records } = makeHost();
    const preAborted = new AbortController();
    preAborted.abort();
    await expect(
      host.transcribe({ path: MEDIA, signal: preAborted.signal })
    ).rejects.toMatchObject({ code: 'CANCELLED' });
    expect(records).toHaveLength(0);

    const controller = new AbortController();
    const pending = host.transcribe({ path: MEDIA, signal: controller.signal });
    await Promise.resolve();
    expect(records).toHaveLength(1);
    controller.abort();
    await expect(pending).rejects.toMatchObject({ code: 'CANCELLED' });
    expect(records[0].child.killCalls).toBe(1);
    expect(host.snapshot()).toEqual({ running: false, busy: false, spawns: 1 });

    const next = host.transcribe({ path: MEDIA });
    await Promise.resolve();
    expect(records).toHaveLength(2);
    records[1].child.send({ id: 2, type: 'done', language: 'zh', duration: 1 });
    await expect(next).resolves.toMatchObject({ durationSec: 1 });
  });

  it('同一时间只跑一个工作（BUSY），cancel()/stop() 可结束 worker', async () => {
    const { host, records } = makeHost();
    const first = host.transcribe({ path: MEDIA });
    await Promise.resolve();
    await expect(host.transcribe({ path: MEDIA })).rejects.toMatchObject({ code: 'BUSY' });
    expect(records).toHaveLength(1);
    host.cancel();
    await expect(first).rejects.toMatchObject({ code: 'CANCELLED' });
    expect(records[0].child.killCalls).toBe(1);

    const second = host.transcribe({ path: MEDIA });
    await Promise.resolve();
    host.stop();
    await expect(second).rejects.toMatchObject({ code: 'STOPPED' });
    expect(records[1].child.killCalls).toBe(1);
    expect(() => host.cancel()).not.toThrow();
    expect(() => host.stop()).not.toThrow();
  });

  it('requestTimeoutMs 超时回 TIMEOUT 并 kill worker', async () => {
    const { host, records } = makeHost({ requestTimeoutMs: 5 });
    const pending = host.transcribe({ path: MEDIA });
    await expect(pending).rejects.toMatchObject({ code: 'TIMEOUT' });
    expect(records).toHaveLength(1);
    expect(records[0].child.killCalls).toBe(1);
    await flushMicrotasks();
  });

  it('进度回调抛错不影响协议解析', async () => {
    const { host, records } = makeHost();
    const pending = host.transcribe({
      path: MEDIA,
      onProgress: () => {
        throw new Error('listener exploded');
      },
    });
    await Promise.resolve();
    records[0].child.send({ id: 1, type: 'segment', start: 0, end: 1, text: 'x', duration: 1 });
    records[0].child.send({ id: 1, type: 'done', language: 'zh', duration: 1 });
    await expect(pending).resolves.toMatchObject({
      segments: [{ start: 0, end: 1, text: 'x' }],
    });
  });
});
