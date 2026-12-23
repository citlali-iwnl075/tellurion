/**
 * S415: Codex 会话标题。
 *
 * - ② 团队：团队名（私聊用伙伴的显示名）。
 * - ③ 团队 · 任务名；没有任务名时只用团队名。
 * - 名称先去掉控制字符（含换行、tab），空白收成单空格，最长 80 个字（按 Unicode 码点算）。
 */
import type { CodexHistoryMode } from './settings';

export const CODEX_HISTORY_NAME_MAX = 80;
export const CODEX_HISTORY_NAME_SEPARATOR = ' · ';

// C0 / DEL / C1 控制字符（\n \r \t 都在 C0 里，一并去掉）。
const CONTROL_RE = /[\u0000-\u001F\u007F-\u009F]/g;

export function sanitizeCodexHistoryName(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  const cleaned = raw.replace(CONTROL_RE, '').replace(/\s+/g, ' ').trim();
  const chars = Array.from(cleaned);
  if (chars.length <= CODEX_HISTORY_NAME_MAX) return cleaned;
  return chars.slice(0, CODEX_HISTORY_NAME_MAX).join('').trim();
}

export interface CodexHistoryNameInput {
  mode: CodexHistoryMode;
  /** 团队频道：团队名；私聊：伙伴的显示名。 */
  baseName?: unknown;
  /** 任务名（只有 mode === 'task' 时会用到）。 */
  taskTitle?: unknown;
}

export function codexHistoryName(input: CodexHistoryNameInput): string {
  if (input.mode === 'off') return '';
  const base = sanitizeCodexHistoryName(input.baseName);
  if (input.mode === 'team') return base;
  const task = sanitizeCodexHistoryName(input.taskTitle);
  if (!task) return base;
  if (!base) return task;
  const sepLen = Array.from(CODEX_HISTORY_NAME_SEPARATOR).length;
  const baseChars = Array.from(base);
  const taskChars = Array.from(task);
  if (baseChars.length + sepLen + taskChars.length <= CODEX_HISTORY_NAME_MAX) {
    return `${base}${CODEX_HISTORY_NAME_SEPARATOR}${task}`;
  }
  // 太长时优先保住完整的团队名，裁任务名；连团队名都放不下就只留团队名（已 ≤ 80）。
  const budget = CODEX_HISTORY_NAME_MAX - baseChars.length - sepLen;
  if (budget >= 1) {
    const cut = taskChars.slice(0, budget).join('').trim();
    return `${base}${CODEX_HISTORY_NAME_SEPARATOR}${cut}`;
  }
  return base;
}
