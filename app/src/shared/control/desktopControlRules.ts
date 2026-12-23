// 改写自旧版 desktop/packages/desktop/src/common/chat/desktopControlCore.ts
// Risk rules, coordinate mapping and open planning for computer control (pure: no Electron, no Node, no real input).
// The review rules (unknown targets are reviewed like sensitive ones; a model cannot approve itself;
// navigation keys and clearly named navigation controls pass) follow Opensky's guard
// (https://github.com/saadkamal/opensky, MIT, Copyright (c) Saad Kamal and Opensky contributors).

import { parseExternalLink } from '../externalLink';

/** Programs whose windows the tool never touches: this app (its approval prompts live there) and the UAC prompt. */
const BLOCKED_PROGRAMS = new Set(['tellurion.exe', 'housemates.exe', 'aionui plus.exe', 'aionui.exe', 'consent.exe']);

export function isBlockedProgram(program: unknown): boolean {
  return typeof program === 'string' && BLOCKED_PROGRAMS.has(program.trim().toLowerCase());
}

const VK: Record<string, number> = {
  ctrl: 0x11,
  control: 0x11,
  shift: 0x10,
  alt: 0x12,
  win: 0x5b,
  windows: 0x5b,
  enter: 0x0d,
  return: 0x0d,
  tab: 0x09,
  esc: 0x1b,
  escape: 0x1b,
  backspace: 0x08,
  delete: 0x2e,
  del: 0x2e,
  insert: 0x2d,
  home: 0x24,
  end: 0x23,
  pageup: 0x21,
  pagedown: 0x22,
  left: 0x25,
  up: 0x26,
  right: 0x27,
  down: 0x28,
  space: 0x20,
  plus: 0xbb,
  minus: 0xbd,
  comma: 0xbc,
  period: 0xbe,
  slash: 0xbf,
  printscreen: 0x2c,
  menu: 0x5d,
  apps: 0x5d,
};

/** "ctrl+shift+t" → virtual-key codes, modifiers first. Returns undefined for anything unknown. */
export function parseKeys(spec: string): number[] | undefined {
  const parts = spec
    .toLowerCase()
    .split('+')
    .map((p) => p.trim())
    .filter(Boolean);
  if (parts.length === 0 || parts.length > 4) return undefined;
  const codes: number[] = [];
  for (const part of parts) {
    let code = VK[part];
    if (code === undefined && /^f([1-9]|1[0-2])$/.test(part)) code = 0x70 + Number(part.slice(1)) - 1;
    if (code === undefined && /^[a-z]$/.test(part)) code = part.toUpperCase().charCodeAt(0);
    if (code === undefined && /^[0-9]$/.test(part)) code = part.charCodeAt(0);
    if (code === undefined && part === '=') code = 0xbb;
    if (code === undefined && part === '-') code = 0xbd;
    if (code === undefined) return undefined;
    codes.push(code);
  }
  return codes;
}

const normalizeKeys = (spec: string) =>
  spec
    .toLowerCase()
    .replace(/\s+/g, '')
    .replace(/control/g, 'ctrl')
    .replace(/escape/g, 'esc');

/** Moving around without changing anything: focus, tabs, history, zoom, find, refresh. */
const SAFE_KEYS =
  /^(?:tab|shift\+tab|esc|left|right|up|down|home|end|pageup|pagedown|f5|ctrl\+(?:shift\+)?tab|ctrl\+[1-9]|ctrl\+[tlf0]|ctrl\+(?:plus|minus|=|-)|alt\+(?:left|right))$/;

export function isSafeKeys(spec: string): boolean {
  return SAFE_KEYS.test(normalizeKeys(spec));
}

/**
 * Words on a control that make a click consequential: deleting, sending, paying, installing,
 * agreeing, signing in. English and Chinese, matched anywhere in the name.
 */
const CONSEQUENTIAL =
  /\b(?:delete|remove|erase|discard|clear|send|submit|post|publish|share|reply|pay|buy|purchase|order|checkout|donate|subscribe|transfer|install|uninstall|update|upgrade|confirm|ok|yes|allow|accept|agree|approve|grant|authori[sz]e|sign|log ?in|log ?out|connect|pair|reset|format|overwrite|replace|save|close|quit|exit|run|execute|deploy|merge|push)\b|删除|刪除|移除|清空|清除|发送|發送|送出|提交|发布|發布|分享|回复|回覆|付款|支付|购买|購買|下单|下單|结账|結帳|订阅|訂閱|转账|轉帳|安装|安裝|卸载|解除安裝|更新|升级|升級|确认|確認|确定|確定|同意|允许|允許|接受|授权|授權|登录|登入|登出|退出|连接|連接|配对|配對|重置|格式化|覆盖|覆蓋|替换|取代|保存|儲存|存檔|关闭|關閉|执行|執行|运行|部署|合并|推送/i;

export type ControlTarget = { role?: unknown; name?: unknown; password?: unknown };

/** Why a click has to be approved first, or undefined when it can go ahead. */
export function clickReview(target: ControlTarget | undefined, button: string, count: number): string | undefined {
  const name = typeof target?.name === 'string' ? target.name.trim() : '';
  const role = typeof target?.role === 'string' ? target.role : '';
  if (!name) return 'unnamed target';
  if (CONSEQUENTIAL.test(name)) return 'consequential control';
  if (count > 1 && role !== 'listitem' && role !== 'treeitem' && role !== 'item') return 'double click';
  if (button === 'middle') return 'middle click';
  return undefined;
}

export type Shot = { left: number; top: number; width: number; height: number; outWidth: number; outHeight: number };

function validShot(s: Shot): boolean {
  return [s.left, s.top, s.width, s.height, s.outWidth, s.outHeight, s.left + s.width, s.top + s.height]
    .every(Number.isSafeInteger) && Math.min(s.width, s.height, s.outWidth, s.outHeight) > 0;
}

/** Check the original point before any rounding. Pixel bounds are half-open. */
export function toScreen(shot: Shot, x: number, y: number): { x: number; y: number } | undefined {
  if (!validShot(shot) || !Number.isFinite(x) || !Number.isFinite(y) ||
      x < 0 || y < 0 || x >= shot.outWidth || y >= shot.outHeight) return undefined;
  return {
    x: shot.left + Math.min(shot.width - 1, Math.round((x * shot.width) / shot.outWidth)),
    y: shot.top + Math.min(shot.height - 1, Math.round((y * shot.height) / shot.outHeight)),
  };
}

/** Physical screen pixel → screenshot pixel, or undefined when outside the screenshot. */
export function fromScreen(shot: Shot, x: number, y: number): { x: number; y: number } | undefined {
  if (!validShot(shot) || !Number.isFinite(x) || !Number.isFinite(y) ||
      x < shot.left || y < shot.top || x >= shot.left + shot.width || y >= shot.top + shot.height) return undefined;
  return {
    x: Math.min(shot.outWidth - 1, Math.round(((x - shot.left) * shot.outWidth) / shot.width)),
    y: Math.min(shot.outHeight - 1, Math.round(((y - shot.top) * shot.outHeight) / shot.height)),
  };
}

export type RawControl = { role: string; name: string; x: number; y: number; w: number; h: number; password?: boolean };

/** Controls as numbered lines a text-only model can pick from. Centers are given in screenshot pixels when possible. */
export function describeControls(controls: RawControl[], shot?: Shot): string {
  return controls
    .map((c, i) => {
      const cx = c.x + Math.floor(c.w / 2);
      const cy = c.y + Math.floor(c.h / 2);
      const at = shot ? fromScreen(shot, cx, cy) : undefined;
      const where = at ? ` @${at.x},${at.y}` : '';
      const name = c.name ? JSON.stringify(c.name) : '(no name)';
      return `${i + 1}. ${c.role} ${name}${c.password ? ' [password]' : ''}${where}`;
    })
    .join('\n');
}

const FOLDERS: Record<string, string> = {
  downloads: 'shell:Downloads',
  documents: 'shell:Personal',
  desktop: 'shell:Desktop',
  pictures: 'shell:My Pictures',
  videos: 'shell:My Video',
  music: 'shell:My Music',
  下载: 'shell:Downloads',
  文件: 'shell:Personal',
  文档: 'shell:Personal',
  桌面: 'shell:Desktop',
  图片: 'shell:My Pictures',
  视频: 'shell:My Video',
  音乐: 'shell:My Music',
};

/** Everyday programs that open straight away. Any other name (logoff, shutdown, …) is shown to the person first. */
const COMMON_APPS = new Set([
  'chrome',
  'msedge',
  'firefox',
  'notepad',
  'calc',
  'explorer',
  'mspaint',
  'code',
  'winword',
  'excel',
  'powerpnt',
  'wordpad',
  'snippingtool',
]);

export type OpenPlan = { target: string; args?: string; review?: string; label: string };

/**
 * What `open` may start. An https address, a standard folder or an everyday program (chrome, notepad, calc)
 * goes ahead; another program name, a full path or a plain-http address is shown to the person first.
 */
export function planOpen(raw: string): OpenPlan | undefined {
  const value = raw.trim();
  if (!value || value.length > 500 || /[\p{Cc}"]/u.test(value)) return undefined;
  const url = parseExternalLink(value);
  if (url) {
    return { target: url.href, label: url.href, review: url.protocol === 'http:' ? 'plain http address' : undefined };
  }
  const folder = FOLDERS[value.toLowerCase()];
  if (folder) return { target: 'explorer.exe', args: folder, label: value };
  if (/^[\w][\w .-]{0,40}$/.test(value) && !/\.(?:bat|cmd|ps1|vbs|js|msi|reg|scr|com)$/i.test(value)) {
    const known = COMMON_APPS.has(value.toLowerCase().replace(/\.exe$/, ''));
    return { target: value, label: value, review: known ? undefined : 'program name' };
  }
  if (/^[a-z]:\\/i.test(value) && !/[<>|*?]/.test(value)) {
    return { target: value, label: value, review: 'full path' };
  }
  return undefined;
}


/**
 * Shown to a partner whenever the computer control tools are described: use them only when the
 * person explicitly asked for something to be done on their computer. A sentence sent from the
 * floating command bar is not such a request, and neither is asking about the phone.
 */
export const DESKTOP_ONLY_WHEN_ASKED =
  'Use only when the person explicitly asked for this to be done on their computer (for example "帮我用电脑…", "幫我用電腦…", "use my computer to…"). If they asked to use their phone, or did not say which device, do not touch the desktop; ask instead.';

/** Tools that look at or open things on their own: their model-facing description carries the rule. */
const ONLY_WHEN_ASKED_TOOLS: ReadonlySet<string> = new Set(['desktop_look', 'desktop_open']);

/** Model-facing description of a desktop control tool; look / open get DESKTOP_ONLY_WHEN_ASKED appended. */
export function desktopToolDescription(name: string, description: string): string {
  return ONLY_WHEN_ASKED_TOOLS.has(name) ? `${description} ${DESKTOP_ONLY_WHEN_ASKED}` : description;
}

/** Server-level note an MCP client shows its model next to the tool list. */
export const DESKTOP_SERVER_INSTRUCTIONS = `Operates this Windows computer. ${DESKTOP_ONLY_WHEN_ASKED}`;
