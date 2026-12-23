import { describe, expect, it } from 'vitest';
import {
  QUESTION_CLOSE,
  QUESTION_MAX_BODY_CHARS,
  QUESTION_MAX_OPTION_CHARS,
  QUESTION_OPEN,
  parseQuestionBlock,
  stripQuestionBlocks,
} from '@/lib/questionBlocks';

const block = (content: string) => QUESTION_OPEN + content + QUESTION_CLOSE;

describe('S127 question blocks (mirrors service/src/questions.rs parse)', () => {
  it('strips a free-form question block at the end and keeps the text before it', () => {
    const r = stripQuestionBlocks('先说明一下。\n【提问】要用哪一个资料库？【/提问】');
    expect(r).toEqual({ body: '先说明一下。', count: 1 });
  });

  it('strips two-to-six option blocks and rejects 1 or 7+ options (kept as plain text)', () => {
    const three = stripQuestionBlocks('我来问一下。\n【提问】要用哪一个资料库？\n- SQLite\n- PostgreSQL\n- MySQL\n【/提问】\n');
    expect(three).toEqual({ body: '我来问一下。', count: 1 });
    expect(parseQuestionBlock('要用哪一个资料库？\n- SQLite\n- PostgreSQL\n- MySQL')).toEqual({
      body: '要用哪一个资料库？',
      options: ['SQLite', 'PostgreSQL', 'MySQL'],
    });

    const two = stripQuestionBlocks('【提问】二选一\n- 甲\n- 乙【/提问】');
    expect(two).toEqual({ body: '', count: 1 });

    const six = '【提问】六选一\n- 1\n- 2\n- 3\n- 4\n- 5\n- 6\n【/提问】';
    expect(parseQuestionBlock('六选一\n- 1\n- 2\n- 3\n- 4\n- 5\n- 6')?.options).toHaveLength(6);
    expect(stripQuestionBlocks(six)).toEqual({ body: '', count: 1 });

    const one = '【提问】问题\n- 只有一个\n【/提问】';
    expect(stripQuestionBlocks(one)).toEqual({ body: one, count: 0 });
    const seven = '【提问】问题\n- 1\n- 2\n- 3\n- 4\n- 5\n- 6\n- 7\n【/提问】';
    expect(stripQuestionBlocks(seven)).toEqual({ body: seven, count: 0 });
  });

  it('trims at most two valid blocks per message; later blocks stay as plain text', () => {
    const text = '【提问】一【/提问】文字【提问】二\n- 甲\n- 乙【/提问】中间【提问】三【/提问】';
    const r = stripQuestionBlocks(text);
    expect(r).toEqual({ body: '文字中间【提问】三【/提问】', count: 2 });
  });

  it('leaves malformed blocks untouched', () => {
    const cases = [
      '【提问】没有收尾',
      '【提问】【/提问】',
      '【提问】\n- 甲\n- 乙\n【/提问】',
      '【提问】问题\n- \n- 乙\n【/提问】',
      '【提问】问题\n- 甲\n- 乙\n又写了一行\n【/提问】',
      '【提问】问题\n-\n- 乙\n【/提问】',
      '没有问题围栏的文字',
    ];
    for (const text of cases) expect(stripQuestionBlocks(text)).toEqual({ body: text, count: 0 });
  });

  it('an unclosed outer opener does not swallow a later valid block: the valid one is stripped, the opener stays', () => {
    const text = '【提问】忘了收尾…… 然后【提问】真正的问题\n- 甲\n- 乙【/提问】';
    expect(stripQuestionBlocks(text)).toEqual({ body: '【提问】忘了收尾…… 然后', count: 1 });
  });

  it('enforces length limits in code points (Chinese counts as one)', () => {
    const atLimit = block('问'.repeat(QUESTION_MAX_BODY_CHARS));
    expect(stripQuestionBlocks(atLimit)).toEqual({ body: '', count: 1 });
    const over = block('问'.repeat(QUESTION_MAX_BODY_CHARS + 1));
    expect(stripQuestionBlocks(over)).toEqual({ body: over, count: 0 });

    const optionLimit = block(`问题\n- ${'选'.repeat(QUESTION_MAX_OPTION_CHARS)}\n- 乙\n`);
    expect(stripQuestionBlocks(optionLimit)).toEqual({ body: '', count: 1 });
    const optionOver = block(`问题\n- ${'选'.repeat(QUESTION_MAX_OPTION_CHARS + 1)}\n- 乙\n`);
    expect(stripQuestionBlocks(optionOver)).toEqual({ body: optionOver, count: 0 });
  });

  it('handles CRLF line endings and a block with no text around it', () => {
    expect(stripQuestionBlocks('开头\r\n【提问】问题\r\n- 甲\r\n- 乙\r\n【/提问】\r\n结尾')).toEqual({
      body: '开头\r\n\r\n结尾',
      count: 1,
    });
    expect(stripQuestionBlocks('【提问】只有问题【/提问】')).toEqual({ body: '', count: 1 });
  });
});
