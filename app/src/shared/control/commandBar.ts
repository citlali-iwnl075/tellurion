// 改写自旧版 desktop/packages/desktop/src/common/chat/desktopControlCore.ts
// Parsing for the floating command bar: "open / 打开", "search / 搜索", or send to the chosen partner.

import { planOpen, type OpenPlan } from './desktopControlRules';

/** Everyday names people say for the common programs, so "打开记事本" works without a model. */
const APP_ALIASES: Record<string, string> = {
  记事本: 'notepad',
  计算器: 'calc',
  画图: 'mspaint',
  浏览器: 'msedge',
  edge: 'msedge',
  谷歌浏览器: 'chrome',
  资源管理器: 'explorer',
  文件资源管理器: 'explorer',
  此电脑: 'explorer',
  截图工具: 'snippingtool',
  word: 'winword',
  powerpoint: 'powerpnt',
  ppt: 'powerpnt',
  vscode: 'code',
  'vs code': 'code',
  // zh-TW / ja names, so the hint shown in those languages works too
  記事本: 'notepad',
  小算盤: 'calc',
  計算機: 'calc',
  小畫家: 'mspaint',
  瀏覽器: 'msedge',
  檔案總管: 'explorer',
  剪取工具: 'snippingtool',
  メモ帳: 'notepad',
  電卓: 'calc',
  ペイント: 'mspaint',
  エクスプローラー: 'explorer',
};

/** Longest sentence the bar sends; longer text is cut to fit (the source note below counts toward it). */
export const BAR_SEND_MAX = 2000;

export type BarCommand =
  | { kind: 'stop' }
  | { kind: 'open'; plan: OpenPlan }
  | { kind: 'search'; url: string }
  | { kind: 'send'; text: string };

/**
 * A command-bar line. "打开 / open X" for a web address, standard folder or everyday program and
 * "搜索 / search X" run here at once, with no model; everything else goes to the chosen partner.
 * Anything that would need approval (an unknown program, a full path, plain http) also goes to the partner.
 */
/** S403: the whole line must be one of these; "停止这个任务" is still a message for the team. */
const STOP = /^(?:停|停止|停下|停下来|停下來|停止操作|停止操控|stop|止めて|やめて|停止して)[。．.!！\s]*$/iu;

/** Slice to `max` UTF-16 units without leaving half of a surrogate pair (lone surrogates break the JSON body). */
function clipBarText(text: string, max: number): string {
  if (text.length <= max) return text;
  let out = text.slice(0, max);
  const last = out.charCodeAt(out.length - 1);
  if (last >= 0xd800 && last <= 0xdbff) out = out.slice(0, -1);
  return out;
}

export function parseBarCommand(raw: string): BarCommand | undefined {
  // A newline is kept so the source note after a sent sentence stays on its own line.
  const text = raw.replace(/\p{Cc}/gu, (ch) => (ch === '\n' ? '\n' : ' ')).trim();
  if (!text) return undefined;
  if (STOP.test(text)) return { kind: 'stop' };
  const open = /^(?:打开|开启|打開|開啟|開く|open)\s*(.+)$/iu.exec(text);
  if (open) {
    const name = open[1].trim();
    const plan = planOpen(APP_ALIASES[name.toLowerCase()] ?? name);
    // An invalid link can contain credentials. Never forward it as a team message.
    if (!plan && /^(?:[a-z][a-z0-9+.-]+:|\/\/)/i.test(name)) return undefined;
    if (plan && !plan.review) return { kind: 'open', plan: { ...plan, label: name } };
  }
  const search = /^(?:搜索|搜寻|搜尋|検索|search)\s+(.+)$/iu.exec(text);
  if (search) return { kind: 'search', url: `https://www.bing.com/search?q=${encodeURIComponent(search[1].trim())}` };
  return { kind: 'send', text: clipBarText(text, BAR_SEND_MAX) };
}

/**
 * S403: speech recognition ends a sentence with a full stop, which would become part of a program
 * name or search words. Drop it there; a message keeps its punctuation.
 */
export function spokenBarLine(spoken: string): string {
  const text = spoken.replace(/\s+/g, ' ').trim();
  const bare = text.replace(/[。．.!！?？,，、\s]+$/u, '');
  const kind = parseBarCommand(bare)?.kind;
  return kind && kind !== 'send' ? bare : text;
}

/**
 * Source line added after a sentence sent from the floating bar, so the partner knows which device it
 * came from. It is a note, not a request to control the computer. Kept in shared constants on purpose:
 * the text goes to the partner, not the UI.
 */
export type BarNoteLocale = 'zh-CN' | 'zh-TW' | 'en' | 'ja';

const BAR_SOURCE_NOTE: Record<BarNoteLocale, string> = {
  'zh-CN': '（来自这台电脑上的悬浮指令条）',
  'zh-TW': '（來自這台電腦上的懸浮指令列）',
  en: '(From the floating command bar on this computer)',
  ja: '（このパソコン上のコマンドバーから）',
};

/** Sentence + its source line; the whole result fits within BAR_SEND_MAX so main's second parse keeps it. */
export function withBarSourceNote(locale: BarNoteLocale, text: string): string {
  const body = text.trim();
  if (!body) return '';
  const tail = `\n${BAR_SOURCE_NOTE[locale] ?? BAR_SOURCE_NOTE.en}`;
  const room = Math.max(0, BAR_SEND_MAX - tail.length);
  return `${clipBarText(body, room)}${tail}`;
}

/** Plain reading of a failed send from the bar: the target no longer exists, or the partner is mid-turn. */
export function barErrorKind(message: string): 'gone' | 'busy' | undefined {
  if (/\(404\)/.test(message)) return 'gone';
  if (/\(409\)|\bbusy\b/i.test(message)) return 'busy';
  return undefined;
}

/** State of the floating command bar, read by the settings card (shortcutOk false => ask to pick another shortcut). */
export interface CommandBarState {
  enabled: boolean;
  shortcut: string;
  shortcutOk: boolean;
}

export type BarErrorCode = 'FORBIDDEN' | 'INVALID' | 'OFFLINE' | 'NO_TEAM' | 'GONE' | 'BUSY' | 'FAILED';

/** Answer of `commandBar:submit` (main process runs the line; the bar window shows the outcome). */
export type BarSubmitResult =
  | { ok: true; data: { kind: 'sent' | 'opened' | 'searched' | 'stopped' | 'idle' } }
  | { ok: false; code: BarErrorCode };

/** Answer of `control:commandBarState` (main window only; the settings card reads it after each patch). */
export type CommandBarStateResult =
  | { ok: true; data: CommandBarState }
  | { ok: false; code: 'FORBIDDEN' | 'INVALID' };
