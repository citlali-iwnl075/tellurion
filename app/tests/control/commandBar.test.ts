import { describe, expect, it } from 'vitest';
import {
  BAR_SEND_MAX,
  barErrorKind,
  parseBarCommand,
  withBarSourceNote,
} from '../../src/shared/control/commandBar';

describe('command bar lines', () => {
  it('opens everyday programs, folders and https addresses here', () => {
    expect(parseBarCommand('打开记事本')).toEqual({
      kind: 'open',
      plan: { target: 'notepad', label: '记事本', review: undefined },
    });
    expect(parseBarCommand('open chrome')).toMatchObject({ kind: 'open', plan: { target: 'chrome' } });
    expect(parseBarCommand('打开 下载')).toMatchObject({
      kind: 'open',
      plan: { target: 'explorer.exe', args: 'shell:Downloads' },
    });
    expect(parseBarCommand('打开 https://example.com/a')).toMatchObject({
      kind: 'open',
      plan: { target: 'https://example.com/a' },
    });
  });

  it('sends anything that would need approval to the partner instead', () => {
    expect(parseBarCommand('打开 shutdown')).toEqual({ kind: 'send', text: '打开 shutdown' });
    expect(parseBarCommand('打开 C:\\Windows\\regedit.exe')).toMatchObject({ kind: 'send' });
    expect(parseBarCommand('打开 http://example.com')).toMatchObject({ kind: 'send' });
    expect(parseBarCommand('open notepad & calc')).toMatchObject({ kind: 'send' });
    expect(parseBarCommand('把桌面上的截图移到下载')).toEqual({ kind: 'send', text: '把桌面上的截图移到下载' });
  });

  it('searches in the browser', () => {
    expect(parseBarCommand('搜索 台北 天气')).toEqual({
      kind: 'search',
      url: 'https://www.bing.com/search?q=%E5%8F%B0%E5%8C%97%20%E5%A4%A9%E6%B0%94',
    });
  });

  it('ignores empty lines and strips control characters', () => {
    expect(parseBarCommand('   ')).toBeUndefined();
    expect(parseBarCommand('a\u0007b')).toEqual({ kind: 'send', text: 'a b' });
    // a sentence sent with the source note keeps its own line when main reads it again
    expect(parseBarCommand('第一行\n第二行')).toEqual({ kind: 'send', text: '第一行\n第二行' });
    expect((parseBarCommand('x'.repeat(5000)) as { text: string }).text).toHaveLength(2000);
  });
});

describe('command bar send errors', () => {
  it('reads a missing target and a busy partner in plain words', () => {
    expect(barErrorKind('(404) Conversation not found')).toBe('gone');
    expect(barErrorKind('(409) conversation is busy')).toBe('busy');
    expect(barErrorKind('runtime busy')).toBe('busy');
    expect(barErrorKind('(500) boom')).toBeUndefined();
  });
});

describe('command bar source note (S166 #101)', () => {
  it('appends a source line in each of the four languages, after the body', () => {
    expect(withBarSourceNote('zh-CN', '总结一下进度')).toBe('总结一下进度\n（来自这台电脑上的悬浮指令条）');
    expect(withBarSourceNote('zh-TW', '總結一下進度')).toBe('總結一下進度\n（來自這台電腦上的懸浮指令列）');
    expect(withBarSourceNote('en', 'sum up the progress')).toBe(
      'sum up the progress\n(From the floating command bar on this computer)',
    );
    expect(withBarSourceNote('ja', '進捗をまとめて')).toBe('進捗をまとめて\n（このパソコン上のコマンドバーから）');
  });

  it('only notes where the sentence came from, it does not turn it into a computer-control request', () => {
    const sent = withBarSourceNote('zh-CN', '总结一下进度');
    expect(sent.startsWith('总结一下进度')).toBe(true);
    expect(sent).not.toContain('帮我用电脑');
    expect(sent).not.toContain('操控');
  });

  it('keeps the whole sent line within BAR_SEND_MAX, and leaves blank text alone', () => {
    expect(BAR_SEND_MAX).toBe(2000);
    const long = withBarSourceNote('zh-CN', '字'.repeat(5000));
    expect(long).toHaveLength(BAR_SEND_MAX);
    expect(long.endsWith('\n（来自这台电脑上的悬浮指令条）')).toBe(true);
    expect(long.startsWith('字')).toBe(true);
    expect(withBarSourceNote('zh-CN', '   ')).toBe('');
  });

  it('is still read as one plain sentence by the main-side parser', () => {
    const sent = withBarSourceNote('zh-CN', '总结一下进度');
    expect(parseBarCommand(sent)).toEqual({ kind: 'send', text: sent });
  });
});

// S166 self-review: clipping a long sentence must not split a surrogate pair (a lone surrogate
// becomes "\ud83d" in JSON and the Rust service rejects the body).
describe('S166 self-review: clipping keeps surrogate pairs whole', () => {
  const LONE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

  it('parseBarCommand drops the whole emoji at the 2000-unit edge', () => {
    const parsed = parseBarCommand('a'.repeat(BAR_SEND_MAX - 1) + '\u{1F600}');
    expect(parsed?.kind).toBe('send');
    const text = (parsed as { text: string }).text;
    expect(text.length).toBe(BAR_SEND_MAX - 1);
    expect(text).toBe('a'.repeat(BAR_SEND_MAX - 1));
    expect(LONE.test(text)).toBe(false);
  });

  it('withBarSourceNote never leaves half a surrogate pair before the note', () => {
    const tailLen = withBarSourceNote('zh-CN', 'x').length - 1;
    const room = BAR_SEND_MAX - tailLen;
    const body = 'a'.repeat(room - 1) + '\u{1F600}';
    const sent = withBarSourceNote('zh-CN', body);
    expect(sent.length).toBeLessThanOrEqual(BAR_SEND_MAX);
    expect(sent).toBe('a'.repeat(room - 1) + '\n（来自这台电脑上的悬浮指令条）');
    expect(LONE.test(sent)).toBe(false);
  });
});
