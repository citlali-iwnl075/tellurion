/**
 * Office preview check (S155 / S155b, #110): `attachment:previewOffice` hands
 * the renderer structured attachment content: docx / pptx as plain-text
 * sections, xlsx as sheet rows (first row = header row, at most
 * OFFICE_PREVIEW_MAX_ROWS rows) so the page shows a real table without
 * splitting CSV text.
 *
 * Extraction reuses `main/knowledge/extract.ts` (`extractOfficeStructured`), so
 * the limits are the knowledge index's: input ≤ MAX_PREVIEW_BYTES (20 MiB, the
 * attachment cap), zip total declared size ≤ 128 MiB, ≤ 10 000 entries.
 * Every failure (unsupported extension, empty bytes, corrupt zip, missing
 * parts, zip bomb) collapses to NOT_PREVIEW, like `checkHtmlPreview`.
 */
import { extractOfficeStructured } from '../knowledge/extract';
import type {
  OfficePreviewData,
  OfficePreviewExt,
  OfficePreviewSection,
} from '../../shared/attachments/officePreview';
import { isOfficePreviewExt, OFFICE_PREVIEW_MAX_ROWS } from '../../shared/attachments/officePreview';
import { MAX_PREVIEW_BYTES, normalizePreviewExt } from './preview';

export type OfficePreviewResult = { ok: true; data: OfficePreviewData } | { ok: false; code: 'NOT_PREVIEW' };

export function normalizeOfficeExt(value: unknown): OfficePreviewExt | null {
  const normalized = normalizePreviewExt(value);
  if (normalized === null || !isOfficePreviewExt(normalized)) return null;
  return normalized;
}

function isBytes(value: unknown): value is Uint8Array {
  return value instanceof Uint8Array || Object.prototype.toString.call(value) === '[object Uint8Array]';
}

export function checkOfficePreview(ext: unknown, raw: unknown): OfficePreviewResult {
  const fail: OfficePreviewResult = { ok: false, code: 'NOT_PREVIEW' };
  const normalized = normalizeOfficeExt(ext);
  if (normalized === null) return fail;
  if (!isBytes(raw)) return fail;
  if (raw.byteLength === 0 || raw.byteLength > MAX_PREVIEW_BYTES) return fail;
  let sections: OfficePreviewData['sections'];
  try {
    const buffer = Buffer.isBuffer(raw) ? raw : Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength);
    const extracted = extractOfficeStructured(buffer, normalized);
    if (!Array.isArray(extracted) || extracted.length === 0) return fail;
    // Hand over only what the renderer displays: docx / pptx text, xlsx rows
    // capped at OFFICE_PREVIEW_MAX_ROWS (first row is the header row).
    sections = extracted.map((section): OfficePreviewSection => {
      if ('rows' in section) {
        const truncated = section.rows.length > OFFICE_PREVIEW_MAX_ROWS;
        return {
          locator: section.locator,
          rows: truncated ? section.rows.slice(0, OFFICE_PREVIEW_MAX_ROWS) : section.rows,
          truncated,
        };
      }
      return { locator: section.locator, text: section.text };
    });
  } catch {
    return fail;
  }
  return { ok: true, data: { ext: normalized, sections } };
}
