// S169 (#109): 把 OfficePreview 里看到的表格整理成主进程要的 TableImageRequest。
// 主进程会再验证一次（parseTableImageRequest）；这里先照同一组上限裁好，
// 让正常大小的表一定能送出去，也让画面上的附注能说清楚图片里实际有几行。

import {
  TABLE_IMAGE_MAX_CELL_CHARS,
  TABLE_IMAGE_MAX_COLS,
  TABLE_IMAGE_MAX_FILE_NAME,
  TABLE_IMAGE_MAX_NOTE,
  TABLE_IMAGE_MAX_ROWS,
  TABLE_IMAGE_MAX_SHEET_NAME,
  TABLE_IMAGE_MAX_TOTAL_CHARS,
  type TableImageRequest,
} from '../../../shared/attachments/tableImage';

export interface TableSheetInput {
  /** 来源附件档名（例如 `预算表.xlsx`）。 */
  fileName: string;
  /** 工作表名称；空字串时主进程会用档名当标题。 */
  sheetName: string;
  /** 预览里的表格列（第一行是表头）。 */
  rows: string[][];
  /** 主进程抽取时已经说这张表被截断了（超过预览上限）。 */
  truncated: boolean;
}

export interface TableImageBuildResult {
  request: TableImageRequest;
  /** 图片里实际放了几行（含表头）。 */
  keptRows: number;
  /** 行或列被裁掉过（行数变少，或某些格子的字被裁短）。 */
  trimmed: boolean;
}

/** 按 UTF-16 单位裁字串，不切坏代理对。 */
function clipText(text: string, max: number): string {
  if (text.length <= max) return text;
  let units = 0;
  for (const ch of text) {
    if (units + ch.length > max) break;
    units += ch.length;
  }
  return text.slice(0, units);
}

/**
 * 做好一张可以送去主进程的表格请求：
 * - 最多 TABLE_IMAGE_MAX_ROWS 行、每行最多 TABLE_IMAGE_MAX_COLS 列；
 * - 单格最多 TABLE_IMAGE_MAX_CELL_CHARS 字元；
 * - 整张表所有格子加起来不超过 TABLE_IMAGE_MAX_TOTAL_CHARS 字元，超过就停在整行边界；
 * - 档名 / 表名 / 附注各自裁到上限。
 * `note` 由调用方按实际结果填（已本地化的「图片只包含前 N 行」）；这里只负责裁到上限。
 */
export function buildTableImageRequest(input: TableSheetInput, note: string): TableImageBuildResult {
  const fileSafe = input.fileName.trim() || 'table';
  const rows: string[][] = [];
  let total = 0;
  let keptCells = 0;
  let trimmed = input.truncated || input.rows.length > TABLE_IMAGE_MAX_ROWS;

  for (const rawRow of input.rows.slice(0, TABLE_IMAGE_MAX_ROWS)) {
    if (!Array.isArray(rawRow)) {
      trimmed = true;
      continue;
    }
    if (rawRow.length > TABLE_IMAGE_MAX_COLS) trimmed = true;
    const row: string[] = [];
    let rowChars = 0;
    for (const rawCell of rawRow.slice(0, TABLE_IMAGE_MAX_COLS)) {
      const text = typeof rawCell === 'string' ? rawCell : '';
      if (text.length > TABLE_IMAGE_MAX_CELL_CHARS) trimmed = true;
      const clipped = clipText(text, TABLE_IMAGE_MAX_CELL_CHARS);
      row.push(clipped);
      rowChars += clipped.length;
    }
    if (rows.length > 0 && total + rowChars > TABLE_IMAGE_MAX_TOTAL_CHARS) {
      trimmed = true;
      break;
    }
    rows.push(row);
    total += rowChars;
    keptCells += row.length;
  }
  if (rows.length === 0 || keptCells === 0) {
    // 预览里不会有这种表；万一收到空表，还是送一张只有表头的 1×1 表，别让主进程回 INVALID。
    rows.length = 0;
    rows.push(['']);
    trimmed = true;
  }

  return {
    request: {
      fileName: clipText(fileSafe, TABLE_IMAGE_MAX_FILE_NAME),
      sheetName: clipText(input.sheetName.trim(), TABLE_IMAGE_MAX_SHEET_NAME),
      rows,
      note: clipText(note, TABLE_IMAGE_MAX_NOTE),
    },
    keptRows: rows.length,
    trimmed,
  };
}
