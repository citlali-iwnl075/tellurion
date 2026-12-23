// S169 (#109): 表格出图 — renderer / preload / main 共用的接口与限制。
// 一张工作表预览可以「存成图片」或「复制图片」：renderer 把看到的表格（≤200 行）送进主进程，
// 主进程用隐藏窗口把纯 HTML 表格画出来、截成 PNG；不读附件本身，也不碰剪贴板的文字。

export const TABLE_IMAGE_SAVE_CHANNEL = 'attachment:tableImageSave';
export const TABLE_IMAGE_COPY_CHANNEL = 'attachment:tableImageCopy';

/** 一张表最多画这么多行（跟 OfficePreview 的预览上限一致）。 */
export const TABLE_IMAGE_MAX_ROWS = 200;
/** 一张表最多画这么多列。 */
export const TABLE_IMAGE_MAX_COLS = 40;
/** 单个格子送进来的字元上限；超过算 TOO_LARGE。 */
export const TABLE_IMAGE_MAX_CELL_CHARS = 400;
/** 整张表所有格子加起来最多这么多 UTF-16 字元。 */
export const TABLE_IMAGE_MAX_TOTAL_CHARS = 40_000;
/** 图片里单个格子最多画这么多码点，多的用「…」收尾。 */
export const TABLE_IMAGE_DISPLAY_CELL_CHARS = 60;
export const TABLE_IMAGE_MAX_FILE_NAME = 200;
export const TABLE_IMAGE_MAX_SHEET_NAME = 120;
export const TABLE_IMAGE_MAX_NOTE = 200;
/** 版面宽度（CSS px）；乘上 TABLE_IMAGE_SCALE 就是 PNG 实际宽度。 */
export const TABLE_IMAGE_WIDTH = 1100;
/** PNG 一律是版面尺寸的两倍（1100 → 2200 px 宽），在任何显示缩放下都一样。 */
export const TABLE_IMAGE_SCALE = 2;
/** 最高能画多高（CSS px）；超过算 TOO_LARGE，免得一张超长图把隐藏窗口撑坏。 */
export const TABLE_IMAGE_MAX_HEIGHT = 12_000;
/** 存盘对话框预设档名（不含 .png）的最长字元数。 */
export const TABLE_IMAGE_MAX_DEFAULT_NAME = 80;

export type TableImageErrorCode = 'FORBIDDEN' | 'INVALID' | 'BUSY' | 'CANCELLED' | 'TOO_LARGE' | 'FAILED';

export type TableImageResult =
  | { ok: true; data: null }
  | { ok: false; code: TableImageErrorCode };

export interface TableImageRequest {
  /** 来源附件档名（只用最后一段）；图上的副标题与存盘预设档名都用它。 */
  fileName: string;
  /** 工作表名称；空字串时用档名当标题。 */
  sheetName: string;
  /** 表格内容：第一行当表头；至少 1 行。 */
  rows: string[][];
  /** 画在图下方的附注（调用方已本地化，例如「图片只包含前 200 行」）；空字串不画。 */
  note: string;
}

export type TableImageParse =
  | { ok: true; request: TableImageRequest }
  | { ok: false; code: 'INVALID' | 'TOO_LARGE' };

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * 验证 renderer 送来的请求：结构不对 → INVALID；结构对但超过上限 → TOO_LARGE。
 * 主进程不信任 renderer，收到任何东西都先过这一关。
 */
export function parseTableImageRequest(raw: unknown): TableImageParse {
  if (!isPlainObject(raw)) return { ok: false, code: 'INVALID' };
  const { fileName, sheetName, rows, note } = raw;
  if (typeof fileName !== 'string' || fileName.length === 0 || fileName.length > TABLE_IMAGE_MAX_FILE_NAME) {
    return { ok: false, code: 'INVALID' };
  }
  if (typeof sheetName !== 'string' || sheetName.length > TABLE_IMAGE_MAX_SHEET_NAME) {
    return { ok: false, code: 'INVALID' };
  }
  if (typeof note !== 'string' || note.length > TABLE_IMAGE_MAX_NOTE) {
    return { ok: false, code: 'INVALID' };
  }
  if (!Array.isArray(rows) || rows.length === 0) return { ok: false, code: 'INVALID' };
  if (rows.length > TABLE_IMAGE_MAX_ROWS) return { ok: false, code: 'TOO_LARGE' };
  let total = 0;
  let cells = 0;
  for (const row of rows) {
    if (!Array.isArray(row)) return { ok: false, code: 'INVALID' };
    if (row.length > TABLE_IMAGE_MAX_COLS) return { ok: false, code: 'TOO_LARGE' };
    for (const cell of row) {
      if (typeof cell !== 'string') return { ok: false, code: 'INVALID' };
      if (cell.length > TABLE_IMAGE_MAX_CELL_CHARS) return { ok: false, code: 'TOO_LARGE' };
      total += cell.length;
      if (total > TABLE_IMAGE_MAX_TOTAL_CHARS) return { ok: false, code: 'TOO_LARGE' };
      cells += 1;
    }
  }
  if (cells === 0) return { ok: false, code: 'INVALID' };
  return { ok: true, request: { fileName, sheetName, rows, note } };
}

/** 存盘预设档名：`报表.xlsx` + `总表` → `报表 - 总表.png`；去掉路径与 Windows 不允许的字元。 */
export function tableImageDefaultName(fileName: string, sheetName: string): string {
  const leaf = fileName.split(/[\\/]/).pop() ?? '';
  const dot = leaf.lastIndexOf('.');
  const base = sanitizeName(dot > 0 ? leaf.slice(0, dot) : leaf);
  const sheet = sanitizeName(sheetName);
  const head = base || 'table';
  const joined = sheet && sheet !== head ? `${head} - ${sheet}` : head;
  let clipped = joined;
  if (clipped.length > TABLE_IMAGE_MAX_DEFAULT_NAME) {
    let units = 0;
    for (const ch of clipped) {
      if (units + ch.length > TABLE_IMAGE_MAX_DEFAULT_NAME) break;
      units += ch.length;
    }
    clipped = clipped.slice(0, units);
  }
  clipped = clipped.replace(/[. ]+$/g, '');
  return `${clipped || 'table'}.png`;
}

function sanitizeName(text: string): string {
  return text
    .replace(/[\\/:*?"<>|]/g, '_')
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[. ]+$/g, '');
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/** 一格在图片里最多画 TABLE_IMAGE_DISPLAY_CELL_CHARS 个码点；超出用「…」收尾，不切坏代理对。 */
function clipCell(text: string): string {
  let units = 0;
  let seen = 0;
  for (const ch of text) {
    if (seen === TABLE_IMAGE_DISPLAY_CELL_CHARS) return `${text.slice(0, units)}…`;
    units += ch.length;
    seen += 1;
  }
  return text;
}

function normalizeCell(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

function cellHtml(text: string): string {
  const plain = normalizeCell(text);
  return escapeHtml(plain.length > 0 ? clipCell(plain) : '');
}

function rowHtml(cells: string[], width: number, tag: 'th' | 'td'): string {
  const parts: string[] = [];
  for (let i = 0; i < width; i += 1) {
    parts.push(`<${tag}>${cellHtml(cells[i] ?? '')}</${tag}>`);
  }
  return `<tr>${parts.join('')}</tr>`;
}

/**
 * 把请求画成一份自足的 HTML（内嵌 CSS、没有任何外部资源或脚本），给隐藏窗口 loadURL 用。
 * 纯函数：输出只由 request 决定，方便测试逐项断言。
 */
export function buildTableImageHtml(request: TableImageRequest): string {
  const rows = request.rows.slice(0, TABLE_IMAGE_MAX_ROWS).map((row) =>
    Array.isArray(row) ? row.slice(0, TABLE_IMAGE_MAX_COLS).map((cell) => (typeof cell === 'string' ? cell : '')) : [],
  );
  // 用有内容的格子算宽度：尾端整列都空的列不画，省得图片右边一条空边框。
  let width = 0;
  for (const row of rows) {
    for (let i = row.length - 1; i >= 0; i -= 1) {
      if (normalizeCell(row[i] ?? '').length > 0) {
        if (i + 1 > width) width = i + 1;
        break;
      }
    }
  }
  if (width === 0) width = Math.max(1, rows[0]?.length ?? 1);
  const header = rows[0] ?? [];
  const body = rows.slice(1);
  const sheet = request.sheetName.trim();
  const file = request.fileName.trim();
  const title = sheet || file || 'table';
  const subtitle = sheet && file && sheet !== file ? file : '';
  const note = normalizeCell(request.note);

  const headHtml = [
    '<header class="head">',
    `<h1 class="title">${escapeHtml(title)}</h1>`,
    subtitle ? `<p class="sub">${escapeHtml(subtitle)}</p>` : '',
    '</header>',
  ]
    .filter(Boolean)
    .join('');
  const tableHtml = [
    '<table>',
    `<thead>${rowHtml(header, width, 'th')}</thead>`,
    `<tbody>${body.map((row) => rowHtml(row, width, 'td')).join('')}</tbody>`,
    '</table>',
  ].join('');
  const noteHtml = note ? `<p class="note">${escapeHtml(note)}</p>` : '';

  return [
    '<!doctype html>',
    '<html><head><meta charset="utf-8"><title>table image</title>',
    '<style>',
    '*{box-sizing:border-box}',
    'html,body{margin:0;padding:0;background:#ffffff;color:#111827}',
    `body{width:${TABLE_IMAGE_WIDTH}px;padding:36px 40px 40px;font-family:"Segoe UI","Microsoft YaHei","PingFang SC","Noto Sans SC",Arial,sans-serif;-webkit-font-smoothing:antialiased}`,
    '.head{margin:0 0 18px}',
    '.title{margin:0;font-size:26px;line-height:1.3;font-weight:700;word-break:break-word}',
    '.sub{margin:6px 0 0;font-size:13px;color:#6b7280;word-break:break-all}',
    'table{width:100%;border-collapse:collapse;table-layout:auto;font-size:13px;line-height:1.5}',
    'th,td{border:1px solid #d1d5db;padding:7px 10px;text-align:left;vertical-align:top;overflow-wrap:anywhere;word-break:break-word}',
    'th{background:#f3f4f6;font-weight:600;color:#111827}',
    'tbody tr:nth-child(even) td{background:#f9fafb}',
    '.note{margin:14px 0 0;font-size:12px;color:#6b7280}',
    '</style></head>',
    '<body data-table-image="1">',
    headHtml,
    tableHtml,
    noteHtml,
    '</body></html>',
  ].join('');
}
