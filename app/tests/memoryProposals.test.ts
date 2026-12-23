import { describe, expect, it } from 'vitest';
import {
  cleanMemoryText,
  memoryErrorKey,
  memoryProblemKey,
  memoryTextProblem,
  MEMORY_PROPOSAL_CLOSE,
  MEMORY_PROPOSAL_OPEN,
  parseMemoryProposals,
} from '@/lib/memoryProposals';

const block = (s: string) => MEMORY_PROPOSAL_OPEN + s + MEMORY_PROPOSAL_CLOSE;

describe('parseMemoryProposals (S114)', () => {
  it('leaves a message without the markers exactly as it was', () => {
    const text = '只是普通回复。\n\n- 第一点\n- 第二点\n';
    const out = parseMemoryProposals(text);
    expect(out.body).toBe(text);
    expect(out.proposals).toEqual([]);
  });

  it('takes a closed block out of the body and keeps its text as a proposal', () => {
    const out = parseMemoryProposals(`方案好了。\n\n${block('汇报一律先写简体中文。')}\n`);
    expect(out.body).toBe('方案好了。');
    expect(out.proposals).toEqual(['汇报一律先写简体中文。']);
  });

  it('collapses whitespace inside a proposal and skips empty blocks', () => {
    const out = parseMemoryProposals(`前面${block('  第一行\n第二行  ')}中间${block('   ')}后面`);
    expect(out.proposals).toEqual(['第一行 第二行']);
    expect(out.body).toBe('前面中间后面');
  });

  it('keeps at most 3 proposals but still strips the extras from the body', () => {
    const text = [block('一'), block('二'), block('三'), block('四')].join('\n') + '\n正文结尾';
    const out = parseMemoryProposals(text);
    expect(out.proposals).toEqual(['一', '二', '三']);
    expect(out.body).toBe('正文结尾');
    expect(out.body).not.toContain('四');
  });

  it('leaves an unclosed marker untouched and stops scanning there', () => {
    const text = `正文\n${MEMORY_PROPOSAL_OPEN}没写完的一句\n还有后文`;
    const out = parseMemoryProposals(text);
    expect(out.body).toBe(text);
    expect(out.proposals).toEqual([]);
  });

  it('keeps a trailing block working even when there is no body left', () => {
    const out = parseMemoryProposals(block('只有提议'));
    expect(out.body).toBe('');
    expect(out.proposals).toEqual(['只有提议']);
  });

  it('tidies the blank lines the removed block leaves behind', () => {
    const out = parseMemoryProposals(`第一段\n\n${block('记一下')}\n\n\n第二段`);
    expect(out.body).toBe('第一段\n\n第二段');
  });

  it('handles two adjacent blocks with no separator', () => {
    const out = parseMemoryProposals(`${block('甲')}${block('乙')}`);
    expect(out.proposals).toEqual(['甲', '乙']);
    expect(out.body).toBe('');
  });
});

describe('memory text rules (mirror of service/src/memory.rs)', () => {
  it('collapses whitespace runs into one space and trims', () => {
    expect(cleanMemoryText('  a \n\t b\r\n  c  ')).toBe('a b c');
  });

  it('accepts 1..200 characters and rejects empty / too long / control characters', () => {
    expect(memoryTextProblem('x')).toBeNull();
    expect(memoryTextProblem('字'.repeat(200))).toBeNull();
    expect(memoryTextProblem('字'.repeat(201))).toBe('tooLong');
    expect(memoryTextProblem('   \n\t ')).toBe('empty');
    expect(memoryTextProblem('a\u0007b')).toBe('control');
    expect(memoryTextProblem('a\u0085b')).toBe('control');
    // allowed whitespace characters are collapsed, not rejected
    expect(memoryTextProblem('a\tb\nc')).toBeNull();
  });

  it('counts code points, not UTF-16 units, so 200 emoji still fit', () => {
    expect(memoryTextProblem('😀'.repeat(200))).toBeNull();
    expect(memoryTextProblem('😀'.repeat(201))).toBe('tooLong');
  });

  it('maps problems and service error codes to i18n keys', () => {
    expect(memoryProblemKey('empty')).toBe('team.memory.needText');
    expect(memoryProblemKey('tooLong')).toBe('team.memory.tooLong');
    expect(memoryProblemKey('control')).toBe('team.memory.badText');
    expect(memoryErrorKey('TOO_LARGE')).toBe('team.memory.full');
    expect(memoryErrorKey('INVALID')).toBe('team.memory.badText');
    expect(memoryErrorKey('NOT_FOUND')).toBe('team.memory.gone');
    expect(memoryErrorKey('REVISION_CONFLICT')).toBe('team.memory.conflict');
    expect(memoryErrorKey('SOMETHING_ELSE')).toBe('team.memory.saveFailed');
  });
});
