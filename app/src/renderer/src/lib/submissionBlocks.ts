// S130: partner replies in a team channel may carry 【提交】…【/提交】 blocks (same rules as
// service/src/submissions.rs). The team chat strips the blocks that the service accepts and
// leaves a one-line hint; malformed blocks stay as plain text. Direct chats are never stripped.
export const SUBMISSION_OPEN = '【提交】';
export const SUBMISSION_CLOSE = '【/提交】';
export const SUBMISSION_MAX_PER_MESSAGE = 2;
const MAX_TITLE_CHARS = 100;
const MAX_SUMMARY_CHARS = 1000;
const MAX_COMMIT_CHARS = 100;
const MAX_FILES = 20;
const MAX_FILE_PATH_CHARS = 300;

export interface ParsedSubmissionBlock {
  title: string;
  summary: string;
  commit: string | null;
  files: string[];
}

const FIELDS = [
  ['成果', 'title'],
  ['摘要', 'summary'],
  ['提交', 'commit'],
  ['文件', 'file'],
] as const;

function fieldOfLine(line: string): { key: (typeof FIELDS)[number][1]; value: string } | null {
  for (const [label, key] of FIELDS) {
    if (!line.startsWith(label)) continue;
    const rest = line.slice(label.length).replace(/^[ \t\u3000]+/, '');
    if (!rest.startsWith('：') && !rest.startsWith(':')) continue;
    const value = rest.slice(1).trim();
    return { key, value };
  }
  return null;
}

/** Parse one block body (the text between 【提交】 and 【/提交】); null when it is not a valid submission. */
export function parseSubmissionBlock(content: string): ParsedSubmissionBlock | null {
  if (content.includes(SUBMISSION_OPEN) || content.includes(SUBMISSION_CLOSE)) return null;
  let title: string | null = null;
  let summary: string | null = null;
  let commit: string | null = null;
  const files: string[] = [];
  for (const raw of content.split('\n')) {
    const line = raw.replace(/\r$/, '').trim();
    if (!line) continue;
    const field = fieldOfLine(line);
    if (!field || !field.value) return null;
    switch (field.key) {
      case 'title':
        if (title !== null || Array.from(field.value).length > MAX_TITLE_CHARS) return null;
        title = field.value;
        break;
      case 'summary':
        if (summary !== null || Array.from(field.value).length > MAX_SUMMARY_CHARS) return null;
        summary = field.value;
        break;
      case 'commit':
        if (commit !== null || Array.from(field.value).length > MAX_COMMIT_CHARS) return null;
        commit = field.value;
        break;
      case 'file':
        if (files.length >= MAX_FILES || Array.from(field.value).length > MAX_FILE_PATH_CHARS) return null;
        files.push(field.value);
        break;
    }
  }
  if (title === null || summary === null) return null;
  return { title, summary, commit, files };
}

/** Strip the first (at most two) valid 【提交】 blocks; count how many were stripped. */
export function stripSubmissionBlocks(text: string): { body: string; count: number } {
  const spans: Array<[number, number]> = [];
  let rest = text;
  let base = 0;
  while (spans.length < SUBMISSION_MAX_PER_MESSAGE) {
    const start = rest.indexOf(SUBMISSION_OPEN);
    if (start < 0) break;
    const after = start + SUBMISSION_OPEN.length;
    const closeAt = rest.indexOf(SUBMISSION_CLOSE, after);
    if (closeAt < 0) break;
    const content = rest.slice(after, closeAt);
    if (content.includes(SUBMISSION_OPEN)) {
      // Another opener before the closer: the outer one is not a block; keep scanning from it.
      rest = rest.slice(after);
      base += after;
      continue;
    }
    const consumed = after + (closeAt - after) + SUBMISSION_CLOSE.length;
    if (parseSubmissionBlock(content)) spans.push([base + start, base + consumed]);
    rest = rest.slice(consumed);
    base += consumed;
  }
  if (spans.length === 0) return { body: text, count: 0 };
  let body = text;
  for (let i = spans.length - 1; i >= 0; i--) {
    const [start, end] = spans[i]!;
    body = body.slice(0, start) + body.slice(end);
  }
  body = body
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  return { body, count: spans.length };
}
