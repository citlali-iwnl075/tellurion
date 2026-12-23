/**
 * S127 伙伴提问：团队频道伙伴回复里的「【提问】…【/提问】」块。
 *
 * 解析规则照 service/src/questions.rs 的 parse / parse_block（两边必须一致）：
 * - 一块 = 开头标记 `【提问】` 到后面最近的 `【/提问】`；
 * - 内容里若先遇到没闭合的开头标记，丢掉前面那个，从里面那个重新找；
 * - 一行去掉首尾空白后：空的跳过；`- ` 开头算选项（选项文字去空白后不能为空）；单独 `-` 算坏块；
 *   还没见到选项时算正文行；见过选项后还有别的行算坏块；
 * - 选项要么 0 个，要么 2–6 个（1 个或超过 6 个都算坏块）；
 * - 正文行至少要有一行，合起来（码点数）不超过 1000；每个选项不超过 200；
 * - 没闭合的块不算；一则最多 2 个有效块，第 2 个之后的有效块服务端不认，画面上也当普通文字原样留着。
 *
 * 画面只把有效的块从正文拿掉（`stripQuestionBlocks`），坏块与多余块照原样显示。
 */
export const QUESTION_OPEN = '【提问】';
export const QUESTION_CLOSE = '【/提问】';
export const QUESTION_MAX_PER_MESSAGE = 2;
export const QUESTION_MIN_OPTIONS = 2;
export const QUESTION_MAX_OPTIONS = 6;
export const QUESTION_MAX_BODY_CHARS = 1000;
export const QUESTION_MAX_OPTION_CHARS = 200;

export interface QuestionBlock {
  body: string;
  options: string[];
}

export interface StripQuestionsResult {
  /** 拿掉有效块之后的正文（没有有效块时原样返回）。 */
  body: string;
  /** 拿掉的有效块数（最多 2）。 */
  count: number;
}

/** 一块的内容是不是服务端认的形状；是就返回正文与选项。 */
export function parseQuestionBlock(content: string): QuestionBlock | null {
  if (content.includes(QUESTION_OPEN) || content.includes(QUESTION_CLOSE)) return null;
  const bodyLines: string[] = [];
  const optionLines: string[] = [];
  for (const raw of content.split('\n')) {
    const line = (raw.endsWith('\r') ? raw.slice(0, -1) : raw).trim();
    if (!line) continue;
    if (line.startsWith('- ')) {
      const option = line.slice(2).trim();
      if (!option) return null;
      optionLines.push(option);
    } else if (line === '-') {
      return null;
    } else if (optionLines.length === 0) {
      bodyLines.push(line);
    } else {
      return null;
    }
  }
  const optionCount = optionLines.length;
  if (optionCount !== 0 && (optionCount < QUESTION_MIN_OPTIONS || optionCount > QUESTION_MAX_OPTIONS)) return null;
  if (bodyLines.length === 0) return null;
  const body = bodyLines.join('\n');
  if (Array.from(body).length > QUESTION_MAX_BODY_CHARS) return null;
  for (const option of optionLines) {
    if (Array.from(option).length > QUESTION_MAX_OPTION_CHARS) return null;
  }
  return { body, options: optionLines };
}

/** 从正文里拿掉服务端认的有效提问块（最多 2 块）。 */
export function stripQuestionBlocks(text: string): StripQuestionsResult {
  const src = typeof text === 'string' ? text : '';
  if (!src.includes(QUESTION_OPEN)) return { body: src, count: 0 };
  const spans: Array<[number, number]> = [];
  let rest = src;
  let base = 0;
  while (spans.length < QUESTION_MAX_PER_MESSAGE) {
    const start = rest.indexOf(QUESTION_OPEN);
    if (start === -1) break;
    const after = rest.slice(start + QUESTION_OPEN.length);
    const end = after.indexOf(QUESTION_CLOSE);
    if (end === -1) break;
    const content = after.slice(0, end);
    if (content.includes(QUESTION_OPEN)) {
      // 前面有个没闭合的开头：丢掉它，从里面那个重新找。
      rest = after;
      base += start + QUESTION_OPEN.length;
      continue;
    }
    const consumed = start + QUESTION_OPEN.length + end + QUESTION_CLOSE.length;
    if (parseQuestionBlock(content)) {
      const absStart = base + start;
      spans.push([absStart, base + consumed]);
    }
    rest = rest.slice(consumed);
    base += consumed;
  }
  if (spans.length === 0) return { body: src, count: 0 };
  let body = '';
  let at = 0;
  for (const [s, e] of spans) {
    body += src.slice(at, s);
    at = e;
  }
  body += src.slice(at);
  body = body
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  return { body, count: spans.length };
}
