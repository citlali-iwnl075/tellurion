/**
 * Office preview (#110, S155 / S155b). The main process extracts docx / xlsx /
 * pptx text through `main/knowledge/extract.ts` and hands the renderer
 * structured sections: docx / pptx as plain text, xlsx as sheet rows so the
 * page can show a real table without splitting CSV text.
 */
import type { KnowledgeLocator } from '../knowledge/types';

export const OFFICE_PREVIEW_EXTS: readonly OfficePreviewExt[] = Object.freeze(['docx', 'xlsx', 'pptx']);

export type OfficePreviewExt = 'docx' | 'xlsx' | 'pptx';

/**
 * Maximum number of xlsx sheet rows a preview carries / shows. The first row
 * is the header row, so it counts towards the 200.
 */
export const OFFICE_PREVIEW_MAX_ROWS = 200;

/** docx body / pptx slide: plain text, line breaks in `text`. */
export interface OfficePreviewTextSection {
  locator: KnowledgeLocator;
  text: string;
}

/** xlsx sheet: rows of cells; the first row is the header row. */
export interface OfficePreviewSheetSection {
  locator: KnowledgeLocator;
  /** At most OFFICE_PREVIEW_MAX_ROWS rows; the first one is the header row. */
  rows: string[][];
  /** True when the sheet had more rows than `rows` holds. */
  truncated: boolean;
}

export type OfficePreviewSection = OfficePreviewTextSection | OfficePreviewSheetSection;

export interface OfficePreviewData {
  ext: OfficePreviewExt;
  sections: OfficePreviewSection[];
}

/** True when a section carries structured sheet rows instead of plain text. */
export function isSheetSection(section: OfficePreviewSection): section is OfficePreviewSheetSection {
  return Array.isArray((section as OfficePreviewSheetSection).rows);
}

/** Lower-case extension check without the dot; anything else is false. */
export function isOfficePreviewExt(ext: unknown): ext is OfficePreviewExt {
  return typeof ext === 'string' && (OFFICE_PREVIEW_EXTS as readonly string[]).includes(ext.toLowerCase());
}
