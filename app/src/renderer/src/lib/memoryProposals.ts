import type { MessageKey } from '@/i18n/locales/zh-CN';

/**
 * S114 团队记忆本：伙伴回复里的「记忆提议」块。
 *
 * 约定（protocol/promptRules 的团队说明）：一则回复最多 3 块，一块一条，写成
 *   【记忆提议】要用户记住的一句话【/记忆提议】
 * 画面上把块从正文拿掉，改成「记下来／不用了」卡片；超过 3 块的只拿掉、不显示卡片。
 * 文字规则照 service/src/memory.rs 的 `clean()`：空白连段收成一个空格、其他控制字符
 * 拒绝、trim 后 1～200 字（以码点计）。
 */
export const MEMORY_PROPOSAL_OPEN = '【记忆提议】';
export const MEMORY_PROPOSAL_CLOSE = '【/记忆提议】';
export const MEMORY_PROPOSAL_MAX = 3;
export const MEMORY_TEXT_MAX = 200;

export type MemoryTextProblem = 'empty' | 'tooLong' | 'control';

export interface ParsedMemoryProposals {
  /** 拿掉所有成对提议块后的正文（没有提议块时原样返回）。 */
  body: string;
  /** 前 3 块去掉首尾空白的内容，按出现顺序。 */
  proposals: string[];
}

export function parseMemoryProposals(text: string): ParsedMemoryProposals {
  const src = typeof text === 'string' ? text : '';
  if (!src.includes(MEMORY_PROPOSAL_OPEN)) return { body: src, proposals: [] };
  const proposals: string[] = [];
  let body = '';
  let at = 0;
  while (at < src.length) {
    const open = src.indexOf(MEMORY_PROPOSAL_OPEN, at);
    if (open === -1) {
      body += src.slice(at);
      break;
    }
    const close = src.indexOf(MEMORY_PROPOSAL_CLOSE, open + MEMORY_PROPOSAL_OPEN.length);
    if (close === -1) {
      // 没闭合的标记：整段照原样留在正文，不吞掉后面的字。
      body += src.slice(at);
      break;
    }
    body += src.slice(at, open);
    const inner = cleanMemoryText(src.slice(open + MEMORY_PROPOSAL_OPEN.length, close));
    if (inner && proposals.length < MEMORY_PROPOSAL_MAX) proposals.push(inner);
    at = close + MEMORY_PROPOSAL_CLOSE.length;
  }
  // 拿掉块之后收一下留下的空行。
  body = body
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  return { body, proposals };
}

/** 单行化并 trim（与 service 的 clean 相同）。 */
export function cleanMemoryText(raw: string): string {
  return String(raw ?? '')
    .replace(/[ \n\r\t]+/g, ' ')
    .trim();
}

/** 与 service 相同的检查顺序：控制字符 → 空 → 过长。 */
export function memoryTextProblem(raw: string): MemoryTextProblem | null {
  const src = String(raw ?? '');
  for (const ch of src) {
    if (ch === ' ' || ch === '\n' || ch === '\r' || ch === '\t') continue;
    const cp = ch.codePointAt(0) ?? 0;
    if (cp < 0x20 || (cp >= 0x7f && cp <= 0x9f)) return 'control';
  }
  const clean = cleanMemoryText(src);
  if (!clean) return 'empty';
  if (Array.from(clean).length > MEMORY_TEXT_MAX) return 'tooLong';
  return null;
}

export function memoryProblemKey(problem: MemoryTextProblem): MessageKey {
  if (problem === 'empty') return 'team.memory.needText';
  if (problem === 'tooLong') return 'team.memory.tooLong';
  return 'team.memory.badText';
}

/** 服务错误码 → 画面上的白话（不显示原始码）。 */
export function memoryErrorKey(code: string): MessageKey {
  if (code === 'TOO_LARGE') return 'team.memory.full';
  if (code === 'INVALID') return 'team.memory.badText';
  if (code === 'NOT_FOUND') return 'team.memory.gone';
  if (code === 'REVISION_CONFLICT') return 'team.memory.conflict';
  return 'team.memory.saveFailed';
}
