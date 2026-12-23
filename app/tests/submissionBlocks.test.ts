import { describe, expect, it } from 'vitest';
import {
  SUBMISSION_CLOSE,
  SUBMISSION_MAX_PER_MESSAGE,
  SUBMISSION_OPEN,
  parseSubmissionBlock,
  stripSubmissionBlocks,
} from '@/lib/submissionBlocks';

const GOOD = '成果：季度预算表\n摘要：整理好月缴年缴两版\n提交：abc1234\n文件：src/pricing.ts\n文件：research/pricing.md';

describe('S130 submission blocks (same rules as service/src/submissions.rs)', () => {
  it('parses title/summary/commit/files with full-width or half-width colon, CRLF and optional commit', () => {
    expect(parseSubmissionBlock(GOOD)).toEqual({
      title: '季度预算表',
      summary: '整理好月缴年缴两版',
      commit: 'abc1234',
      files: ['src/pricing.ts', 'research/pricing.md'],
    });
    expect(parseSubmissionBlock('成果: 标题\n摘要: 摘要文字\r\n文件： a.md ')).toEqual({
      title: '标题',
      summary: '摘要文字',
      commit: null,
      files: ['a.md'],
    });
    // Spaces / tabs between the key and the colon are allowed, like Rust's trim_start_matches.
    expect(parseSubmissionBlock('成果 \t：标题\n摘要：内容')).toEqual({
      title: '标题',
      summary: '内容',
      commit: null,
      files: [],
    });
  });

  it('rejects malformed blocks: missing title/summary, duplicate field, empty value, unknown key, nested markers, limits', () => {
    expect(parseSubmissionBlock('摘要：少了标题')).toBeNull();
    expect(parseSubmissionBlock('成果：少了摘要')).toBeNull();
    expect(parseSubmissionBlock('成果：甲\n成果：乙\n摘要：s')).toBeNull();
    expect(parseSubmissionBlock('成果：\n摘要：s')).toBeNull();
    expect(parseSubmissionBlock('成果：甲\n摘要：s\n作者：某人')).toBeNull();
    expect(parseSubmissionBlock('成果：甲\n摘要：s\n【提交】嵌套')).toBeNull();
    expect(parseSubmissionBlock(`成果：${'标'.repeat(101)}\n摘要：s`)).toBeNull();
    expect(parseSubmissionBlock(`成果：甲\n摘要：${'文'.repeat(1001)}`)).toBeNull();
    expect(parseSubmissionBlock(`成果：甲\n摘要：s\n提交：${'a'.repeat(101)}`)).toBeNull();
    expect(parseSubmissionBlock(`成果：甲\n摘要：s\n文件：${'p/'.repeat(151)}a`)).toBeNull();
    // 20 files are fine, 21 are refused.
    const twenty = ['成果：甲', '摘要：s', ...Array.from({ length: 20 }, (_, i) => `文件：f${i}.md`)].join('\n');
    const twentyOne = `${twenty}\n文件：f20.md`;
    expect(parseSubmissionBlock(twenty)?.files).toHaveLength(20);
    expect(parseSubmissionBlock(twentyOne)).toBeNull();
    // Code-point counting, not UTF-16 units: 100 astral chars are accepted, 101 refused.
    expect(parseSubmissionBlock(`成果：${'😀'.repeat(100)}\n摘要：s`)).not.toBeNull();
    expect(parseSubmissionBlock(`成果：${'😀'.repeat(101)}\n摘要：s`)).toBeNull();
  });

  it('strips valid blocks from a team reply and reports the count', () => {
    const text = `做完了，放在下面。\n\n${SUBMISSION_OPEN}\n${GOOD}\n${SUBMISSION_CLOSE}\n\n有问题再说。`;
    const res = stripSubmissionBlocks(text);
    expect(res.count).toBe(1);
    expect(res.body).toBe('做完了，放在下面。\n\n有问题再说。');
    expect(res.body).not.toContain(SUBMISSION_OPEN);
    expect(res.body).not.toContain('季度预算表');
  });

  it('handles two blocks and ignores a third (service parses at most two)', () => {
    const block = `${SUBMISSION_OPEN}\n${GOOD}\n${SUBMISSION_CLOSE}`;
    const two = `一\n${block}\n二\n${block}\n三`;
    expect(SUBMISSION_MAX_PER_MESSAGE).toBe(2);
    const r2 = stripSubmissionBlocks(two);
    expect(r2.count).toBe(2);
    expect(r2.body).toBe('一\n\n二\n\n三');
    // A third block stays in the body as plain text, just like the service ignores it.
    const three = `${block}${block}${block}`;
    const r3 = stripSubmissionBlocks(three);
    expect(r3.count).toBe(2);
    expect(r3.body).toBe(block);
    expect(r3.body).toContain(SUBMISSION_OPEN);
  });

  it('keeps malformed blocks as plain text; still strips a later valid one', () => {
    const bad = `${SUBMISSION_OPEN}只有一个字段${SUBMISSION_CLOSE}`;
    const onlyBad = stripSubmissionBlocks(`前文\n${bad}\n后文`);
    expect(onlyBad).toEqual({ body: `前文\n${bad}\n后文`, count: 0 });
    const mixed = `前文\n${bad}\n${SUBMISSION_OPEN}\n${GOOD}\n${SUBMISSION_CLOSE}`;
    const res = stripSubmissionBlocks(mixed);
    expect(res.count).toBe(1);
    expect(res.body).toBe(`前文\n${bad}`);
  });

  it('treats an unclosed or nested opener as plain text and trims blank lines left behind', () => {
    expect(stripSubmissionBlocks(`前面\n${SUBMISSION_OPEN}\n${GOOD}`)).toEqual({
      body: `前面\n${SUBMISSION_OPEN}\n${GOOD}`,
      count: 0,
    });
    // Outer opener with another opener before the closer is not a block; the inner valid block still is.
    const nested = `${SUBMISSION_OPEN} 外层 ${SUBMISSION_OPEN}\n${GOOD}\n${SUBMISSION_CLOSE}`;
    const res = stripSubmissionBlocks(nested);
    expect(res.count).toBe(1);
    expect(res.body).toBe(`${SUBMISSION_OPEN} 外层`);
    expect(stripSubmissionBlocks('没有块，原样')).toEqual({ body: '没有块，原样', count: 0 });
  });

  it('leaves question blocks untouched (each feature strips only its own fence)', () => {
    const text = `【提问】要哪个？\n- 甲\n- 乙\n【/提问】\n${SUBMISSION_OPEN}\n${GOOD}\n${SUBMISSION_CLOSE}`;
    const res = stripSubmissionBlocks(text);
    expect(res.count).toBe(1);
    expect(res.body).toBe('【提问】要哪个？\n- 甲\n- 乙\n【/提问】');
  });
});
